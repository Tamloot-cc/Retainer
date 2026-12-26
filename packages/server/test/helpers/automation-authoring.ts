import { randomBytes, randomUUID } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { checkJobPlan } from '@retainer/runner/job';
import { RetainerClient } from '@retainer/sdk';
import {
  type AutomationChangeInput,
  type AutomationDetail,
  type AutomationStatus,
  JOB_AUTHORING_TOOLS,
  type JobAuthoringInput,
  type JobDraftReference,
  type JobDraftReview,
  type JobPlanVersionInput,
  type JobPreviewReport,
  type JobStartReceipt,
  jobStartAtForInstant,
  type PreparedJob,
} from '@retainer/shared';
import { expect } from 'vitest';
import { previewJobPlan } from '../../../runner/src/job-preview.js';
import { createJobsApi } from '../../src/api/routes/jobs-service.js';
import { GoLive } from '../../src/automations/go-live.js';
import { FeatureBuilds } from '../../src/builds/service.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { jobSdkDescription } from '../../src/jobs/check.js';
import { processJobPreview } from '../../src/jobs/previews.js';
import { Jobs } from '../../src/jobs/service.js';
import { VoiceAgents } from '../../src/voice-agents/service.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { ORIGIN, startAccountsApp } from './accounts.js';
import { RUNTIME_SECRET } from './agent.js';
import type { useTestDatabase } from './db.js';
import { CODEX_CLIENT_ID, connect, fetchClientMetadata } from './oauth.js';

/** Workspaces, people and connected agents for tests that build automations. */
export type Tools = <T>(name: string, input: Record<string, unknown>) => Promise<T>;
type Candidate = NonNullable<Awaited<ReturnType<Jobs['claimValidation']>>>;
const schema = {
  type: 'object',
  properties: { reason: { type: 'string' } },
  additionalProperties: false,
} as const;
const version = {
  name: 'Job authoring candidate',
  goal: 'Job authoring candidate',
  completionCriteria: 'The plan finishes with the selected input',
  source: `export async function main({ job }: JobContext): Promise<JobReport> {
  return { ending: { kind: 'finish', outcome: String(job.input.reason ?? 'Done') }, notes: {}, log: '', changed: false };
}`,
  inputSchema: schema,
  grantCeiling: { records: [], tools: [], model: false },
  limits: { maxRuns: 1, maxDays: 1, maxSends: 0 },
  intentSteps: {},
} satisfies JobPlanVersionInput;

// These scenarios exercise an explicit decision, which record-only jobs no longer need.
const reviewedVersion = {
  ...version,
  grantCeiling: { ...version.grantCeiling, model: true },
};

const testOrigin = 'https://retainer.example';
const catalog = new ExtensionCatalog().runtime;

/** Stands in for the text runtime: answers every typed message, and keeps what it was asked. */
function typedAgent(db: ReturnType<typeof useTestDatabase>) {
  const asked: { conversationId: string; text: string }[] = [];
  return {
    asked,
    run: async ({ conversationId, text }: { conversationId: string; text: string }) => {
      asked.push({ conversationId, text });
      await db.owner`update customer_conversations set status='ended',ended_at=now() where id=${conversationId}`;
      if (text === 'Thanks')
        return {
          ok: true as const,
          result: { status: 'no_answer', reason: 'Only a thank you', actions: [] },
        };
      return {
        ok: true as const,
        result: {
          status: 'reply_ready',
          text: `You said: ${text}`,
          actions: [{ name: 'book', result: { outcome: 'done', example: true } }],
        },
      };
    },
  };
}

async function createFixture(
  db: ReturnType<typeof useTestDatabase>,
  extensionCatalog?: ExtensionCatalog,
  mail = false,
) {
  const sql = db.connect({ role: RUNTIME_ROLE, max: 8 });
  const runtimeCatalog = extensionCatalog?.runtime ?? catalog;
  const jobs = new Jobs(sql, { catalog: runtimeCatalog, publicOrigin: testOrigin });
  const service = createJobsApi(sql, jobs, {
    catalog: runtimeCatalog,
    model: false,
    agent: false,
  });
  const voiceOptions = {
    voice: {
      secret: 'fixture-voice-runtime-secret',
      origin: 'https://voice.example.test',
      model: { provider: 'fake', model: 'fixture' },
    },
    twilio: { accountSid: `AC${'a'.repeat(32)}`, authToken: 'fixture' },
  };
  const typed = typedAgent(db);
  const voice = new VoiceAgents(sql, { ...voiceOptions, catalog: runtimeCatalog, accounts: true });
  const goLive = new GoLive(sql, jobs, voice, new FeatureBuilds(sql, true, testOrigin, voice));
  const app = startAccountsApp(db, {
    mail,
    ...(extensionCatalog && { extensionCatalog }),
    fetchClientMetadata,
    jobs: service,
    agent: { runtimeSecret: RUNTIME_SECRET, readStoreUrl: db.url },
    voiceAgents: { ...voiceOptions, textPreview: typed.run },
  });
  const org = await createOrganization(db.owner, { name: 'Jobs authoring' });
  const workspace = await createWorkspace(db.owner, {
    name: 'Jobs authoring',
    slug: `job-authoring-${randomUUID().slice(0, 8)}`,
    organization: org.id,
    template: 'starter',
  });
  async function member(role: 'admin' | 'editor', name: string) {
    const profile = { name, email: `${randomUUID()}@example.test`, sub: randomUUID() };
    const person = await app.signIn(profile);
    await setOrganizationMember(db.owner, {
      organization: org.id,
      email: profile.email,
      role: 'member',
    });
    await setWorkspaceMember(db.owner, { workspace: workspace.id, email: profile.email, role });
    return { ...person, profile };
  }
  const admin = await member('admin', 'Author');
  const named = await member('editor', 'Named Member');
  function browser(
    path: string,
    body?: unknown,
    cookie = admin.cookie,
    key?: string,
    workspaceId = workspace.id,
  ) {
    const headers = new Headers({
      cookie,
      origin: ORIGIN,
      'x-retainer-workspace': workspaceId,
      'x-retainer-client': 'web',
    });
    if (key) headers.set('idempotency-key', key);
    if (body !== undefined) headers.set('content-type', 'application/json');
    return app.api.request(`${ORIGIN}${path}`, {
      headers,
      ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
  }
  const record = (
    await json<{ record: { id: string } }>(
      browser('/v1/objects/task/records', {
        values: { title: 'Exact focus' },
      }),
      201,
    )
  ).record.id;
  return {
    app,
    sql,
    jobs,
    service,
    workspace,
    org,
    admin,
    named,
    browser,
    record,
    runtimeCatalog,
    goLive,
    typed,
  };
}

async function json<T>(response: Response | Promise<Response>, status = 200): Promise<T> {
  const res = await response;
  const body = await res.text();
  expect(res.status, body).toBe(status);
  return JSON.parse(body) as T;
}

export type Fixture = Awaited<ReturnType<typeof createFixture>>;

export function authoringHelpers(db: ReturnType<typeof useTestDatabase>) {
  const fixture = (extensionCatalog?: ExtensionCatalog, mail = false) =>
    createFixture(db, extensionCatalog, mail);
  async function cliAccess(f: Fixture, trust = false, cookie = f.admin.cookie) {
    const { access_token: token } = await connect(f.app.accounts, {
      cookie,
      trust,
      clientId: 'retainer-cli',
      redirectUri: 'http://127.0.0.1:58374/callback',
      scope: 'read offline_access',
      resource: `${ORIGIN}/cli`,
      state: `${randomBytes(32).toString('base64url')}.VGVzdCBNYWM`,
    });
    const headers = { authorization: `Bearer ${token}`, 'x-retainer-workspace': f.workspace.id };
    const request = (path: string, body?: unknown) =>
      f.app.api.request(`${ORIGIN}${path}`, {
        headers: { ...headers, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      });
    const client = new RetainerClient({
      baseUrl: ORIGIN,
      accessToken: token,
      workspace: f.workspace.id,
      fetch: (input, init) => Promise.resolve(f.app.api.request(input.toString(), init)),
    });
    const elevate = async (unattended = false) => {
      const { id } = await json<{ id: string }>(
        f.app.accounts.request(`${ORIGIN}/account/cli/approvals`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            workspaceIds: [f.workspace.id],
            ...(unattended && { unattended: true, reason: 'Test automation publication' }),
          }),
        }),
        201,
      );
      if (unattended) {
        await db.owner.begin(async (tx) => {
          await tx`update cli_approvals set status='approved',decided_at=now(),decided_by=${f.admin.userId},expires_at=now()+interval '2 hours' where id=${id}`;
          await tx`insert into cli_windows(approval_id,recipient,origin) select ${id},email,${ORIGIN} from users where id=${f.admin.userId}`;
        });
        return id;
      }
      await json(
        f.app.account(`/account/cli/approvals/${id}/decide`, {
          method: 'POST',
          cookie: f.admin.cookie,
          body: { allow: true },
        }),
      );
      return id;
    };
    const remoteDecision = (id: string) =>
      f.app.accounts.request(`${ORIGIN}/account/cli/remote-links`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          screen: { screen: 'automation decide', target: id },
          reason: 'Review the automation',
        }),
      });
    return { request, client, elevate, remoteDecision, token };
  }

  async function oauth(
    f: Fixture,
    cookie = f.admin.cookie,
    otherApp = false,
    scope = 'read write',
    trust = false,
  ) {
    const { access_token: token } = await connect(f.app.accounts, {
      cookie,
      workspaceId: f.workspace.id,
      scope,
      trust,
      ...(otherApp ? { clientId: CODEX_CLIENT_ID, redirectUri: 'http://127.0.0.1/callback' } : {}),
    });
    const client = new Client({ name: 'jobs-authoring', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
        fetch: (url, init) => Promise.resolve(f.app.api.request(url.toString(), init)),
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    return { token, client };
  }

  async function chat(f: Fixture, cli?: Awaited<ReturnType<typeof cliAccess>>): Promise<Tools> {
    const request = cli?.request ?? f.browser;
    const created = await json<{ id: string }>(
      request('/v1/agent/chats', { client: cli ? 'cli' : 'web' }),
      201,
    );
    const stream = await json<{ token: string }>(
      request(`/v1/agent/chats/${created.id}/token`, {}),
    );
    const runtime = (path: string, token: string, body: unknown) =>
      f.app.api.request(`${ORIGIN}/v1/agent/runtime/sessions/${created.id}/${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const { turnToken, session } = await json<{
      turnToken: string;
      session: { tools: { name: string }[] };
    }>(runtime('claim', RUNTIME_SECRET, { streamToken: stream.token }));
    expect(
      session.tools
        .map(({ name }) => name)
        .filter((name) => (JOB_AUTHORING_TOOLS as readonly string[]).includes(name)),
    ).toEqual(JOB_AUTHORING_TOOLS);
    return async <T>(name: string, input: Record<string, unknown>) => {
      const result = await json<{ ok: boolean; output: T; error?: unknown }>(
        runtime(`tools/${name}`, turnToken, {
          toolCallId: randomUUID(),
          input,
        }),
      );
      if (!result.ok) throw new Error(JSON.stringify(result), { cause: result.error });
      return result.output;
    };
  }

  async function compileCandidate(f: Fixture, candidate: Candidate) {
    const sdk = await jobSdkDescription(f.sql, f.workspace.id, candidate, f.runtimeCatalog, {
      agent: false,
      model: false,
    });
    const { artifact, problems } = await checkJobPlan(
      candidate.source,
      sdk,
      AbortSignal.timeout(10_000),
    );
    if (!artifact) throw new Error(JSON.stringify(problems));
    return {
      status: 'valid' as const,
      artifact,
      sourceDigest: artifact.sourceDigest,
      sdkVersion: String(artifact.sdkVersion),
    };
  }

  async function validate(
    f: Fixture,
    draft: JobDraftReference,
    beforeRecord?: () => Promise<unknown>,
  ) {
    let candidate = await f.jobs.claimValidation(f.workspace.id);
    // A replacement can leave its predecessor queued for the existing validator.
    while (candidate) {
      const pending = candidate;
      const checked = await compileCandidate(f, pending);
      if (pending.id === draft.versionId) await beforeRecord?.();
      await f.jobs.recordValidation(
        f.workspace.id,
        pending.plan_id,
        pending.id,
        checked,
        pending.validation.attempt,
      );
      if (pending.id === draft.versionId) return;
      candidate = await f.jobs.claimValidation(f.workspace.id);
    }
    throw new Error('No candidate was queued for validation');
  }

  /** What the background checker does until nothing is left: compile plans, dry-run them, take setups live. */
  async function settle(f: Fixture) {
    for (let round = 0; round < 20; round++) {
      let worked = false;
      const candidate = await f.jobs.claimValidation(f.workspace.id);
      if (candidate) {
        worked = true;
        await f.jobs.recordValidation(
          f.workspace.id,
          candidate.plan_id,
          candidate.id,
          await compileCandidate(f, candidate),
          candidate.validation.attempt,
        );
      }
      const tried = await processJobPreview(
        f.sql,
        f.workspace.id,
        async ({ version: exact, preview }) => {
          if (exact.validation.status !== 'valid') throw new Error('Expected a compiled candidate');
          return {
            evidence: await previewJobPlan(
              exact.validation.artifact,
              preview,
              AbortSignal.timeout(10_000),
            ),
          };
        },
      );
      worked = tried || worked;
      worked = (await f.goLive.advance(f.workspace.id)) || worked;
      if (!worked) return;
    }
    throw new Error('The checker never settled');
  }

  const review = (f: Fixture, draft: JobDraftReference, cookie?: string) =>
    json<JobDraftReview>(f.browser(`/v1/job-drafts/${draft.draftId}/review`, undefined, cookie));

  async function completePreview(f: Fixture, queued: JobPreviewReport, reason: string) {
    expect(queued.status).toBe('queued');
    expect(
      await processJobPreview(f.sql, f.workspace.id, async ({ id, version: exact, preview }) => {
        expect(id).toBe(queued.id);
        expect(exact.id).toBe(queued.versionId);
        expect(preview.context.job).toMatchObject({ input: { reason }, focusRecordId: f.record });
        if (exact.validation.status !== 'valid') throw new Error('Expected a compiled candidate');
        return {
          evidence: await previewJobPlan(
            exact.validation.artifact,
            preview,
            AbortSignal.timeout(10_000),
          ),
        };
      }),
    ).toBe(true);
  }

  const shared = (overrides: Partial<Extract<JobAuthoringInput, { kind: 'shared' }>> = {}) =>
    ({ kind: 'shared', version, ...overrides }) satisfies JobAuthoringInput;
  const oneOff = (f: Fixture, reason: string, revisesDraftId?: string) =>
    ({
      kind: 'one_off',
      version,
      focusRecordId: f.record,
      input: { reason },
      ...(revisesDraftId ? { revisesDraftId } : {}),
    }) satisfies JobAuthoringInput;

  async function prepare(f: Fixture, body: JobAuthoringInput, key?: string, cookie?: string) {
    return json<JobDraftReference>(f.browser('/v1/job-drafts', body, cookie, key), 202);
  }

  /** A change to a plan, requested from the browser by the admin. */
  async function changePlan(f: Fixture, planId: string, action: AutomationChangeInput['action']) {
    const detail = await json<AutomationDetail>(f.browser(`/v1/automations/plan/${planId}`));
    return json<AutomationStatus>(
      f.browser('/v1/automations/changes', {
        action,
        target: { kind: 'plan', id: planId },
        component: { kind: 'plan' },
        expectedRevision: detail.revision,
        idempotencyKey: randomUUID(),
      }),
      202,
    );
  }

  const stepDraft = ({ steps }: AutomationStatus): JobDraftReference => {
    const step = steps.find(({ kind }) => kind === 'job');
    if (!step?.draftId || !step.revisionId || !step.ref) throw new Error('Missing Job draft');
    return {
      draftId: step.draftId,
      versionId: step.revisionId,
      planId: step.ref.id,
      reviewPath: '',
      validation: { status: 'pending' },
    };
  };

  async function scheduledDraft(f: Fixture, definition: JobPlanVersionInput = version) {
    const draft = await prepare(f, {
      ...oneOff(f, 'Schedule once'),
      version: definition,
      startAt: jobStartAtForInstant(new Date(Date.now() + 3_600_000), 'Asia/Jerusalem'),
    });
    await validate(f, draft);
    return draft;
  }

  async function scheduledReview(f: Fixture, draft: JobDraftReference) {
    const { start } = await review(f, draft);
    if (!start?.input.startAt) throw new Error('Missing scheduled review');
    const path = `/v1/job-plans/${draft.planId}/jobs`;
    const prepared = await json<PreparedJob>(f.browser(`${path}/prepare`, start.input));
    expect(prepared.startAt).toEqual(start.input.startAt);
    const input = {
      ...start.input,
      startAt: start.input.startAt,
      approvalProof: prepared.approvalProof,
    };
    return {
      start,
      path,
      input,
      confirm: () => json<JobStartReceipt>(f.browser(path, input, undefined, start.requestId), 202),
    };
  }

  async function waitForDatabaseTime(at: string) {
    await db.owner`select pg_sleep_until(${at}::timestamptz)`;
  }

  return {
    schema,
    version,
    reviewedVersion,
    testOrigin,
    catalog,
    fixture,
    json,
    cliAccess,
    oauth,
    chat,
    compileCandidate,
    validate,
    settle,
    review,
    completePreview,
    shared,
    oneOff,
    prepare,
    changePlan,
    stepDraft,
    scheduledDraft,
    scheduledReview,
    waitForDatabaseTime,
  };
}
