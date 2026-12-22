import { randomBytes, randomUUID } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { checkJobPlan } from '@retainer/runner/job';
import { RetainerClient } from '@retainer/sdk';
import {
  type AutomationChangeInput,
  type AutomationDetail,
  type AutomationPage,
  type AutomationPrepareInput,
  type AutomationStatus,
  JOB_AUTHORING_TOOLS,
  type JobAuthoringInput,
  type JobDetail,
  type JobDraftReference,
  type JobDraftReview,
  type JobDraftStatus,
  type JobPlanAuthoring,
  type JobPlanVersionInput,
  type JobPreviewReport,
  type JobStartReceipt,
  jobStartAtForInstant,
  type PreparedJob,
  type VoicePublicationReview,
  voiceAgentDefinition,
} from '@retainer/shared';
import { expect, it } from 'vitest';
import { googleCalendarManifest } from '../../../runner/src/google-calendar-contract.js';
import { previewJobPlan } from '../../../runner/src/job-preview.js';
import { revokeCliLogin } from '../../src/accounts/cli-logins.js';
import { createJobsApi } from '../../src/api/routes/jobs-service.js';
import { cliOAuthSettings, lookupOAuthToken, oauthSettings } from '../../src/auth/oauth-token.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { inWorkspace, lockWhatsAppAuthorization } from '../../src/db/tx.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { installedTools } from '../../src/extensions/tools.js';
import { lockJobConfiguration } from '../../src/job-runtime/delivery.js';
import { discoverJobWorkspaces, JobEngine } from '../../src/job-runtime/engine.js';
import { jobSdkDescription } from '../../src/jobs/check.js';
import { processJobPreview } from '../../src/jobs/previews.js';
import { jobRules } from '../../src/jobs/rules.js';
import { Jobs } from '../../src/jobs/service.js';
import { jobToolGrant } from '../../src/jobs/tool-contracts.js';
import {
  assignCustomerNumber,
  unassignCustomerNumber,
} from '../../src/operator/customer-numbers.js';
import { CustomerActions } from '../../src/voice-agents/actions.js';
import { CustomerConversations } from '../../src/voice-agents/conversation.js';
import { VoiceAgents } from '../../src/voice-agents/service.js';
import { deliverMail } from '../../src/worker/mail.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { RUNTIME_SECRET } from '../helpers/agent.js';
import { callTool } from '../helpers/app.js';
import { holdLock, lockWaiters, useTestDatabase } from '../helpers/db.js';
import { CODEX_CLIENT_ID, connect, fetchClientMetadata } from '../helpers/oauth.js';

const db = useTestDatabase({ perTestPools: true });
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

async function fixture(extensionCatalog?: ExtensionCatalog, mail = false) {
  const sql = db.connect({ role: RUNTIME_ROLE, max: 8 });
  const runtimeCatalog = extensionCatalog?.runtime ?? catalog;
  const jobs = new Jobs(sql, { catalog: runtimeCatalog, publicOrigin: testOrigin });
  const service = createJobsApi(sql, jobs, { catalog: runtimeCatalog, model: false, agent: false });
  const app = startAccountsApp(db, {
    mail,
    ...(extensionCatalog && { extensionCatalog }),
    fetchClientMetadata,
    jobs: service,
    agent: { runtimeSecret: RUNTIME_SECRET, readStoreUrl: db.url },
    voiceAgents: {
      voice: {
        secret: 'fixture-voice-runtime-secret',
        origin: 'https://voice.example.test',
        model: { provider: 'fake', model: 'fixture' },
      },
      twilio: { accountSid: `AC${'a'.repeat(32)}`, authToken: 'fixture' },
    },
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
  return { app, sql, jobs, service, workspace, org, admin, named, browser, record, runtimeCatalog };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function json<T>(response: Response | Promise<Response>, status = 200): Promise<T> {
  const res = await response;
  const body = await res.text();
  expect(res.status, body).toBe(status);
  return JSON.parse(body) as T;
}

async function cliAccess(f: Fixture) {
  const { access_token: token } = await connect(f.app.accounts, {
    cookie: f.admin.cookie,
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
          workspaceId: f.workspace.id,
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

async function oauth(f: Fixture, cookie = f.admin.cookie, otherApp = false, scope = 'read write') {
  const { access_token: token } = await connect(f.app.accounts, {
    cookie,
    workspaceId: f.workspace.id,
    scope,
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

type Tools = <T>(name: string, input: Record<string, unknown>) => Promise<T>;
async function chat(f: Fixture, cli?: Awaited<ReturnType<typeof cliAccess>>): Promise<Tools> {
  const request = cli?.request ?? f.browser;
  const created = await json<{ id: string }>(
    request('/v1/agent/chats', { client: cli ? 'cli' : 'web' }),
    201,
  );
  const stream = await json<{ token: string }>(request(`/v1/agent/chats/${created.id}/token`, {}));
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

type Candidate = NonNullable<Awaited<ReturnType<Jobs['claimValidation']>>>;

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

it('signs timing outside executable input and replays concurrent Start confirmations after opening', async () => {
  const f = await fixture();
  const draft = await scheduledDraft(f);
  const original = await scheduledReview(f, draft);
  const { startAt, ...immediate } = original.input;
  await db.owner`update workspaces set settings=jsonb_build_object('timeZone','America/New_York')
    where id=${f.workspace.id}`;
  expect(await json(f.browser(`/v1/job-drafts/${draft.draftId}`))).toMatchObject({ startAt });
  expect(await json(f.browser('/v1/jobs/capabilities'))).toMatchObject({
    timeZone: 'America/New_York',
  });
  expect(
    (await f.browser(original.path, immediate, undefined, original.start.requestId)).status,
  ).toBe(409);
  expect(
    (
      await f.browser(
        original.path,
        {
          ...original.input,
          startAt: jobStartAtForInstant(new Date(startAt.at), 'UTC'),
        },
        undefined,
        original.start.requestId,
      )
    ).status,
  ).toBe(409);
  const otherSession = await f.app.signIn(f.admin.profile);
  expect(
    (await f.browser(original.path, original.input, otherSession.cookie, original.start.requestId))
      .status,
  ).toBe(409);
  expect((await f.browser('/v1/job-drafts', { ...shared(), startAt })).status).toBe(400);
  expect(
    (
      await f.browser('/v1/job-drafts', {
        ...oneOff(f, 'Old time'),
        startAt: { at: '2025-12-01T10:00:00Z', timeZone: 'UTC' },
      })
    ).status,
  ).toBe(409);

  const next = await prepare(f, {
    ...oneOff(f, 'Revise timing', draft.draftId),
    startAt: { at: new Date(Date.now() + 3_600_000).toISOString(), timeZone: 'UTC' },
  });
  await validate(f, next);
  const revised = await scheduledReview(f, next);
  expect(
    (
      await f.browser(
        revised.path,
        {
          ...revised.input,
          approvalProof: original.input.approvalProof,
        },
        undefined,
        revised.start.requestId,
      )
    ).status,
  ).toBe(409);

  // Advance only this fixture's draft to the approaching boundary, then read its exact proof.
  await db.owner`update job_drafts set start_at=date_trunc('milliseconds',clock_timestamp())
    +interval '4 seconds' where id=${next.draftId}`;
  const upcoming = await scheduledReview(f, next);
  const at = upcoming.input.startAt.at;
  const held = await holdLock(
    db,
    (tx) => tx`select id from job_drafts where id=${next.draftId} for update`,
  );
  const first = upcoming.confirm();
  try {
    await lockWaiters(db, 1);
    const second = upcoming.confirm();
    try {
      await lockWaiters(db, 2);
      await waitForDatabaseTime(at);
    } finally {
      await held.release();
    }
    const [one, two] = await Promise.all([first, second]);
    expect(two).toEqual(one);
    expect(await upcoming.confirm()).toEqual(one);
    expect(await json(f.browser(`${upcoming.path}/starts/${upcoming.start.requestId}`))).toEqual(
      one,
    );
    expect(
      await db.owner`select id,input,start_zone,
      started_at<start_at as before_open,expires_at=start_at+interval '24 hours' as full_day
      from jobs where plan_id=${next.planId}`,
    ).toEqual([
      {
        id: one.jobId,
        input: { reason: 'Revise timing' },
        start_zone: 'UTC',
        before_open: true,
        full_day: true,
      },
    ]);
    expect(await db.owner`select kind from job_inbox where job_id=${one.jobId}`).toEqual([
      { kind: 'start' },
    ]);
  } finally {
    await held.release();
  }
});

it('holds an early delivery, discovers the queue at opening, and leases one batch while delivery and Stop race it', async () => {
  const f = await fixture();
  const { confirm } = await scheduledReview(f, await scheduledDraft(f));
  const { jobId } = await confirm();
  const path = `/v1/jobs/${jobId}`;
  const engine = new JobEngine(f.sql);
  const executor = db.connect({ role: 'retainer_executor' });
  const due = async () => (await discoverJobWorkspaces(executor, 500)).includes(f.workspace.id);
  const note = (text: string) => f.browser(`${path}/deliveries`, { text }, undefined, randomUUID());
  const active = async (cookie?: string) =>
    (
      await json<AutomationPage>(f.browser('/v1/automations?filter=active', undefined, cookie))
    ).items.find(({ ref }) => ref.id === jobId);

  const [early, delivered] = await Promise.all([
    engine.claim(f.workspace.id, jobId),
    note('Early reply'),
  ]);
  expect(early).toBeNull();
  expect(delivered.status).toBe(202);
  expect(await due()).toBe(false);
  expect(await active()).toMatchObject({
    state: 'scheduled',
    start: { timeZone: 'Asia/Jerusalem' },
  });
  expect(await active(f.named.cookie)).toBeUndefined();
  expect(await db.owner`select id from job_runs where job_id=${jobId}`).toHaveLength(0);

  const [opening] = await db.owner<{ start_at: Date }[]>`update jobs
    set start_at=date_trunc('milliseconds',clock_timestamp())+interval '1 second'
    where id=${jobId} returning start_at`;
  if (!opening) throw new Error('Missing opening');
  await waitForDatabaseTime(opening.start_at.toISOString());
  expect(await due()).toBe(true);
  expect(await active()).toMatchObject({ state: 'queued' });
  const [first, second, received, stopped] = await Promise.all([
    engine.claim(f.workspace.id, jobId),
    engine.claim(f.workspace.id, jobId),
    note('In-window note'),
    f.browser(`${path}/stop`, {}),
  ]);
  expect([202, 409]).toContain(received.status);
  expect(stopped.status).toBe(200);
  const runs = [first, second].filter((run) => run !== null);
  expect(runs.length).toBeLessThanOrEqual(1);
  for (const claim of runs) {
    expect(claim.run.claimed_at.getTime()).toBeGreaterThanOrEqual(opening.start_at.getTime());
    expect(claim.run.claimed_at.getTime()).toBeLessThan(opening.start_at.getTime() + 3_600_000);
    expect(claim.deliveries.map(({ kind }) => kind).slice(0, 2)).toEqual(['start', 'note']);
  }
  expect(await engine.claim(f.workspace.id, jobId)).toBeNull();
  expect(await db.owner`select id from job_runs where job_id=${jobId}`).toHaveLength(runs.length);
  expect(await db.owner`select id from job_actions where job_id=${jobId}`).toHaveLength(0);
});

it('rejects a first lease when real validation crosses closing and expires it before another claim or Stop', async () => {
  const f = await fixture();
  const [focus] = await db.owner<
    { object_type_id: string; key: string }[]
  >`select r.object_type_id,f.key
    from records r join fields f on f.object_type_id=r.object_type_id and f.name='title'
    where r.id=${f.record}`;
  if (!focus) throw new Error('Missing task title filter');
  const draft = await scheduledDraft(f, {
    ...version,
    rules: {
      stopWhen: {
        objectTypeId: focus.object_type_id,
        filter: { [focus.key]: { eq: 'Different' } },
      },
    },
  });
  const { confirm } = await scheduledReview(f, draft);
  const { jobId } = await confirm();
  const path = `/v1/jobs/${jobId}`;
  const engine = new JobEngine(f.sql, undefined, { rules: jobRules });
  const [closing] = await db.owner<{ deadline: Date }[]>`update jobs
    set start_at=date_trunc('milliseconds',clock_timestamp())-interval '59 minutes 56 seconds'
    where id=${jobId} returning start_at+interval '60 minutes' as deadline`;
  if (!closing) throw new Error('Missing closing time');
  const held = await holdLock(db, (tx) => tx`lock table records in access exclusive mode`);
  try {
    const claim = engine.claim(f.workspace.id, jobId);
    await lockWaiters(db, 1);
    await waitForDatabaseTime(closing.deadline.toISOString());
    const tick = engine.tick(f.workspace.id);
    await lockWaiters(db, 2);
    const stop = f.browser(`${path}/stop`, {});
    const delivery = f.browser(
      `${path}/deliveries`,
      { text: 'Late reply' },
      undefined,
      randomUUID(),
    );
    await held.release();
    expect(await claim).toBeNull();
    expect(await tick).toBe(1);
    expect((await stop).status).toBe(409);
    expect((await delivery).status).toBe(409);
  } finally {
    await held.release();
  }
  expect(await json<JobDetail>(f.browser(path))).toMatchObject({
    state: 'expired',
    stateReason: 'missed_start',
    runsStarted: 0,
    sendCount: 0,
  });
  expect(await db.owner`select kind from job_inbox where job_id=${jobId}`).toEqual([
    { kind: 'start' },
  ]);
  expect(await db.owner`select id from job_actions where job_id=${jobId}`).toHaveLength(0);
});

it('shows a stuck missed start before the sweep and atomically acknowledges it only for the owner', async () => {
  const f = await fixture();
  const draft = await scheduledDraft(f);
  const { jobId } = await (await scheduledReview(f, draft)).confirm();
  const executor = db.connect({ role: 'retainer_executor' });
  const due = async () => (await discoverJobWorkspaces(executor, 500)).includes(f.workspace.id);
  const path = `/v1/jobs/${jobId}/acknowledge-missed-start`;
  expect((await f.browser(path, {})).status).toBe(409);
  expect(await due()).toBe(false);
  await db.owner`update jobs set state='stuck', state_reason='job_authority_lost',
    start_at=clock_timestamp()-interval '60 minutes' where id=${jobId}`;
  expect(await due()).toBe(true);
  const items = async (filter: string, cookie?: string) =>
    (await json<AutomationPage>(f.browser(`/v1/automations?filter=${filter}`, undefined, cookie)))
      .items;
  expect(await items('attention')).toEqual([
    expect.objectContaining({
      ref: { kind: 'job', id: jobId },
      state: 'expired',
      attention: ['missed_start'],
    }),
  ]);
  expect(await items('active')).toEqual([]);
  expect(await items('completed')).toHaveLength(1);
  expect(await items('attention', f.named.cookie)).toEqual([]);
  expect((await f.browser(path, {}, f.named.cookie)).status).toBe(404);
  await setWorkspaceMember(db.owner, {
    workspace: f.workspace.id,
    email: f.named.profile.email,
    role: 'admin',
  });
  expect(await items('attention', f.named.cookie)).toEqual([]);
  expect(await items('completed', f.named.cookie)).toEqual([
    expect.objectContaining({
      ref: { kind: 'job', id: jobId },
      state: 'expired',
      start: expect.objectContaining({ missed: true }),
    }),
  ]);
  expect((await f.browser(path, {}, f.named.cookie)).status).toBe(404);

  await setWorkspaceMember(db.owner, {
    workspace: f.workspace.id,
    email: f.admin.profile.email,
    role: 'viewer',
  });
  expect(await items('attention')).toEqual([]);
  await setWorkspaceMember(db.owner, {
    workspace: f.workspace.id,
    email: f.admin.profile.email,
    role: 'editor',
  });

  const acknowledge = () => json<JobDetail>(f.browser(path, {}));
  const [one, two] = await Promise.all([acknowledge(), acknowledge()]);
  expect(one).toMatchObject({ state: 'expired', missedStartAcknowledgedAt: expect.any(String) });
  expect(two.missedStartAcknowledgedAt).toBe(one.missedStartAcknowledgedAt);
  expect(await items('attention')).toEqual([]);
  expect(await items('completed')).toHaveLength(1);
  expect(await due()).toBe(false);
});

it.each(['web Chat', 'OAuth MCP', 'CLI Chat', 'direct CLI'] as const)(
  '%s prepares and revises one-offs and shared plans, with exact preview and browser decisions',
  async (surface) => {
    const f = await fixture();
    const cli =
      surface.startsWith('CLI') || surface === 'direct CLI' ? await cliAccess(f) : undefined;
    const mcp = surface === 'OAuth MCP' ? await oauth(f) : undefined;
    try {
      let tool: Tools | undefined;
      if (mcp) {
        const listed = await mcp.client.listTools();
        expect(listed.tools.map(({ name }) => name)).toEqual(
          expect.arrayContaining([...JOB_AUTHORING_TOOLS]),
        );
        tool = async <T>(name: string, input: Record<string, unknown>) => {
          const result = await callTool<T>(mcp.client, name, input);
          expect(result.isError, JSON.stringify(result.body)).toBe(false);
          return result.body;
        };
      } else if (surface !== 'direct CLI') tool = await chat(f, cli);
      const direct = () => {
        if (!cli) throw new Error('Missing the first-party CLI login');
        return cli.client;
      };
      const stage = (body: JobAuthoringInput) =>
        tool ? tool<JobDraftReference>('prepare_job', body) : direct().prepareJobDraft(body);
      const status = (draftId: string) =>
        tool
          ? tool<JobDraftStatus>('get_job_draft_status', { draftId })
          : direct().jobDraftStatus(draftId);
      const editable = (planId: string, draftId?: string) =>
        tool
          ? tool<JobPlanAuthoring>('get_job_plan_for_edit', {
              planId,
              ...(draftId ? { draftId } : {}),
            })
          : direct().jobPlanForEdit(planId, draftId);
      const preview = async ({ planId, versionId }: JobDraftReference, reason: string) => {
        const sample = { focusRecordId: f.record, input: { reason } };
        const queued = tool
          ? await tool<JobPreviewReport>('preview_job_plan', { planId, versionId, ...sample })
          : await direct().previewJob(planId, versionId, sample);
        await completePreview(f, queued, reason);
        const report = tool
          ? await tool<JobPreviewReport>('get_job_preview', {
              planId,
              versionId,
              previewId: queued.id,
            })
          : await direct().jobPreview(planId, versionId, queued.id);
        expect(report).toMatchObject({
          versionId,
          status: 'complete',
          evidence: { ending: 'finish' },
        });
      };

      const initial = await stage(oneOff(f, 'before'));
      expect(initial).toMatchObject({
        validation: { status: 'pending' },
        reviewUrl: `${testOrigin}/app/w/${f.workspace.slug}/jobs/drafts/${initial.draftId}`,
      });
      expect(initial).not.toHaveProperty('start');
      expect(await status(initial.draftId)).toMatchObject({ state: 'pending' });
      await validate(f, initial);
      const old = await review(f, initial);
      const oldStart = old.start;
      if (!oldStart) throw new Error('Missing the predecessor’s Start input');
      const oldProof = await json<PreparedJob>(
        f.browser(`/v1/job-plans/${initial.planId}/jobs/prepare`, oldStart.input),
      );
      const revised = await stage(oneOff(f, 'reviewed', initial.draftId));
      expect(revised.planId).toBe(initial.planId);
      expect(await status(initial.draftId)).toMatchObject({
        state: 'superseded',
        successor: { draftId: revised.draftId },
      });
      if (tool && !mcp)
        await expect(
          tool('prepare_job', oneOff(f, 'Another revision', initial.draftId)),
        ).rejects.toMatchObject({
          cause: { code: 'job_draft_closed', details: { successor: { draftId: revised.draftId } } },
        });
      await validate(f, revised);
      await preview(revised, 'reviewed');
      const exact = await review(f, revised);
      const start = exact.start;
      if (!start) throw new Error('Missing the reviewed Start input');
      expect(exact).toMatchObject({
        kind: 'one_off',
        canStart: true,
        version: { id: revised.versionId, source: version.source },
      });
      const path = `/v1/job-plans/${revised.planId}/jobs`;
      expect(
        (
          await f.browser(
            path,
            { ...oldStart.input, approvalProof: oldProof.approvalProof },
            undefined,
            oldStart.requestId,
          )
        ).status,
      ).toBe(409);
      expect(
        (await f.browser(`${path}/prepare`, { ...start.input, input: { reason: 'substitution' } }))
          .status,
      ).toBe(409);
      const proof = await json<PreparedJob>(f.browser(`${path}/prepare`, start.input));
      const confirm = () =>
        json<JobStartReceipt>(
          f.browser(
            path,
            { ...start.input, approvalProof: proof.approvalProof },
            undefined,
            start.requestId,
          ),
          202,
        );
      const receipts = await Promise.all([confirm(), confirm()]);
      expect(receipts[0]).toEqual(receipts[1]);
      const jobId = receipts[0]?.jobId;
      expect(
        await db.owner`select id,version_id,input,focus_record_id from jobs where plan_id=${revised.planId}`,
      ).toEqual([
        {
          id: jobId,
          version_id: revised.versionId,
          input: { reason: 'reviewed' },
          focus_record_id: f.record,
        },
      ]);
      const fresh = await f.app.signIn(f.admin.profile);
      expect(await review(f, revised, fresh.cookie)).toMatchObject({
        state: 'started',
        startedJobId: jobId,
        canStart: false,
      });
      expect(
        await json(f.browser(`${path}/starts/${start.requestId}`, undefined, fresh.cookie)),
      ).toBeNull();
      expect(await json(f.browser(`${path}/starts/${start.requestId}`))).toEqual(receipts[0]);

      const proposed = await stage(shared());
      await validate(f, proposed);
      await json(f.browser(`/v1/job-drafts/${proposed.draftId}/approve`, {}));
      const plans = tool
        ? await tool<{ items: { id: string }[] }>('list_job_plans', {})
        : await direct().jobPlans();
      expect(plans.items).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: proposed.planId })]),
      );
      const base = await editable(proposed.planId);
      expect(base).toMatchObject({ activeVersionId: proposed.versionId, definition: version });
      const original = await json<JobStartReceipt>(
        f.browser(
          `/v1/job-plans/${proposed.planId}/jobs`,
          {
            expectedVersionId: proposed.versionId,
            input: { reason: 'old pin' },
            focusRecordId: f.record,
          },
          undefined,
          randomUUID(),
        ),
        202,
      );
      const edit = await stage(
        shared({
          target: { planId: proposed.planId, expectedActiveVersionId: base.activeVersionId },
          version: {
            ...base.definition,
            goal: 'Next version',
            grantCeiling: {
              ...version.grantCeiling,
              triggerMember: { userId: f.named.userId, accounts: [] },
            },
          },
          routing: {
            kind: 'replace',
            pending: 'drain',
            triggers: [{ mode: 'start', source: { kind: 'schedule', cron: '0 8 * * *' } }],
          },
        }),
      );
      expect((await editable(proposed.planId, edit.draftId)).versionId).toBe(edit.versionId);
      await validate(f, edit);
      await preview(edit, 'shared dry run before approval');
      expect(await review(f, edit)).toMatchObject({
        baseVersionId: proposed.versionId,
        version: {
          id: edit.versionId,
          goal: 'Next version',
          consent: { canGrant: false, granted: false },
        },
      });
      expect((await f.browser(`/v1/job-drafts/${edit.draftId}/approve`, {})).status).toBe(409);
      expect(
        (await f.browser(`/v1/job-drafts/${edit.draftId}/triggers`, { index: 0 })).status,
      ).toBe(409);
      const namedReview = await review(f, edit, f.named.cookie);
      expect(namedReview.version.consent).toMatchObject({ canGrant: true, granted: false });
      const consent = `/v1/job-plans/${edit.planId}/versions/${edit.versionId}/consent`;
      expect(
        (await f.browser(consent, { bindingDigest: namedReview.version.consent?.bindingDigest }))
          .status,
      ).toBe(403);
      await json(
        f.browser(
          consent,
          { bindingDigest: namedReview.version.consent?.bindingDigest },
          f.named.cookie,
        ),
      );
      await json(f.browser(`/v1/job-drafts/${edit.draftId}/approve`, {}));
      expect(await db.owner`select version_id from jobs where id=${original.jobId}`).toEqual([
        { version_id: proposed.versionId },
      ]);
      expect(
        await db.owner`select active_version_id from job_plans where id=${edit.planId}`,
      ).toEqual([{ active_version_id: proposed.versionId }]);
      const activate = () =>
        json<{ triggerId: string }>(
          f.browser(`/v1/job-drafts/${edit.draftId}/triggers`, { index: 0 }),
          201,
        );
      const [first, repeat] = await Promise.all([activate(), activate()]);
      expect(first).toEqual(repeat);
      const next = await json<JobStartReceipt>(
        f.browser(
          `/v1/job-plans/${edit.planId}/jobs`,
          {
            expectedVersionId: edit.versionId,
            input: { reason: 'new pin' },
          },
          undefined,
          randomUUID(),
        ),
        202,
      );
      expect(await db.owner`select version_id from jobs where id=${next.jobId}`).toEqual([
        { version_id: edit.versionId },
      ]);
      expect(await review(f, edit)).toMatchObject({
        state: 'approved',
        proposals: [{ triggerId: first.triggerId }],
        triggers: [{ id: first.triggerId }],
      });
    } finally {
      await mcp?.client.close();
    }
  },
);

async function tableCounts(f: Fixture) {
  const [row] = await db.owner`select
    (select count(*)::int from job_plans where workspace_id=${f.workspace.id}) as plans,
    (select count(*)::int from job_plan_versions where workspace_id=${f.workspace.id}) as versions,
    (select count(*)::int from job_drafts where workspace_id=${f.workspace.id}) as drafts,
    (select count(*)::int from jobs where workspace_id=${f.workspace.id}) as jobs,
    (select count(*)::int from job_previews where workspace_id=${f.workspace.id}) as previews`;
  return row;
}

it('accepts an earlier MCP shared plan ID and exact-version status request', async () => {
  const f = await fixture();
  const base = await prepare(f, shared());
  await validate(f, base);
  await json(f.browser(`/v1/job-drafts/${base.draftId}/approve`, {}));
  const connection = await oauth(f);
  try {
    const reader = await oauth(f, f.admin.cookie, true, 'read');
    try {
      expect((await callTool(reader.client, 'get_job_plan', { planId: base.planId })).isError).toBe(
        false,
      );
      expect(
        await callTool(reader.client, 'get_job_plan_for_edit', { planId: base.planId }),
      ).toMatchObject({ isError: true, body: { error: { code: 'forbidden' } } });
    } finally {
      await reader.client.close();
    }
    const result = await callTool<JobDraftReference>(connection.client, 'prepare_job', {
      kind: 'shared',
      planId: base.planId,
      version,
    });
    expect(result.isError, JSON.stringify(result.body)).toBe(false);
    expect(await review(f, result.body)).toMatchObject({ baseVersionId: base.versionId });
    expect(
      await callTool(connection.client, 'get_job_draft_status', {
        planId: result.body.planId,
        versionId: result.body.versionId,
      }),
    ).toMatchObject({ isError: false, body: { status: 'pending' } });
  } finally {
    await connection.client.close();
  }
});

it('serializes preparation retries and competing refinements, and rolls back the plan with its review', async () => {
  const f = await fixture();
  const start = oneOff(f, 'Before');
  const attempts = await Promise.all(
    Array.from({ length: 4 }, () => prepare(f, start, 'same-preparation')),
  );
  const [first] = attempts;
  if (!first) throw new Error('Missing the original preparation');
  expect(attempts).toEqual([first, first, first, first]);
  const replay = await json<{ error: { code: string } }>(
    f.browser('/v1/job-drafts', oneOff(f, 'Changed'), undefined, 'same-preparation'),
    409,
  );
  expect(replay.error.code).toBe('idempotency_key_reused');
  expect(await tableCounts(f)).toMatchObject({
    plans: 1,
    versions: 1,
    drafts: 1,
    jobs: 0,
    previews: 0,
  });

  const responses = await Promise.all(
    ['a', 'b'].map((reason) => f.browser('/v1/job-drafts', oneOff(f, reason, first.draftId))),
  );
  expect(responses.map(({ status }) => status).sort()).toEqual([202, 409]);
  const [created, denied] = responses.sort((a, b) => a.status - b.status);
  if (!created || !denied) throw new Error('Missing refinement results');
  const winner = await json<JobDraftReference>(created, 202);
  const loser = await json(denied, 409);
  expect(loser).toMatchObject({
    error: { code: 'job_draft_closed', details: { successor: { draftId: winner.draftId } } },
  });
  expect(await tableCounts(f)).toMatchObject({
    plans: 1,
    versions: 2,
    drafts: 2,
    jobs: 0,
    previews: 0,
  });
  const beforeRead =
    await db.owner`select * from job_drafts where workspace_id=${f.workspace.id} order by id`;
  expect(await review(f, first)).toMatchObject({
    state: 'superseded',
    canStart: false,
    successor: { draftId: winner.draftId },
  });
  expect(await review(f, winner)).toMatchObject({ state: 'pending' });
  expect(
    await db.owner`select * from job_drafts where workspace_id=${f.workspace.id} order by id`,
  ).toEqual(beforeRead);

  // Use a real database exception after the plan and version inserts, at the review insert itself.
  await db.owner.unsafe(`
    create function test_reject_job_draft() returns trigger language plpgsql as $$
    begin
      if new.prepare_key = 'fail-review-write' then raise exception 'fixture failure'; end if;
      return new;
    end
    $$;
    create trigger test_reject_job_draft before insert on job_drafts
      for each row execute function test_reject_job_draft();
  `);
  try {
    const beforeFailure = await tableCounts(f);
    expect(
      (await f.browser('/v1/job-drafts', oneOff(f, 'Fails'), undefined, 'fail-review-write'))
        .status,
    ).toBe(500);
    expect(await tableCounts(f)).toEqual(beforeFailure);
    expect(
      await db.owner`select 1 from job_drafts where prepare_key='fail-review-write'`,
    ).toHaveLength(0);
  } finally {
    await db.owner.unsafe(
      'drop trigger test_reject_job_draft on job_drafts; drop function test_reject_job_draft()',
    );
  }
});

it('fences both approval routes with the saved base, including null, and preserves legacy approval', async () => {
  const f = await fixture();
  const first = await prepare(f, shared());
  const target = { planId: first.planId, expectedActiveVersionId: null };
  const competing = await prepare(f, shared({ target }));
  await validate(f, first);
  await validate(f, competing);
  const approve = (draft: JobDraftReference) =>
    f.browser(`/v1/job-drafts/${draft.draftId}/approve`, {});
  const direct = (draft: JobDraftReference, expectedActiveVersionId: string | null) =>
    f.browser(`/v1/job-plans/${draft.planId}/versions/${draft.versionId}/approve`, {
      expectedActiveVersionId,
    });
  const races = await Promise.all([approve(first), direct(competing, null)]);
  expect(races.map(({ status }) => status).sort()).toEqual([200, 409]);
  const active = races[0]?.ok ? first : competing;
  const stale = races[0]?.ok ? competing : first;
  expect(await review(f, stale)).toMatchObject({
    baseVersionId: null,
    activeVersionId: active.versionId,
    stale: true,
    canApprove: false,
  });
  for (const denied of [await approve(stale), await direct(stale, active.versionId)])
    expect(await json(denied, 409)).toMatchObject({ error: { code: 'stale_version' } });

  const rebased = await prepare(
    f,
    shared({
      target: { planId: first.planId, expectedActiveVersionId: active.versionId },
      revisesDraftId: stale.draftId,
    }),
  );
  await validate(f, rebased);
  const [draftFirst, planRoute, draftRetry] = await Promise.all([
    json(approve(rebased)),
    json(direct(rebased, active.versionId)),
    json(approve(rebased)),
  ]);
  expect(draftFirst).toEqual({ versionId: rebased.versionId });
  expect(draftRetry).toEqual(draftFirst);
  expect(planRoute).toMatchObject({ id: rebased.versionId });
  await json(direct(rebased, rebased.versionId));
  await json(direct(rebased, stale.versionId), 409);
  const legacy = await json<{ id: string }>(
    f.browser(`/v1/job-plans/${first.planId}/versions`, version),
    202,
  );
  await validate(f, { ...rebased, versionId: legacy.id });
  await json(direct({ ...rebased, versionId: legacy.id }, rebased.versionId));
  await json(approve(rebased), 409);

  const firstEdit = await prepare(
    f,
    shared({ target: { planId: first.planId, expectedActiveVersionId: legacy.id } }),
  );
  await validate(f, firstEdit);
  const refinements = await Promise.all([
    approve(firstEdit),
    f.browser(
      '/v1/job-drafts',
      shared({
        target: { planId: first.planId, expectedActiveVersionId: legacy.id },
        revisesDraftId: firstEdit.draftId,
      }),
    ),
  ]);
  if (refinements[0]?.ok) {
    expect(refinements[1]?.status).toBe(409);
    expect(await review(f, firstEdit)).toMatchObject({ state: 'approved' });
  } else {
    expect(refinements[1]?.status).toBe(202);
    expect(await review(f, firstEdit)).toMatchObject({ state: 'superseded' });
    expect((await direct(firstEdit, legacy.id)).status).toBe(409);
  }
});

it('serializes a one-off Start against refinement', async () => {
  const f = await fixture();
  const draft = await prepare(f, oneOff(f, 'race'));
  await validate(f, draft);
  const { start } = await review(f, draft);
  if (!start) throw new Error('Missing the reviewed Start input');
  const path = `/v1/job-plans/${draft.planId}/jobs`;
  const proof = await json<PreparedJob>(f.browser(`${path}/prepare`, start.input));
  const [refine, confirm] = await Promise.all([
    f.browser('/v1/job-drafts', oneOff(f, 'refine while Starting', draft.draftId)),
    f.browser(
      path,
      { ...start.input, approvalProof: proof.approvalProof },
      undefined,
      start.requestId,
    ),
  ]);
  expect([refine.status, confirm.status].sort()).toEqual([202, 409]);
  const saved = await review(f, draft);
  expect(saved.state).toBe(confirm.ok ? 'started' : 'superseded');
  const counts = await tableCounts(f);
  expect(counts).toMatchObject({ jobs: confirm.ok ? 1 : 0, drafts: refine.ok ? 2 : 1 });
});

it('requires live membership and the preparing OAuth app, with browser authority kept separate', async () => {
  const f = await fixture();
  const cli = await cliAccess(f);
  const first = oneOff(f, 'credential checks');
  const draft = await cli.client.prepareJobDraft(first);
  const cliChat = await chat(f, cli);
  await validate(f, draft);
  for (const [path, body] of [
    [`/v1/job-drafts/${draft.draftId}/review`],
    [`/v1/job-drafts/${draft.draftId}/approve`, {}],
    [`/v1/job-drafts/${draft.draftId}/triggers`, { index: 0 }],
  ] as const)
    expect((await cli.request(path, body)).status).toBe(403);

  const sample = { input: { reason: 'CLI sample' }, focusRecordId: f.record };
  const directPreview = await cli.client.previewJob(draft.planId, draft.versionId, sample);
  await completePreview(f, directPreview, 'CLI sample');
  await expect(cliChat('prepare_job', shared())).resolves.toBeDefined();
  const chatPreview = await cliChat<JobPreviewReport>('preview_job_plan', {
    planId: draft.planId,
    versionId: draft.versionId,
    ...sample,
  });
  await completePreview(f, chatPreview, 'CLI sample');

  const otherWorkspace = await createWorkspace(db.owner, {
    organization: f.org.id,
    name: 'Another workspace',
    slug: `jobs-other-${randomUUID().slice(0, 8)}`,
  });
  await setWorkspaceMember(db.owner, {
    workspace: otherWorkspace.id,
    email: f.admin.profile.email,
    role: 'admin',
  });
  expect(
    (
      await f.browser(
        `/v1/job-drafts/${draft.draftId}/review`,
        undefined,
        f.admin.cookie,
        undefined,
        otherWorkspace.id,
      )
    ).status,
  ).toBe(404);
  expect(
    (await f.browser(`/v1/job-drafts/${draft.draftId}/review`, undefined, f.named.cookie)).status,
  ).toBe(404);
  expect(
    (await f.browser('/v1/job-drafts', oneOff(f, 'wrong owner', draft.draftId), f.named.cookie))
      .status,
  ).toBe(404);

  const oauthEditor = await oauth(f, f.named.cookie);
  const wrongApp = await oauth(f, f.named.cookie, true);
  try {
    const seed = await callTool<JobDraftReference>(oauthEditor.client, 'prepare_job', shared());
    expect(seed.isError, JSON.stringify(seed.body)).toBe(false);
    const { draftId, planId, versionId } = seed.body;
    expect((await callTool(wrongApp.client, 'get_job_draft_status', { draftId })).isError).toBe(
      true,
    );
    expect(
      (await callTool(wrongApp.client, 'get_job_plan_for_edit', { planId, draftId })).isError,
    ).toBe(true);
    await validate(f, seed.body);
    expect(
      (await callTool(wrongApp.client, 'preview_job_plan', { planId, versionId, input: {} }))
        .isError,
    ).toBe(true);
    const revised = await callTool<JobDraftReference>(
      oauthEditor.client,
      'prepare_job',
      shared({ revisesDraftId: draftId }),
    );
    expect(revised.isError, JSON.stringify(revised.body)).toBe(false);
    expect(revised.body.planId).toBe(planId);
    expect(
      (
        await callTool(
          oauthEditor.client,
          'prepare_job',
          shared({ target: { planId, expectedActiveVersionId: null } }),
        )
      ).isError,
    ).toBe(true);
    const caller = await lookupOAuthToken(f.sql, oauthEditor.token, oauthSettings(ORIGIN));
    await validate(f, revised.body);
    const queued = await f.service.preview(
      caller,
      planId,
      revised.body.versionId,
      { input: {} },
      'mcp',
    );
    await db.owner`delete from oauth_consents where user_id=${f.named.userId} and client_id<>${CODEX_CLIENT_ID}`;
    await expect(f.jobs.proposeDraft(caller, 'mcp', shared())).rejects.toMatchObject({
      status: 403,
    });
    await expect(f.jobs.getDraftStatus(caller, 'mcp', revised.body.draftId)).rejects.toMatchObject({
      status: 403,
    });
    const noExecution = async () => {
      throw new Error('Revocation must prevent preview execution');
    };
    expect(await processJobPreview(f.sql, f.workspace.id, noExecution)).toBe(false);
    expect(
      await db.owner`select status,evidence from job_previews where id=${queued.id}`,
    ).toMatchObject([{ status: 'failed', evidence: { code: 'preview_unavailable' } }]);

    const wrongAppCaller = await lookupOAuthToken(f.sql, wrongApp.token, oauthSettings(ORIGIN));
    await setWorkspaceMember(db.owner, {
      workspace: f.workspace.id,
      email: f.named.profile.email,
      role: 'viewer',
    });
    await expect(f.jobs.proposeDraft(wrongAppCaller, 'mcp', shared())).rejects.toMatchObject({
      status: 403,
    });
  } finally {
    await Promise.all([oauthEditor.client.close(), wrongApp.client.close()]);
  }
});

it('requires a short name on every draft and shows it with the description in reviews and lists', async () => {
  const f = await fixture();
  const { name: _name, ...unnamed } = version;
  expect((await f.browser('/v1/job-drafts', shared({ version: unnamed as never }))).status).toBe(
    400,
  );
  const long = { ...version, name: 'A'.repeat(61) };
  expect((await f.browser('/v1/job-drafts', shared({ version: long }))).status).toBe(400);
  const connection = await oauth(f);
  try {
    expect(
      await callTool(connection.client, 'prepare_job', { kind: 'shared', version: unnamed }),
    ).toMatchObject({ isError: true });
    const described = {
      ...version,
      name: '  Pre-treatment reminders  ',
      description: 'Emails each patient two days before treatment. Stops after the visit.',
    };
    const result = await callTool<JobDraftReference>(connection.client, 'prepare_job', {
      kind: 'shared',
      version: described,
    });
    expect(result.isError, JSON.stringify(result.body)).toBe(false);
    const expected = { name: 'Pre-treatment reminders', description: described.description };
    expect((await review(f, result.body)).version).toMatchObject({
      ...expected,
      goal: version.goal,
      access: [],
    });
    // An unapproved shared plan is listed only for the browser admin.
    expect((await json<{ items: unknown[] }>(f.browser('/v1/job-plans'))).items).toContainEqual(
      expect.objectContaining({ id: result.body.planId, ...expected }),
    );
    expect(
      await callTool(connection.client, 'get_job_plan_for_edit', {
        planId: result.body.planId,
        draftId: result.body.draftId,
      }),
    ).toMatchObject({ isError: false, body: { definition: expected } });
  } finally {
    await connection.client.close();
  }
});

it('recovers a combined setup across OAuth, CLI and Chat and stages only one follow-up under concurrent retries', async () => {
  const f = await fixture();
  const claude = await oauth(f);
  const codex = await oauth(f, f.admin.cookie, true);
  const cli = await cliAccess(f);
  expect((await cli.client.listAutomations({ filter: 'setups' })).setups).toEqual([]);
  try {
    const [event] = await db.owner<{ id: string }[]>`select universal_id as id from object_types
      where workspace_id=${f.workspace.id} and name_singular='conversation'`;
    if (!event) throw new Error('Missing fixture event');
    const initial = {
      intent: 'create',
      idempotencyKey: randomUUID(),
      candidate: {
        kind: 'voice_agent',
        definition: {
          name: 'Reception across clients',
          language: 'English',
          instructions: 'Answer calls for the test clinic.',
          event: event.id,
          voice: { greeting: 'Hello, this is the test clinic.', style: '' },
        },
        jobSetup: {
          goal: 'Check booking before following up',
          start: 'After answered calls',
          direction: 'inbound',
        },
      },
    } as const;
    const first = await callTool<AutomationStatus>(claude.client, 'prepare_automation', {
      request: initial,
    });
    expect(first.isError, JSON.stringify(first.body)).toBe(false);
    const { requestId } = first.body;
    const [step] = first.body.steps;
    expect(step).toMatchObject({ state: 'waiting_for_review', kind: 'voice_agent' });
    const visible = await cli.client.listAutomations({ filter: 'setups', q: 'reception' });
    expect(visible.setups).toMatchObject([{ requestId }]);
    expect((await cli.client.getAutomationStatus(requestId)).jobSetup).toMatchObject({
      direction: 'inbound',
    });
    expect(
      (await f.browser(`/v1/automations/requests/${requestId}/status`, undefined, f.named.cookie))
        .status,
    ).toBe(404);
    expect(await db.owner`select id from job_drafts where workspace_id=${f.workspace.id}`).toEqual(
      [],
    );
    const kept = await json<{ savedId: string; revision: string }>(
      f.browser(`/v1/builds/${step?.draftId}/keep`, { action: 'propose' }),
    );
    const publication = await json<{ versionId: string }>(
      f.browser(`/v1/voice-agents/${kept.savedId}/publish`, { proposalId: kept.revision }),
    );
    await db.owner`update feature_build_drafts
      set receipt=jsonb_set(receipt,'{keptAt}',to_jsonb(now()-interval '31 days'))
      where id=${step?.draftId ?? null}`;
    await db.owner`select retainer_prune_feature_build_drafts()`;
    expect(
      await db.owner`select id from feature_build_drafts where id=${step?.draftId ?? null}`,
    ).toEqual([]);
    const missing = await callTool<AutomationStatus>(codex.client, 'get_automation_status', {
      requestId,
    });
    expect(missing.body.steps).toMatchObject([{ state: 'active' }, { state: 'waiting_for_line' }]);
    expect(missing.body.receipts).toMatchObject([
      { kind: 'propose_voice', id: kept.revision },
      { kind: 'publish_voice', id: publication.versionId },
    ]);
    await assignCustomerNumber(db.owner, {
      number: '+12025550138',
      providerId: `PN${randomUUID().replaceAll('-', '')}`,
      workspace: f.workspace.id,
      confirmWorkspace: f.workspace.id,
      agent: kept.savedId,
    });
    const [line] = await db.owner<{ id: string }[]>`select id from voice_agent_lines
      where workspace_id=${f.workspace.id} and agent_id=${kept.savedId}`;
    if (!line) throw new Error('No assigned fixture line');
    const input = {
      intent: 'continue',
      requestId,
      expectedRevision: first.body.revision,
      step: 'job',
      idempotencyKey: randomUUID(),
      lineId: line.id,
      candidate: {
        kind: 'shared',
        version: {
          ...version,
          grantCeiling: { ...version.grantCeiling, triggerMember: { userId: f.admin.userId } },
        },
      },
    } satisfies AutomationPrepareInput;
    const competing = { ...input, idempotencyKey: randomUUID() };
    const result = await Promise.all([
      callTool<AutomationStatus>(codex.client, 'prepare_automation', { request: input }),
      callTool<AutomationStatus>(codex.client, 'prepare_automation', { request: input }),
      cli.client.prepareAutomation(competing).then(
        (body) => ({ isError: false, body }),
        (error) => ({
          isError: true,
          body: { error: { code: error.code } },
        }),
      ),
    ]);
    const reading = await cli.client.getAutomationStatus(requestId);
    expect(result.some((value) => !value.isError)).toBe(true);
    const replay = await cli.client.prepareAutomation(result[2].isError ? input : competing);
    expect(replay).toMatchObject({ requestId, revision: reading.revision });
    await expect(
      cli.client.prepareAutomation({
        ...(result[2].isError ? input : competing),
        candidate: { ...input.candidate, version: { ...version, name: 'Different payload' } },
      }),
    ).rejects.toMatchObject({ code: 'idempotency_key_reused' });
    expect(reading.steps).toMatchObject([
      { revisionId: publication.versionId },
      { state: 'checking' },
    ]);
    expect(
      await db.owner`select id from job_drafts where workspace_id=${f.workspace.id}`,
    ).toHaveLength(1);
    const cliChat = await chat(f, cli);
    expect(await cliChat('get_automation_status', { requestId })).toMatchObject({
      revision: reading.revision,
    });
    const webChat = await chat(f);
    expect(await webChat('get_automation_status', { requestId })).toMatchObject({
      revision: reading.revision,
    });
    const draft = reading.steps.find(({ kind }) => kind === 'job');
    if (!draft?.draftId || !draft.revisionId || !draft.ref) throw new Error('Missing Job draft');
    await validate(f, stepDraft(reading));
    const preview = await cli.client.previewAutomation(requestId, {
      expectedRevision: reading.revision,
      component: 'job',
      idempotencyKey: randomUUID(),
      callSample: { outcome: 'answered', identified: true },
    });
    expect(preview.state).toBe('queued');
    expect(
      await db.owner`select call_sample from job_previews where id=${preview.previewId ?? null}`,
    ).toEqual([{ call_sample: { outcome: 'answered', identified: true } }]);
    const after = await cli.client.getAutomationStatus(requestId);
    expect(after.steps.at(-1)?.state).toBe('needs_approval');
    expect((await cli.request(`/v1/job-drafts/${draft.draftId}/approve`, {})).status).toBe(403);
    const review = await json<JobDraftReview>(f.browser(`/v1/job-drafts/${draft.draftId}/review`));
    const [firstPublication, retry] = await Promise.all(
      [0, 1].map(() =>
        json<{ versionId: string }>(
          f.browser(`/v1/job-drafts/${draft.draftId}/publish`, {
            allowAccess: review.version.consent?.bindingDigest,
          }),
        ),
      ),
    );
    expect(firstPublication).toEqual(retry);
    const [a] = await db.owner<{ triggerId: string }[]>`select id as "triggerId" from job_triggers
      where plan_id=${draft.ref.id} and status='enabled'`;
    expect((await cli.client.getAutomationStatus(requestId)).steps.at(-1)?.state).toBe('enabled');
    const detail = await cli.client.getAutomation({ kind: 'voice_agent', id: kept.savedId });
    expect(detail.voice?.followUps).toMatchObject([{ triggerId: a?.triggerId, lineId: line.id }]);
    const edit = {
      intent: 'edit',
      target: { kind: 'voice_agent', id: kept.savedId },
      component: { kind: 'voice_agent' },
      expectedRevision: detail.revision,
      idempotencyKey: randomUUID(),
      candidate: {
        kind: 'voice_agent',
        definition: {
          ...initial.candidate.definition,
          instructions: 'Use the updated test clinic reception instructions.',
        },
      },
    } satisfies AutomationPrepareInput;
    const newVoice = await cli.client.prepareAutomation(edit);
    expect(newVoice).toMatchObject({
      applied: true,
      undo: { requestId: newVoice.requestId },
      steps: [{ state: 'active' }],
    });
    expect((await cli.client.getAutomationStatus(newVoice.requestId)).steps[0]?.state).toBe(
      'active',
    );
    expect(await cli.client.getAutomationStatus(requestId)).toMatchObject({
      complete: true,
      decisions: [],
      steps: [{ state: 'superseded' }, {}],
    });
    await json(
      f.browser(`/v1/automations/prepare`, {
        intent: 'cancel',
        requestId,
        expectedRevision: reading.revision,
        idempotencyKey: randomUUID(),
      }),
      202,
    );
    expect((await cli.client.getAutomationStatus(requestId)).complete).toBe(true);
    expect(
      await db.owner`select status from job_triggers where id=${a?.triggerId ?? null}`,
    ).toEqual([{ status: 'enabled' }]);
  } finally {
    await Promise.all([claude.client.close(), codex.client.close()]);
  }
});

it('starts an approved record action directly, deduplicates concurrent requests and undoes its jobs', async () => {
  const f = await fixture();
  const [object] = await db.owner<{ id: string }[]>`select id from object_types
    where workspace_id=${f.workspace.id} and name_singular='task'`;
  if (!object) throw new Error('Missing record type');
  const draft = await prepare(
    f,
    shared({
      version: {
        ...version,
        recordAction: { objectTypeId: object.id, label: 'Check selected tasks' },
      },
    }),
  );
  await validate(f, draft);
  await json(f.browser(`/v1/job-drafts/${draft.draftId}/approve`, {}));
  const cli = await cliAccess(f);
  const target = { kind: 'plan', id: draft.planId } as const;
  expect((await cli.client.automationCapabilities()).authoring.write).toBe(true);
  const detail = await cli.client.getAutomation(target);
  const input = {
    intent: 'start',
    target,
    expectedRevision: detail.revision,
    idempotencyKey: 'start-1',
    candidate: {
      expectedVersionId: draft.versionId,
      recordIds: [f.record],
      input: { reason: 'fixture' },
    },
  } satisfies AutomationPrepareInput;
  const [first, second] = await Promise.all([
    cli.client.prepareAutomation(input),
    cli.client.prepareAutomation(input),
  ]);
  expect(first).toEqual(second);
  expect(first).toMatchObject({
    applied: true,
    undo: { requestId: first.requestId },
    decisions: [],
  });
  expect(await db.owner`select id from jobs where workspace_id=${f.workspace.id}`).toHaveLength(1);
  await cli.client.undoAutomationChange(first.requestId);
  await cli.client.undoAutomationChange(first.requestId);
  expect(await db.owner`select state from jobs where workspace_id=${f.workspace.id}`).toEqual([
    { state: 'stopped' },
  ]);
  const current = await cli.client.getAutomation(target);
  const paused = await cli.client.requestAutomationChange({
    target,
    component: { kind: 'plan' },
    action: 'pause',
    expectedRevision: current.revision,
    idempotencyKey: randomUUID(),
  });
  expect(paused).toMatchObject({ applied: true, undo: { requestId: paused.requestId } });
  await cli.client.undoAutomationChange(paused.requestId);
  expect(await db.owner`select status from job_plans where id=${draft.planId}`).toEqual([
    { status: 'active' },
  ]);
});

it('publishes an Editor’s exact draft and its rules in one transaction, and accepts the winning retry', async () => {
  const f = await fixture();
  const setup = (body: JobAuthoringInput) =>
    json<JobDraftReference>(f.browser('/v1/job-drafts', body, f.named.cookie, randomUUID()), 202);
  const publish = (draft: JobDraftReference, approval?: string, cookie = f.named.cookie) =>
    f.browser(`/v1/job-drafts/${draft.draftId}/publish`, { allowAccess: approval }, cookie);
  const startRule = {
    mode: 'start',
    source: { kind: 'schedule', cron: '0 10 * * 1' },
  } as const;
  const shared = {
    kind: 'shared',
    version: {
      ...version,
      grantCeiling: { ...version.grantCeiling, triggerMember: { userId: f.named.userId } },
    },
    triggers: [startRule],
  } satisfies JobAuthoringInput;
  const draft = await setup(shared);
  await validate(f, draft);
  const beforePublication = await json<{ versions: { id: string; reviewDraftId?: string }[] }>(
    f.browser(`/v1/job-plans/${draft.planId}`, undefined, f.named.cookie),
  );
  expect(beforePublication.versions[0]).toMatchObject({
    id: draft.versionId,
    reviewDraftId: draft.draftId,
  });
  const first = await review(f, draft, f.named.cookie);
  expect(first.canApprove).toBe(true);
  expect(first.version.consent).toMatchObject({ canGrant: true, granted: false });
  await json(publish(draft, undefined, f.admin.cookie), 409);
  await json(publish(draft, first.version.consent?.bindingDigest));
  await json(publish(draft, first.version.consent?.bindingDigest));
  const [before] =
    await db.owner`select id,created_at,next_tick_at from job_triggers where plan_id=${draft.planId}`;
  expect(before?.id).toBeTruthy();

  const target = { planId: draft.planId, expectedActiveVersionId: draft.versionId };
  const left = await setup({
    kind: 'shared',
    target,
    version: { ...shared.version, description: 'Clinic callback' },
  });
  await validate(f, left);
  const right = await setup({
    kind: 'shared',
    target,
    version: { ...shared.version, description: 'Callback request' },
  });
  await validate(f, right);
  expect((await review(f, left, f.named.cookie)).reusableConsent).toBe(true);
  const results = await Promise.all([publish(left), publish(right)]);
  expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
  const winner = results[0]?.status === 200 ? left : right;
  await json(publish(winner));
  expect(
    await db.owner`select id,created_at,next_tick_at from job_triggers where plan_id=${draft.planId}`,
  ).toEqual([before]);
  const [saved] =
    await db.owner`select consent_source_id from job_plan_versions where id=${winner.versionId}`;
  expect(saved?.consent_source_id).toBe(draft.versionId);

  const broadened = await setup({
    kind: 'shared',
    target: { ...target, expectedActiveVersionId: winner.versionId },
    routing: {
      kind: 'replace',
      pending: 'drain',
      triggers: [{ ...startRule, source: { ...startRule.source, cron: '0 10 * * 1-5' } }],
    },
    version: shared.version,
  });
  await validate(f, broadened);
  expect((await review(f, broadened, f.named.cookie)).reusableConsent).toBe(false);
  await json(publish(broadened), 409);
  expect(await db.owner`select active_version_id from job_plans where id=${draft.planId}`).toEqual([
    { active_version_id: winner.versionId },
  ]);
  await json(
    f.browser(
      `/v1/job-plans/${draft.planId}/pause`,
      { expectedVersionId: winner.versionId },
      f.named.cookie,
    ),
  );
  const restore = await json<JobDraftReference>(
    f.browser(
      `/v1/job-plans/${draft.planId}/versions/${draft.versionId}/restore`,
      { baseVersionId: winner.versionId },
      f.named.cookie,
      randomUUID(),
    ),
    202,
  );
  await validate(f, restore);
  await json(publish(restore));
  expect(
    await db.owner`select status,active_version_id from job_plans where id=${draft.planId}`,
  ).toEqual([{ status: 'paused', active_version_id: restore.versionId }]);
});

it('lets another account owner decline the requested Job use and rejects agent publication', async () => {
  const f = await fixture();
  const draft = await json<JobDraftReference>(
    f.browser(
      '/v1/job-drafts',
      {
        kind: 'shared',
        version: {
          ...version,
          grantCeiling: { ...version.grantCeiling, triggerMember: { userId: f.named.userId } },
        },
      },
      f.admin.cookie,
      randomUUID(),
    ),
    202,
  );
  await validate(f, draft);
  const accessPath = `/v1/job-drafts/${draft.draftId}/access`;
  await json(f.browser(accessPath, { action: 'request' }));
  expect((await review(f, draft, f.named.cookie)).consentRequest).toBe('requested');
  await json(f.browser(accessPath, { action: 'decline' }, f.named.cookie));
  expect((await review(f, draft)).consentRequest).toBe('declined');
  const { token, client } = await oauth(f);
  try {
    const denied = await f.app.api.request(`${ORIGIN}/v1/job-drafts/${draft.draftId}/publish`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect([401, 403]).toContain(denied.status);
    await json(f.browser(`/v1/job-drafts/${draft.draftId}/publish`, {}), 409);
  } finally {
    await client.close();
  }
});

it('reuses explicit Voice consent for greeting edits and asks the owner before changing the audience', async () => {
  const manifest = googleCalendarManifest({
    packageDigest: 'a'.repeat(64),
    handlerDigest: 'b'.repeat(64),
    runtimeContract: 1,
    version: '1.0.0',
  });
  const extensions = new ExtensionCatalog([
    { manifest, actorCeiling: 'integration', runtimeEnabled: true },
  ]);
  const f = await fixture(extensions);
  const workspace = f.workspace.id;
  const account = randomUUID();
  const installation = randomUUID();
  const digest = extensions.list()[0]?.digest;
  await db.owner`insert into extension_installations(id,workspace_id,registration_id,version,
    release_digest,state,connection_health,granted_actor,granted_scopes,granted_uses,created_by)
    values(${installation},${workspace},${manifest.universalId},${manifest.version},${digest ?? ''},
      'active','ok','integration','["read","write"]','["calendar_guests"]','{"type":"user","id":"fixture"}')`;
  await db.owner`insert into source_accounts(id,workspace_id,registration_id,provider,namespace,identity)
    values(${account},${workspace},${manifest.universalId},'google-calendar','fixture','fixture')`;
  await db.owner`insert into extension_connections(workspace_id,installation_id,owner,owner_id,state,health,source_account_id)
    values(${workspace},${installation},${db.owner.json({ type: 'user', id: f.named.userId, name: 'Calendar owner' })},
      ${f.named.userId},'active','ok',${account})`;
  const [event] = await db.owner<{ id: string }[]>`select universal_id as id from object_types
    where workspace_id=${workspace} and name_singular='conversation'`;
  const definition = {
    name: 'Clinic reception',
    language: 'English',
    instructions: 'Offer a consultation to callers.',
    event: event?.id,
    voice: { greeting: 'Hello from reception.' },
    actions: [
      {
        kind: 'find_times',
        name: 'availability',
        description: 'Read consultation availability',
        channels: ['voice'],
        accountOwner: f.named.userId,
        timeZone: 'UTC',
        hours: [{ days: [1, 2, 3, 4, 5], start: 540, end: 1020 }],
        durationMinutes: 30,
        stepMinutes: 30,
        noticeMinutes: 60,
        daysAhead: 7,
      },
    ],
  };
  type Saved = { savedId: string; revision: string };
  async function prepare(
    cookie: string,
    candidate: typeof definition,
    target?: { id: string; expectedVersionId: string },
  ) {
    const response = await f.browser(
      '/v1/builds',
      { feature: 'voice_agent', definition: candidate, target },
      cookie,
    );
    const { draftId } = await json<{ draftId: string }>(response);
    const path = `/v1/builds/${draftId}`;
    const { publicationReview } = await json<{
      publicationReview: VoicePublicationReview;
    }>(f.browser(path, undefined, cookie));
    return { path: `${path}/keep`, ...publicationReview };
  }
  // Each attempted action gets a fresh proposal so earlier decisions cannot affect later rows.
  const cli = await cliAccess(f);
  const cases = [
    {
      name: 'proposer',
      cookie: f.named.cookie,
      proposer: f.named.cookie,
      requested: false,
      allowed: ['publish'],
    },
    {
      name: 'admin',
      cookie: f.admin.cookie,
      proposer: f.named.cookie,
      requested: false,
      allowed: ['request'],
    },
    {
      name: 'asked owner',
      cookie: f.named.cookie,
      proposer: f.admin.cookie,
      requested: true,
      allowed: ['allow', 'decline'],
    },
    {
      name: 'read-only owner',
      cookie: f.named.cookie,
      proposer: f.admin.cookie,
      requested: true,
      allowed: [],
    },
    {
      name: 'CLI caller',
      cookie: f.admin.cookie,
      proposer: f.named.cookie,
      requested: false,
      allowed: [],
    },
    {
      name: 'open automation request',
      cookie: f.named.cookie,
      proposer: f.admin.cookie,
      requested: true,
      allowed: ['allow', 'decline', 'review'],
    },
  ];
  for (const test of cases) {
    for (const action of ['publish', 'request', 'allow', 'decline', 'review'] as const) {
      const candidate = { ...definition, name: `Decision ${test.name} ${action}` };
      const journey =
        test.name === 'open automation request'
          ? await json<AutomationStatus>(
              f.browser(
                '/v1/automations/prepare',
                {
                  intent: 'create',
                  idempotencyKey: randomUUID(),
                  candidate: { kind: 'voice_agent', definition: candidate },
                },
                test.proposer,
              ),
              202,
            )
          : undefined;
      const draftId = journey?.steps[0]?.draftId;
      const build = draftId
        ? {
            path: `/v1/builds/${draftId}/keep`,
            ...(
              await json<{ publicationReview: VoicePublicationReview }>(
                f.browser(`/v1/builds/${draftId}`, undefined, test.proposer),
              )
            ).publicationReview,
          }
        : await prepare(test.proposer, candidate);
      const pendingAction = test.proposer === f.named.cookie ? 'publish' : 'request';
      expect(build.actions[pendingAction].ok).toBe(true);
      expect(build.actions.allow.ok).toBe(false);
      expect(build.actions.decline.ok).toBe(false);
      expect(build.actions.review.ok).toBe(!!journey);
      const proposal = await json<Saved>(
        f.browser(
          build.path,
          { action: test.requested ? 'request_access' : 'propose' },
          test.proposer,
        ),
      );
      const requestId = journey?.requestId;
      if (test.name === 'read-only owner')
        await setWorkspaceMember(db.owner, {
          workspace,
          email: f.named.profile.email,
          role: 'viewer',
        });
      try {
        const path = `/v1/voice-agents/${proposal.savedId}`;
        const send = (p: string, body?: unknown) =>
          test.name === 'CLI caller' ? cli.request(p, body) : f.browser(p, body, test.cookie);
        const read = await send(path);
        if (test.name === 'CLI caller') expect(read.status).toBe(403);
        const current = read.ok
          ? await json<{ proposals: { id: string; review: VoicePublicationReview }[] }>(read)
          : { proposals: [] };
        const review = current.proposals.find(({ id }) => id === proposal.revision)?.review;
        const buildPath = build.path.replace(/\/keep$/, '');
        const kept = await send(buildPath);
        if (test.cookie === test.proposer && test.name !== 'CLI caller') {
          const keptReview = (await json<{ publicationReview: VoicePublicationReview }>(kept))
            .publicationReview;
          expect(keptReview.actions).toEqual(review?.actions);
        } else {
          // Build drafts retain their existing private review scope. Account owners review the proposal.
          expect([403, 404]).toContain(kept.status);
        }
        if (test.name === 'CLI caller') {
          const caller = await lookupOAuthToken(
            f.sql,
            cli.token,
            cliOAuthSettings(ORIGIN),
            workspace,
          );
          const agents = new VoiceAgents(f.sql, { accounts: true, catalog: extensions.runtime });
          const projection = await inWorkspace(f.sql, workspace, (tx) =>
            agents.publicationReview(
              tx,
              caller,
              voiceAgentDefinition.parse(candidate),
              proposal.savedId,
            ),
          );
          expect(Object.values(projection.actions).every(({ ok }) => !ok)).toBe(true);
        }
        const expected = test.allowed.includes(action);
        expect(review?.actions[action].ok ?? false, `${test.name} ${action}`).toBe(expected);
        if (action === 'review') {
          if (requestId)
            expect((await send(`/v1/automations/requests/${requestId}/status`)).ok).toBe(expected);
          continue;
        }
        const digest = review?.accessDigest ?? build.accessDigest;
        const response = await send(
          action === 'publish' ? `${path}/publish` : `${path}/access`,
          action === 'publish'
            ? {
                proposalId: proposal.revision,
                allowAccess: digest,
                reviewImpact: review?.impactDigest ?? undefined,
              }
            : { proposalId: proposal.revision, action, digest },
        );
        expect(response.ok, `${test.name} ${action}: ${await response.text()}`).toBe(expected);
        if (action === 'request' && expected) {
          const requested = await json<{
            proposals: { id: string; review: VoicePublicationReview }[];
          }>(send(path));
          const current = requested.proposals.find(({ id }) => id === proposal.revision)?.review;
          expect(current?.actions.request.ok).toBe(false);
          const repeat = () =>
            json<{ status: string }>(
              send(`${path}/access`, { proposalId: proposal.revision, action, digest }),
            );
          expect(await Promise.all([repeat(), repeat()])).toEqual([
            { status: 'requested' },
            { status: 'requested' },
          ]);
        }
      } finally {
        if (test.name === 'read-only owner')
          await setWorkspaceMember(db.owner, {
            workspace,
            email: f.named.profile.email,
            role: 'editor',
          });
      }
    }
  }

  const first = await prepare(f.named.cookie, definition);
  expect(first.missingOwners.map(({ id }) => id)).toEqual([f.named.userId]);
  await json(f.browser(first.path, { action: 'publish' }, f.named.cookie), 409);
  const saved = await json<Saved>(
    f.browser(first.path, { action: 'publish', allowAccess: first.accessDigest }, f.named.cookie),
  );
  const versionFor = async (proposal: string) => {
    const [row] = await db.owner<
      { id: string }[]
    >`select published_version_id as id from voice_agent_proposals where id=${proposal}`;
    if (!row?.id) throw new Error('Missing publication');
    return row.id;
  };
  const current = await versionFor(saved.revision);
  const greeting = { ...definition, voice: { greeting: 'Hello, this is the clinic.' } };
  const edit = await prepare(f.admin.cookie, greeting, {
    id: saved.savedId,
    expectedVersionId: current,
  });
  expect(edit.missingOwners).toEqual([]);
  const published = await json<Saved>(f.browser(edit.path, { action: 'publish' }));
  const updated = await versionFor(published.revision);
  const expanded = await prepare(
    f.admin.cookie,
    {
      ...greeting,
      actions: definition.actions.map((action) => ({ ...action, channels: ['voice', 'text'] })),
    },
    { id: saved.savedId, expectedVersionId: updated },
  );
  expect(expanded.missingOwners.map(({ id }) => id)).toEqual([f.named.userId]);
  await json(
    f.browser(expanded.path, { action: 'publish', allowAccess: expanded.accessDigest }),
    409,
  );
  const pending = await json<Saved>(f.browser(expanded.path, { action: 'request_access' }));
  const access = `/v1/voice-agents/${pending.savedId}/access`;
  await json(
    f.browser(
      access,
      { action: 'decline', digest: expanded.accessDigest, proposalId: pending.revision },
      f.named.cookie,
    ),
  );
  await json(
    f.browser(`/v1/voice-agents/${pending.savedId}/publish`, { proposalId: pending.revision }),
    409,
  );
  expect(
    await db.owner`select active_version_id from voice_agents where id=${pending.savedId}`,
  ).toEqual([{ active_version_id: updated }]);
  const target = { kind: 'voice_agent', id: saved.savedId } as const;
  const journeyEdit = async (instructions: string) => {
    const detail = await json<AutomationDetail>(
      f.browser(`/v1/automations/voice_agent/${target.id}`, undefined, f.named.cookie),
    );
    return json<AutomationStatus>(
      f.browser(
        '/v1/automations/prepare',
        {
          intent: 'edit',
          target,
          component: { kind: 'voice_agent' },
          expectedRevision: detail.revision,
          candidate: { kind: 'voice_agent', definition: { ...greeting, instructions } },
          idempotencyKey: randomUUID(),
        },
        f.named.cookie,
      ),
      202,
    );
  };
  const a = await journeyEdit('Offer a consultation and answer scheduling questions.');
  expect(a.applied).toBe(true);
  await json(f.browser(`/v1/automations/requests/${a.requestId}/undo`, {}, f.named.cookie));
  expect(await db.owner`select active_version_id from voice_agents where id=${target.id}`).toEqual([
    { active_version_id: updated },
  ]);
  const b = await journeyEdit('Offer a consultation during reception hours.');
  expect(b.applied).toBe(true);
  const [live] = await db.owner<
    { active_version_id: string }[]
  >`select active_version_id from voice_agents where id=${target.id}`;
  if (!live) throw new Error('Missing voice version');
  await json(
    f.app.v1(`/v1/voice-agents/${target.id}/versions/${live.active_version_id}/access`, {
      method: 'DELETE',
      cookie: f.named.cookie,
      workspace: f.workspace.id,
    }),
  );
  await json(f.browser(`/v1/automations/requests/${b.requestId}/undo`, {}, f.named.cookie), 409);
  const revoked = await journeyEdit('Offer a consultation in the mornings.');
  expect(revoked.applied).toBeUndefined();
  expect(revoked.needsDecision).toBeDefined();
  expect(await db.owner`select active_version_id from voice_agents where id=${target.id}`).toEqual([
    live,
  ]);

  const secondAccount = randomUUID();
  await db.owner`insert into source_accounts(id,workspace_id,registration_id,provider,namespace,identity)
    values(${secondAccount},${workspace},${manifest.universalId},'google-calendar','second-fixture','second')`;
  await db.owner`insert into extension_connections(workspace_id,installation_id,owner,owner_id,state,health,source_account_id)
    values(${workspace},${installation},${db.owner.json({ type: 'user', id: f.admin.userId, name: 'Author' })},${f.admin.userId},'active','ok',${secondAccount})`;
  const twoCalendars = (name: string, listed = false) =>
    json<AutomationStatus>(
      f.browser('/v1/automations/prepare', {
        intent: 'create',
        idempotencyKey: randomUUID(),
        candidate: {
          kind: 'voice_agent',
          definition: {
            ...definition,
            name,
            actions: listed
              ? [
                  {
                    ...definition.actions[0],
                    accountOwner: undefined,
                    members: [
                      { member: f.named.userId, calendar: true },
                      { member: f.admin.userId, calendar: true },
                    ],
                  },
                  {
                    ...definition.actions[0],
                    name: 'named_times',
                    accountOwner: undefined,
                    members: [{ member: f.named.userId, calendar: true }],
                  },
                ]
              : [
                  ...definition.actions,
                  {
                    ...definition.actions[0],
                    name: 'second_calendar',
                    accountOwner: f.admin.userId,
                  },
                ],
          },
        },
      }),
      202,
    );
  const both = await twoCalendars('Two calendars');
  const bothDraft = both.steps[0]?.draftId;
  if (!bothDraft) throw new Error('Missing voice draft');
  const bothReview = await json<{
    automationRequestId?: string;
    publicationReview: { accessDigest: string; missingOwners: { id: string }[] };
  }>(f.browser(`/v1/builds/${bothDraft}`));
  expect(bothReview.automationRequestId).toBe(both.requestId);
  await db.owner`update automation_requests set journey=false where id=${both.requestId}`;
  expect(
    (await json<{ automationRequestId?: string }>(f.browser(`/v1/builds/${bothDraft}`)))
      .automationRequestId,
  ).toBeUndefined();
  expect((await f.browser(`/v1/automations/requests/${both.requestId}/status`)).status).toBe(404);
  await db.owner`update automation_requests set journey=true where id=${both.requestId}`;
  expect(bothReview.publicationReview.missingOwners.map(({ id }) => id).sort()).toEqual(
    [f.admin.userId, f.named.userId].sort(),
  );
  const bothRequest = await json<Saved>(
    f.browser(`/v1/builds/${bothDraft}/keep`, {
      action: 'request_access',
      allowAccess: bothReview.publicationReview.accessDigest,
    }),
  );
  await db.owner`update extension_connections set state='disconnected' where workspace_id=${workspace} and owner_id=${f.named.userId}`;
  try {
    const blocked = await json<{ proposals: { review: VoicePublicationReview }[] }>(
      f.browser(`/v1/voice-agents/${bothRequest.savedId}`),
    );
    expect(blocked.proposals[0]?.review).toMatchObject({
      requestId: both.requestId,
      blocker: { code: 'account_owner_unavailable' },
      actions: { review: { ok: true }, publish: { ok: false } },
    });
  } finally {
    await db.owner`update extension_connections set state='active' where workspace_id=${workspace} and owner_id=${f.named.userId}`;
  }
  await json(
    f.browser(
      `/v1/voice-agents/${bothRequest.savedId}/access`,
      {
        action: 'allow',
        digest: bothReview.publicationReview.accessDigest,
        proposalId: bothRequest.revision,
      },
      f.named.cookie,
    ),
  );
  expect(
    await json<AutomationStatus>(f.browser(`/v1/automations/requests/${both.requestId}/status`)),
  ).toMatchObject({ applied: true });

  // One time-search action can list both accounts, each needing its own owner.
  const multi = await twoCalendars('Choose a practitioner', true);
  const multiDraft = multi.steps[0]?.draftId;
  const multiReview = await json<typeof bothReview>(f.browser(`/v1/builds/${multiDraft}`));
  expect(multiReview.publicationReview.missingOwners.map(({ id }) => id).sort()).toEqual(
    [f.admin.userId, f.named.userId].sort(),
  );
  const multiRequest = await json<Saved>(
    f.browser(`/v1/builds/${multiDraft}/keep`, {
      action: 'request_access',
      allowAccess: multiReview.publicationReview.accessDigest,
    }),
  );
  expect(
    (await db.owner`select active_version_id from voice_agents where id=${multiRequest.savedId}`)[0]
      ?.active_version_id,
  ).toBeNull();
  await json(
    f.browser(
      `/v1/voice-agents/${multiRequest.savedId}/access`,
      {
        action: 'allow',
        digest: multiReview.publicationReview.accessDigest,
        proposalId: multiRequest.revision,
      },
      f.named.cookie,
    ),
  );
  expect(
    await json<AutomationStatus>(f.browser(`/v1/automations/requests/${multi.requestId}/status`)),
  ).toMatchObject({ applied: true });
  await db.owner`insert into calendars(workspace_id,kind,owner_id,owner_email,name,installation_id,connection_id,source_account_id,sync_interval,state,synced_at,covered_from,covered_to)
    select workspace_id,'member',owner_id,owner_id || '@example.test','Calendar',installation_id,id,source_account_id,300,'active',now(),now()-interval '1 day',now()+interval '8 days'
    from extension_connections where workspace_id=${workspace} and installation_id=${installation}`;
  const voiceSecret = 'calendar-list-secret';
  const voice = new VoiceAgents(f.sql, {
    accounts: true,
    catalog: extensions.runtime,
    voice: {
      secret: voiceSecret,
      origin: 'https://voice.example.test',
      model: { provider: 'fake', model: 'fixture' },
    },
  });
  const calls = new CustomerConversations(voice);
  const actions = new CustomerActions(calls);
  await db.owner`update calendars set synced_at=now()-interval '2 hours' where workspace_id=${workspace}`;
  const staleCall = await calls.admitPublished(
    workspace,
    multiRequest.savedId,
    'voice',
    '+12025551011',
  );
  const staleClaim = await calls.claim(staleCall.id, staleCall.admission, voiceSecret);
  expect(
    await actions.run(staleCall.id, staleClaim.token, 'availability', 'stale', {}),
  ).toMatchObject({
    outcome: 'refused',
    output: { unavailable: ['Named Member', 'Author'] },
  });
  expect(
    await db.owner`select pause_reason from voice_agents where id=${multiRequest.savedId}`,
  ).toEqual([{ pause_reason: null }]);
  await db.owner`update calendars set synced_at=now() where workspace_id=${workspace}`;
  expect(
    await actions.run(staleCall.id, staleClaim.token, 'availability', 'fresh', {}),
  ).toMatchObject({
    outcome: 'done',
    output: {
      unavailable: [],
      slots: expect.arrayContaining([expect.objectContaining({ member: expect.any(String) })]),
    },
  });
  await db.owner`update extension_connections set state='disconnected' where workspace_id=${workspace} and owner_id=${f.named.userId}`;
  try {
    const call = await calls.admitPublished(
      workspace,
      multiRequest.savedId,
      'voice',
      '+12025551012',
    );
    const claim = await calls.claim(call.id, call.admission, voiceSecret);
    expect(await actions.run(call.id, claim.token, 'named_times', 'named', {})).toMatchObject({
      outcome: 'refused',
      output: { unavailable: ['Named Member'] },
    });
    const found = await actions.run(call.id, claim.token, 'availability', 'times', {});
    expect(found.output?.unavailable).toEqual(['Named Member']);
    expect(
      await actions.run(call.id, claim.token, 'availability', 'chosen', { member: 'm1' }),
    ).toMatchObject({ outcome: 'refused', reason: expect.stringContaining('Offer Author') });
    expect(found.output?.slots).toEqual(
      expect.arrayContaining([expect.objectContaining({ member: 'Author' })]),
    );
    expect(
      await db.owner`select pause_reason from voice_agents where id=${multiRequest.savedId}`,
    ).toEqual([{ pause_reason: null }]);
    await db.owner`update extension_connections set state='disconnected' where workspace_id=${workspace} and owner_id=${f.admin.userId}`;
    await expect(
      calls.admitPublished(workspace, multiRequest.savedId, 'voice', '+12025551013'),
    ).rejects.toMatchObject({ code: 'voice_agent_paused' });
    expect(
      await db.owner`select pause_reason from voice_agents where id=${multiRequest.savedId}`,
    ).toEqual([{ pause_reason: 'account_owner_unavailable' }]);
  } finally {
    await db.owner`update extension_connections set state='active' where workspace_id=${workspace} and installation_id=${installation}`;
  }

  // The original accountOwner shape continues working and reads a newly configured blocking mapping.
  await json(
    f.browser('/v1/schema/changes', {
      operations: [
        {
          op: 'create_field',
          object: 'task',
          field: { name: 'startsAt', label: 'Start', type: 'date_time' },
        },
        {
          op: 'create_field',
          object: 'task',
          field: { name: 'endsAt', label: 'End', type: 'date_time' },
        },
        {
          op: 'create_field',
          object: 'task',
          field: { name: 'practitioner', label: 'Practitioner', type: 'member' },
        },
      ],
    }),
  );
  const task = (
    await voice.capabilities({
      workspaceId: workspace,
      actor: { type: 'user', id: f.admin.userId },
      scopes: ['admin'],
    })
  ).objects.find((o) => o.name === 'task');
  if (!task) throw new Error('Missing task type');
  const taskField = (name: string) => {
    const id = task.fields.find((field) => field.name === name)?.id;
    if (!id) throw new Error('Missing ' + name);
    return id;
  };
  const bindSlot = (part: 'start' | 'end' | 'member') => ({
    source: 'slot',
    argument: 'slot',
    part,
  });
  const bookValues = {
    [taskField('startsAt')]: bindSlot('start'),
    [taskField('endsAt')]: bindSlot('end'),
    [taskField('practitioner')]: bindSlot('member'),
  };
  const bookingDefinition = voiceAgentDefinition.parse({
    ...definition,
    name: 'Book and invite',
    actions: [
      {
        ...definition.actions[0],
        accountOwner: f.admin.userId,
        hours: [{ days: [0, 1, 2, 3, 4, 5, 6], start: 540, end: 1020 }],
      },
      {
        kind: 'create',
        name: 'book',
        description: 'Create appointment',
        channels: ['voice'],
        object: task.id,
        values: { ...bookValues, [taskField('title')]: { source: 'fixed', value: 'Appointment' } },
      },
      {
        kind: 'update',
        name: 'confirm',
        description: 'Confirm appointment',
        channels: ['voice'],
        object: task.id,
        values: bookValues,
      },
      {
        kind: 'tool',
        name: 'invite',
        description: 'Create meeting',
        channels: ['voice'],
        tool: 'google_calendar_create_event',
        accountOwner: f.admin.userId,
        inputs: {
          title: { source: 'fixed', value: 'Appointment' },
          start: bindSlot('start'),
          end: bindSlot('end'),
          timeZone: { source: 'fixed', value: 'UTC' },
          guests: { source: 'fixed', value: [] },
          notify: { source: 'fixed', value: 'none' },
        },
        example: {
          entry: null,
          eventId: 'example',
          googleLink: 'https://example.test/meeting',
          meetingLink: null,
        },
      },
    ],
  });
  const preparedBooking = await json<{ draftId: string }>(
    f.browser('/v1/builds', { feature: 'voice_agent', definition: bookingDefinition }),
  );
  expect(preparedBooking, JSON.stringify(preparedBooking)).toHaveProperty('draftId');
  const bookingDraft = preparedBooking.draftId;
  const bookingReview = await json<typeof bothReview>(f.browser(`/v1/builds/${bookingDraft}`));
  const booking = await json<Saved>(
    f.browser(`/v1/builds/${bookingDraft}/keep`, {
      action: 'publish',
      allowAccess: bookingReview.publicationReview.accessDigest,
    }),
  );
  await json(
    f.browser('/v1/schema/changes', {
      operations: [
        {
          op: 'update_object',
          object: 'task',
          calendar: { start: 'startsAt', end: 'endsAt', blocks: { field: 'practitioner' } },
        },
      ],
    }),
  );
  const date = new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 10);
  await json(
    f.browser('/v1/objects/task/records', {
      values: {
        title: 'Existing booking',
        startsAt: date + 'T09:00:00Z',
        endsAt: date + 'T09:30:00Z',
        practitioner: f.admin.userId,
      },
    }),
    201,
  );
  const liveCall = await calls.admitPublished(workspace, booking.savedId, 'voice', '+12025551014');
  const claim = await calls.claim(liveCall.id, liveCall.admission, voiceSecret);
  const bookingActions = new CustomerActions(calls, async () => {
    await db.owner`update extension_jobs set status='succeeded',output='{}' where workspace_id=${workspace} and status='queued'`;
  });
  const run = (name: string, key: string, input: Record<string, unknown>) =>
    bookingActions.run(liveCall.id, claim.token, name, key, input);
  const offer = await run('availability', 'find', { fromDate: date, toDate: date });
  const [slot] = (offer.output?.slots ?? []) as { slot: string; start: string; member: string }[];
  expect(slot).toMatchObject({ start: expect.stringContaining('09:30') });
  expect(slot).not.toHaveProperty('member');
  const made = await run('book', 'book', { slot: slot?.slot });
  expect(made.outcome).toBe('done');
  expect(
    (await run('confirm', 'confirm', { slot: slot?.slot, record: made.output?.record })).outcome,
  ).toBe('done');
  expect((await run('invite', 'invite', { slot: slot?.slot })).outcome).toBe('done');
  expect(await run('book', 'again', { slot: slot?.slot })).toMatchObject({
    outcome: 'refused',
    reason: expect.stringContaining('Offer another time'),
  });

  // Publishing can still be refused; the owner's decision is kept for when it can go ahead.
  const held = await twoCalendars('Held back');
  const heldDraft = held.steps[0]?.draftId;
  const heldReview = await json<typeof bothReview>(f.browser(`/v1/builds/${heldDraft}`));
  const allowAccess = heldReview.publicationReview.accessDigest;
  const heldRequest = await json<Saved>(
    f.browser(`/v1/builds/${heldDraft}/keep`, { action: 'request_access', allowAccess }),
  );
  const [bindings] = await db.owner<{ value: object }[]>`
    select workspace_bindings as value from workspaces where id=${workspace}`;
  if (!bindings) throw new Error('Missing workspace bindings');
  await db.owner`update workspaces set workspace_bindings=null where id=${workspace}`;
  await json(
    f.browser(
      `/v1/voice-agents/${heldRequest.savedId}/access`,
      { action: 'allow', digest: allowAccess, proposalId: heldRequest.revision },
      f.named.cookie,
    ),
  );
  const heldState = () =>
    db.owner`select a.active_version_id is not null as live,
        (p.account_decisions->${f.named.userId}::text->>'allowed')::boolean as allowed
      from voice_agents a join voice_agent_proposals p on p.agent_id=a.id where a.id=${heldRequest.savedId}`;
  expect(await heldState()).toEqual([{ live: false, allowed: true }]);
  await db.owner`update workspaces set workspace_bindings=${db.owner.json(bindings.value as never)} where id=${workspace}`;
  await json(
    f.browser(`/v1/voice-agents/${heldRequest.savedId}/publish`, {
      proposalId: heldRequest.revision,
    }),
  );
  expect(await heldState()).toEqual([{ live: true, allowed: true }]);
});

it('binds scheduled account access to the reviewed zone and keeps published ticks in that zone', async () => {
  const f = await fixture();
  const setZone = (timeZone: string) =>
    f.app.v1('/v1/workspace/time-zone', {
      method: 'PUT',
      cookie: f.admin.cookie,
      workspace: f.workspace.id,
      body: { timeZone },
    });
  const scheduledVersion = {
    ...version,
    grantCeiling: { ...version.grantCeiling, triggerMember: { userId: f.named.userId } },
  };
  const rule = { mode: 'start', source: { kind: 'schedule', cron: '0 9 * * 1-5' } } as const;
  const draft = await json<JobDraftReference>(
    f.browser(
      '/v1/job-drafts',
      {
        kind: 'shared',
        version: scheduledVersion,
        triggers: [rule],
      },
      f.named.cookie,
      randomUUID(),
    ),
    202,
  );
  await validate(f, draft);
  const opened = await review(f, draft, f.named.cookie);
  await json(setZone('America/New_York'));
  const path = `/v1/job-drafts/${draft.draftId}/publish`;
  const stale = await f.browser(
    path,
    { allowAccess: opened.version.consent?.bindingDigest },
    f.named.cookie,
  );
  expect(stale.status).toBe(409);
  const fresh = await review(f, draft, f.named.cookie);
  await json(
    f.browser(path, { allowAccess: fresh.version.consent?.bindingDigest }, f.named.cookie),
  );
  const before =
    await db.owner`select id,next_tick_at,due_at from job_triggers where plan_id=${draft.planId}`;
  expect(before).toHaveLength(1);
  await json(setZone('Asia/Jerusalem'));
  const edit = await json<JobDraftReference>(
    f.browser(
      '/v1/job-drafts',
      {
        kind: 'shared',
        target: { planId: draft.planId, expectedActiveVersionId: draft.versionId },
        version: { ...scheduledVersion, description: 'Updated summary' },
      },
      f.named.cookie,
      randomUUID(),
    ),
    202,
  );
  await validate(f, edit);
  expect((await review(f, edit, f.named.cookie)).reusableConsent).toBe(true);
  await json(f.browser(`/v1/job-drafts/${edit.draftId}/publish`, {}, f.named.cookie));
  expect(
    await db.owner`select consent_scope->>'zone' as zone from job_plan_versions
    where id=${edit.versionId}`,
  ).toEqual([{ zone: 'America/New_York' }]);
  expect(
    await db.owner`select id,next_tick_at,due_at from job_triggers where plan_id=${draft.planId}`,
  ).toEqual(before);
  const expectedVersionId = edit.versionId;
  const plan = `/v1/job-plans/${draft.planId}`;
  const activeSchedule = () => db.owner`select id,
    to_char(next_tick_at at time zone 'America/New_York','HH24:MI') as hour
    from job_triggers where plan_id=${draft.planId} and status='enabled'`;
  await json(f.browser(`${plan}/pause`, { expectedVersionId }));
  await db.owner`update job_triggers set next_tick_at='2000-01-01',due_at='2000-01-01'
    where id=${before[0]?.id}`;
  await json(f.browser(`${plan}/resume`, { expectedVersionId }));
  expect(await activeSchedule()).toEqual([{ id: before[0]?.id, hour: '09:00' }]);
  const rules = `/v1/job-plans/${draft.planId}/triggers`;
  const disabled = await f.app.v1(`${rules}/${before[0]?.id}`, {
    method: 'DELETE',
    cookie: f.admin.cookie,
    workspace: f.workspace.id,
  });
  expect(disabled.status).toBe(204);
  const recreated = await json<{ id: string }>(
    f.browser(rules, { expectedVersionId, ...rule }),
    201,
  );
  expect(await activeSchedule()).toEqual([{ id: recreated.id, hour: '09:00' }]);
});

it('applies only no-new-power edits against the current live version and restores the exact preceding version', async () => {
  const f = await fixture();
  const agent = await oauth(f);
  try {
    const initial = await callTool<AutomationStatus>(agent.client, 'prepare_automation', {
      request: {
        intent: 'create',
        idempotencyKey: randomUUID(),
        candidate: {
          kind: 'shared',
          version: { ...version, limits: { ...version.limits, maxRuns: 5 } },
        },
        note: 'Initial reminder',
      },
    });
    expect(initial.isError, JSON.stringify(initial.body)).toBe(false);
    const ref = initial.body.steps[0];
    if (!ref?.draftId || !ref.revisionId || !ref.ref) throw new Error('Missing draft');
    const planId = ref.ref.id;
    const target = { kind: 'plan', id: planId } as const;
    const validateStep = async (result: AutomationStatus) => {
      const step = result.steps[0];
      if (!step?.draftId || !step.revisionId) throw new Error('Missing draft');
      await validate(f, {
        draftId: step.draftId,
        versionId: step.revisionId,
        planId,
        reviewPath: '',
        validation: { status: 'pending' },
      });
      return step;
    };
    await validateStep(initial.body);
    const pending = await callTool<AutomationStatus>(agent.client, 'get_automation_status', {
      requestId: initial.body.requestId,
    });
    expect(pending.body).toMatchObject({
      applied: true,
      undo: { requestId: initial.body.requestId },
    });
    const edit = async (runs: number, note: string) => {
      const detail = await json<AutomationDetail>(f.browser(`/v1/automations/plan/${planId}`));
      const next = await callTool<AutomationStatus>(agent.client, 'prepare_automation', {
        request: {
          intent: 'edit',
          target,
          component: { kind: 'plan' },
          expectedRevision: detail.revision,
          idempotencyKey: randomUUID(),
          note,
          candidate: {
            kind: 'shared',
            version: { ...version, goal: note, limits: { ...version.limits, maxRuns: runs } },
          },
        },
      });
      expect(next.isError, JSON.stringify(next.body)).toBe(false);
      const step = await validateStep(next.body);
      // The checker published before any client read status.
      if (runs < 4 || note === 'Send it 48 hours before instead')
        expect(await db.owner`select active_version_id from job_plans where id=${planId}`).toEqual([
          { active_version_id: step.revisionId },
        ]);
      const [outcome, retry] = await Promise.all(
        [0, 1].map(() =>
          callTool<AutomationStatus>(agent.client, 'get_automation_status', {
            requestId: next.body.requestId,
          }),
        ),
      );
      expect(retry?.body).toEqual(outcome?.body);
      if (!outcome) throw new Error('Missing automation result');
      expect(outcome.isError, JSON.stringify(outcome.body)).toBe(false);
      return { step, outcome: outcome.body };
    };
    const lowered = await edit(4, 'Send it 48 hours before instead');
    expect(lowered.outcome).toMatchObject({
      applied: true,
      undo: { requestId: lowered.outcome.requestId },
    });
    const loweredAgain = await edit(3, 'Reduce the number of runs');
    expect(loweredAgain.outcome.applied).toBe(true);
    const broadened = await edit(4, 'Increase the number of runs');
    expect(broadened.outcome.needsDecision).toBeDefined();
    expect(
      (await review(f, { draftId: broadened.step.draftId } as JobDraftReference)).newPower,
    ).toMatchObject([{ code: 'limit', key: 'maxRuns', before: 3, after: 4 }]);
    expect(await db.owner`select active_version_id from job_plans where id=${planId}`).toEqual([
      { active_version_id: loweredAgain.step.revisionId },
    ]);
    const undo = await callTool(agent.client, 'undo_automation_change', {
      requestId: loweredAgain.outcome.requestId,
    });
    expect(undo.isError, JSON.stringify(undo.body)).toBe(false);
    expect(await db.owner`select active_version_id from job_plans where id=${planId}`).toEqual([
      { active_version_id: lowered.step.revisionId },
    ]);
    expect(
      await db.owner`select note from job_plan_versions where id=${lowered.step.revisionId ?? null}`,
    ).toEqual([{ note: 'Send it 48 hours before instead' }]);

    // A change a person applies by clicking has the same undo.
    const clicked = await edit(5, 'Raise the runs, with approval');
    expect(clicked.outcome.undo).toBeUndefined();
    await json(f.browser(`/v1/job-drafts/${clicked.step.draftId}/publish`, {}));
    const request = `/v1/automations/requests/${clicked.outcome.requestId}`;
    expect(await json<AutomationStatus>(f.browser(`${request}/status`))).toMatchObject({
      applied: true,
      undo: { requestId: clicked.outcome.requestId },
    });
    await json(f.browser(`${request}/undo`, {}));
    expect(await db.owner`select active_version_id from job_plans where id=${planId}`).toEqual([
      { active_version_id: lowered.step.revisionId },
    ]);
  } finally {
    await agent.client.close();
  }
});

it('starts eighteen approved record actions, pauses and resumes through MCP, and refuses a downgraded Viewer', async () => {
  const f = await fixture();
  const agent = await oauth(f, f.named.cookie);
  try {
    const [object] = await db.owner<
      { id: string }[]
    >`select id from object_types where workspace_id=${f.workspace.id} and name_singular='task'`;
    if (!object) throw new Error('Missing Task');
    const draft = await prepare(
      f,
      shared({
        version: { ...version, recordAction: { objectTypeId: object.id, label: 'Check task' } },
      }),
    );
    await validate(f, draft);
    await json(f.browser(`/v1/job-drafts/${draft.draftId}/publish`, {}));
    const target = { kind: 'plan', id: draft.planId } as const;
    const change = async (action: 'pause' | 'resume') => {
      const detail = await json<AutomationDetail>(
        f.browser(`/v1/automations/plan/${draft.planId}`, undefined, f.named.cookie),
      );
      return callTool<AutomationStatus>(agent.client, 'request_automation_change', {
        target,
        component: { kind: 'plan' },
        action,
        expectedRevision: detail.revision,
        idempotencyKey: randomUUID(),
      });
    };
    expect((await change('pause')).body).toMatchObject({ applied: true });
    expect((await change('resume')).body).toMatchObject({ applied: true });
    const recordIds = await Promise.all(
      Array.from(
        { length: 18 },
        async (_, i) =>
          (
            await json<{ record: { id: string } }>(
              f.browser('/v1/objects/task/records', { values: { title: `Reminder ${i}` } }),
              201,
            )
          ).record.id,
      ),
    );
    const detail = await json<AutomationDetail>(
      f.browser(`/v1/automations/plan/${draft.planId}`, undefined, f.named.cookie),
    );
    const start = {
      intent: 'start',
      target,
      expectedRevision: detail.revision,
      idempotencyKey: randomUUID(),
      candidate: { expectedVersionId: draft.versionId, recordIds, input: {} },
    };
    const result = await callTool<AutomationStatus>(agent.client, 'prepare_automation', {
      request: start,
    });
    expect(result.isError, JSON.stringify(result.body)).toBe(false);
    expect(result.body).toMatchObject({
      applied: true,
      undo: { requestId: result.body.requestId },
    });
    expect(await db.owner`select id from jobs where plan_id=${draft.planId}`).toHaveLength(18);
    expect((await change('pause')).body).toMatchObject({ applied: true });
    const archive = await changePlan(f, draft.planId, 'archive');
    expect(archive.needsDecision).toBeDefined();
    expect(archive.change?.impact.finishResumesLive).toBe(true);
    expect(await db.owner`select status from job_plans where id=${draft.planId}`).toEqual([
      { status: 'paused' },
    ]);
    await setWorkspaceMember(db.owner, {
      workspace: f.workspace.id,
      email: f.named.profile.email,
      role: 'viewer',
    });
    await expect(
      callTool<AutomationStatus>(agent.client, 'prepare_automation', {
        request: { ...start, idempotencyKey: randomUUID() },
      }),
    ).rejects.toThrow('Tool prepare_automation not found');
    expect(await db.owner`select id from jobs where plan_id=${draft.planId}`).toHaveLength(18);
  } finally {
    await agent.client.close();
  }
});

it('uses the latest MCP discovery and asks a connected member before publishing its exact candidate', async () => {
  const f = await fixture();
  const { access_token: token } = await connect(f.app.accounts, {
    cookie: f.admin.cookie,
    workspaceId: f.workspace.id,
    scope: 'read write',
    clientDecisions: true,
  });
  expect(
    await db.owner`select user_id from automation_client_approvals where workspace_id=${f.workspace.id}`,
  ).toEqual([{ user_id: f.admin.userId }]);
  const client = new Client(
    { name: 'headless-form-fixture', version: '1.0.0' },
    {
      versionNegotiation: { mode: { pin: '2026-07-28' } },
      capabilities: { elicitation: { form: {} } },
    },
  );
  const prepare = async () => {
    const result = await callTool<AutomationStatus>(client, 'prepare_automation', {
      request: {
        intent: 'create',
        idempotencyKey: randomUUID(),
        candidate: { kind: 'shared', version: reviewedVersion },
      },
    });
    expect(result.isError, JSON.stringify(result.body)).toBe(false);
    const draft = stepDraft(result.body);
    await validate(f, draft);
    return { ...result.body, draft };
  };
  let questions = 0;
  let pending: Awaited<ReturnType<typeof prepare>>;
  client.setRequestHandler('elicitation/create', async (request) => {
    questions++;
    expect(request.params.message).toContain('Turn on Job authoring candidate?');
    expect(request.params.message).toContain('Limits per job');
    expect(
      await db.owner`select active_version_id from job_plans where id=${pending.draft.planId}`,
    ).toEqual([{ active_version_id: null }]);
    return { action: 'accept', content: {} };
  });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
      fetch: (url, init) => Promise.resolve(f.app.api.request(url.toString(), init)),
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  try {
    expect(client.getDiscoverResult()?.supportedVersions).toContain('2026-07-28');
    pending = await prepare();
    const applied = await callTool<AutomationStatus>(client, 'get_automation_status', {
      requestId: pending.requestId,
    });
    expect(applied.isError, JSON.stringify(applied.body)).toBe(false);
    expect(applied.body.applied).toBe(true);
    expect(questions).toBe(1);
    expect(
      await db.owner`select active_version_id from job_plans where id=${pending.draft.planId}`,
    ).toEqual([{ active_version_id: pending.draft.versionId }]);
    expect(
      await db.owner`select approved_by->>'type' as actor from job_plan_versions where id=${pending.draft.versionId}`,
    ).toEqual([{ actor: 'agent' }]);
  } finally {
    await client.close();
  }
});

it('keeps a cancelled Voice form available in the browser and publishes a combined phone setup through the exact client form', async () => {
  const f = await fixture();
  const { access_token: token } = await connect(f.app.accounts, {
    cookie: f.named.cookie,
    workspaceId: f.workspace.id,
    scope: 'read write',
    clientDecisions: true,
  });
  const client = new Client(
    { name: 'phone-form-fixture', version: '1.0.0' },
    {
      versionNegotiation: { mode: { pin: '2026-07-28' } },
      capabilities: { elicitation: { form: {} } },
    },
  );
  const [event] = await db.owner<
    { id: string }[]
  >`select universal_id as id from object_types where workspace_id=${f.workspace.id} and name_singular='conversation'`;
  if (!event) throw new Error('Missing event');
  const definition = {
    name: 'Reception',
    language: 'English',
    instructions: 'Answer calls for the clinic.',
    event: event.id,
    voice: {
      greeting: 'Hello, how can I help?',
      outboundGreeting: 'Hello from the clinic.',
      style: '',
    },
  };
  let answer: 'cancel' | 'accept' = 'cancel';
  const questions: string[] = [];
  client.setRequestHandler('elicitation/create', async ({ params }) => {
    questions.push(params.message);
    return { action: answer, ...(answer === 'accept' && { content: {} }) };
  });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
      fetch: (url, init) => Promise.resolve(f.app.api.request(url.toString(), init)),
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  try {
    const first = await callTool<AutomationStatus>(client, 'prepare_automation', {
      request: {
        intent: 'create',
        idempotencyKey: randomUUID(),
        candidate: { kind: 'voice_agent', definition },
      },
    });
    expect(first.isError, JSON.stringify(first.body)).toBe(false);
    expect(first.body.needsDecision).toBeTruthy();
    const voiceStep = first.body.steps[0];
    if (!voiceStep?.ref || !voiceStep.proposalId) throw new Error('Missing proposed Voice');
    const browserReview = await json<{
      proposals: { id: string; review: VoicePublicationReview }[];
    }>(f.browser(`/v1/voice-agents/${voiceStep.ref.id}`, undefined, f.named.cookie));
    expect(
      browserReview.proposals.find(({ id }) => id === voiceStep.proposalId)?.review.actions.publish
        .ok,
    ).toBe(true);
    const revised = await callTool<AutomationStatus>(client, 'prepare_automation', {
      request: {
        intent: 'continue',
        requestId: first.body.requestId,
        expectedRevision: first.body.revision,
        step: 'voice_agent',
        candidate: {
          kind: 'voice_agent',
          definition: {
            ...definition,
            voice: { ...definition.voice, greeting: 'Welcome to reception.' },
          },
        },
        idempotencyKey: randomUUID(),
      },
    });
    expect(revised.isError, JSON.stringify(revised.body)).toBe(false);
    expect(revised.body.needsDecision).toBeTruthy();
    expect(questions[1]).toContain('Welcome to reception.');
    expect(questions[1]).toContain('Records calls: Yes');
    expect(
      await db.owner`select withdrawn_at is not null as withdrawn from voice_agent_proposals where id=${voiceStep.proposalId}`,
    ).toEqual([{ withdrawn: true }]);
    answer = 'accept';
    const turnedOn = await callTool<AutomationStatus>(client, 'get_automation_status', {
      requestId: first.body.requestId,
    });
    expect(turnedOn.body.applied, JSON.stringify(turnedOn.body)).toBe(true);
    expect(questions).toHaveLength(3);
    const together = await callTool<AutomationStatus>(client, 'prepare_automation', {
      request: {
        intent: 'create',
        idempotencyKey: randomUUID(),
        candidate: {
          kind: 'voice_agent',
          definition: { ...definition, name: 'Joint reception' },
          followUp: {
            kind: 'shared',
            version: {
              ...version,
              grantCeiling: { ...version.grantCeiling, triggerMember: { userId: f.named.userId } },
            },
          },
        },
      },
    });
    expect(together.isError, JSON.stringify(together.body)).toBe(false);
    expect(questions).toHaveLength(3);
    const draft = stepDraft(together.body);
    await validate(f, draft);
    const voice = together.body.steps.find(({ kind }) => kind === 'voice_agent');
    if (!voice?.ref || !voice.proposalId) throw new Error('Missing joint Voice');
    await assignCustomerNumber(db.owner, {
      number: '+12025550876',
      providerId: `PN${randomUUID().replaceAll('-', '')}`,
      workspace: f.workspace.id,
      agent: voice.ref.id,
      confirmWorkspace: f.workspace.id,
    });
    const applied = await callTool<AutomationStatus>(client, 'get_automation_status', {
      requestId: together.body.requestId,
    });
    expect(applied.isError, JSON.stringify(applied.body)).toBe(false);
    expect(applied.body.applied, JSON.stringify(applied.body)).toBe(true);
    expect(questions).toHaveLength(4);
    expect(questions[3]).toContain('Joint reception');
    expect(questions[3]).toContain(version.name);
    expect(
      await db.owner`select active_version_id from voice_agents where id=${voice.ref.id}`,
    ).toEqual([{ active_version_id: voice.proposalId }]);
    expect(
      await db.owner`select active_version_id from job_plans where id=${draft.planId}`,
    ).toEqual([{ active_version_id: draft.versionId }]);
    expect(await db.owner`select status from job_triggers where plan_id=${draft.planId}`).toEqual([
      { status: 'enabled' },
    ]);
    const [line] = await db.owner<
      { number_id: string }[]
    >`select number_id from voice_agent_lines where agent_id=${voice.ref.id}`;
    if (!line) throw new Error('Missing assigned number');
    const single = await callTool<AutomationStatus>(client, 'prepare_automation', {
      request: {
        intent: 'create',
        idempotencyKey: randomUUID(),
        candidate: {
          kind: 'one_off',
          input: {},
          focusRecordId: f.record,
          version: {
            ...version,
            limits: { ...version.limits, maxSends: 1 },
            grantCeiling: {
              ...version.grantCeiling,
              calls: {
                agentId: voice.ref.id,
                numberId: line.number_id,
                voiceVersionId: voice.proposalId,
              },
            },
          },
        },
      },
    });
    expect(single.isError, JSON.stringify(single.body)).toBe(false);
    const singleDraft = stepDraft(single.body);
    await validate(f, singleDraft);
    const started = await callTool<AutomationStatus>(client, 'get_automation_status', {
      requestId: single.body.requestId,
    });
    expect(started.isError, JSON.stringify(started.body)).toBe(false);
    expect(started.body.applied).toBe(true);
    expect(questions).toHaveLength(5);
    expect(await db.owner`select state from jobs where plan_id=${singleDraft.planId}`).toHaveLength(
      1,
    );
  } finally {
    await client.close();
  }
});

it('binds an MCP form answer to the exact request and connection and applies concurrent replays once', async () => {
  const f = await fixture();
  const { access_token: token } = await connect(f.app.accounts, {
    cookie: f.admin.cookie,
    workspaceId: f.workspace.id,
    scope: 'read write',
    clientDecisions: true,
  });
  const other = await oauth(f, f.admin.cookie, true);
  const post = async (
    name: string,
    args: Record<string, unknown>,
    extra: Record<string, unknown> = {},
    bearer = token,
    form: boolean | 'url' = true,
  ) => {
    const response = await f.app.api.request(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': name,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name,
          arguments: args,
          ...extra,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'fixture', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities':
              form === 'url'
                ? { elicitation: { url: {} } }
                : form
                  ? { elicitation: { form: {} } }
                  : {},
          },
        },
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const text = await response.text();
    return JSON.parse(
      text
        .split('\n')
        .find((line) => line.startsWith('data: '))
        ?.slice(6) ?? text,
    ).result;
  };
  try {
    const prepared = await post('prepare_automation', {
      request: {
        intent: 'create',
        idempotencyKey: randomUUID(),
        candidate: { kind: 'shared', version: reviewedVersion },
      },
    });
    const status = prepared.structuredContent as AutomationStatus;
    const draft = stepDraft(status);
    await validate(f, draft);
    const args = { requestId: status.requestId };
    const fallback = await post('get_automation_status', args, {}, token, false);
    expect(fallback.structuredContent.needsDecision).toBeTruthy();
    const untrusted = await post('get_automation_status', args, {}, other.token);
    expect(untrusted.structuredContent.needsDecision).toBeTruthy();
    const url = await post('get_automation_status', args, {}, other.token, 'url');
    expect(url.inputRequests.review.params).toMatchObject({
      mode: 'url',
      url: expect.stringContaining(status.requestId),
    });
    const acknowledged = await post(
      'get_automation_status',
      args,
      { inputResponses: { review: { action: 'accept' } } },
      other.token,
      'url',
    );
    expect(acknowledged.structuredContent.needsDecision).toBeTruthy();
    expect(
      await db.owner`select active_version_id from job_plans where id=${draft.planId}`,
    ).toEqual([{ active_version_id: null }]);
    const question = await post('get_automation_status', args);
    expect(question.resultType).toBe('input_required');
    expect(question.inputRequests.decision.method).toBe('elicitation/create');
    const extra = {
      requestState: question.requestState,
      inputResponses: { decision: { action: 'accept', content: {} } },
    };
    expect((await post('get_automation_status', args, extra, other.token)).isError).toBe(true);
    expect((await post('get_automation_status', { requestId: randomUUID() }, extra)).isError).toBe(
      true,
    );
    const [a, b] = await Promise.all([
      post('get_automation_status', args, extra),
      post('get_automation_status', args, extra),
    ]);
    expect(a.structuredContent, JSON.stringify(a)).toMatchObject({ applied: true });
    expect(b.structuredContent).toEqual(a.structuredContent);
    expect(
      await db.owner`select count(*)::int as count from automation_request_steps where operation='client_question' and result->>'answer'='accept' and request_id=${status.requestId}`,
    ).toEqual([{ count: 1 }]);
    expect(
      await db.owner`select active_version_id from job_plans where id=${draft.planId}`,
    ).toEqual([{ active_version_id: draft.versionId }]);
    expect(
      (
        await post('get_automation_status', args, {
          ...extra,
          inputResponses: { decision: { action: 'decline' } },
        })
      ).isError,
    ).toBe(true);
    // Finish the advisory dry run before requesting permanent deletion.
    await processJobPreview(f.sql, f.workspace.id, async () => ({
      evidence: { status: 'complete', operations: [], ending: 'finish' },
    }));
    // An irreversible change invokes the browser decision; acknowledging the URL cannot confirm it.
    const archived = await changePlan(f, draft.planId, 'archive');
    expect(archived.applied).toBe(true);
    const detail = await json<AutomationDetail>(f.browser(`/v1/automations/plan/${draft.planId}`));
    const deletion = {
      action: 'delete',
      target: detail.ref,
      component: { kind: 'plan' },
      expectedRevision: detail.revision,
      idempotencyKey: randomUUID(),
    };
    const deletePrompt = await post('request_automation_change', deletion, {}, token, 'url');
    expect(deletePrompt.inputRequests?.review?.params.mode, JSON.stringify(deletePrompt)).toBe(
      'url',
    );
    const deleteResult = await post(
      'request_automation_change',
      deletion,
      { inputResponses: { review: { action: 'accept' } } },
      token,
      'url',
    );
    expect(deleteResult.structuredContent.needsDecision).toBeTruthy();
    expect(await db.owner`select id from job_plans where id=${draft.planId}`).toHaveLength(1);

    // A reversible rule change with a captured start presents its impact in the client.
    const scheduled = await prepare(
      f,
      shared({
        version: {
          ...version,
          grantCeiling: { ...version.grantCeiling, triggerMember: { userId: f.admin.userId } },
        },
        triggers: [{ mode: 'start', source: { kind: 'schedule', cron: '0 9 * * 1' } }],
      }),
    );
    await validate(f, scheduled);
    const scheduledReview = await review(f, scheduled);
    await json(
      f.browser(`/v1/job-drafts/${scheduled.draftId}/publish`, {
        allowAccess: scheduledReview.version.consent?.bindingDigest,
      }),
    );
    await db.owner`insert into job_trigger_occurrences(workspace_id,plan_id,version_id,trigger_id,focus_record_id,key_mode,cause,cause_depth)
      select workspace_id,plan_id,${scheduled.versionId},id,${f.record},'occurrence','[]',0 from job_triggers
      where plan_id=${scheduled.planId} and status='enabled'`;
    const scheduledDetail = await json<AutomationDetail>(
      f.browser(`/v1/automations/plan/${scheduled.planId}`),
    );
    const disable = scheduledDetail.controls?.find(({ action }) => action === 'disable');
    if (!disable) throw new Error('Missing rule control');
    const disableArgs = { ...disable, target: scheduledDetail.ref, idempotencyKey: randomUUID() };
    const disableQuestion = await post('request_automation_change', disableArgs);
    expect(
      disableQuestion.inputRequests?.decision?.params.message,
      JSON.stringify(disableQuestion),
    ).toContain('Waiting starts: 1');
    const disableAnswer = {
      requestState: disableQuestion.requestState,
      inputResponses: { decision: { action: 'accept', content: {} } },
    };
    const [disabled, replayed] = await Promise.all([
      post('request_automation_change', disableArgs, disableAnswer),
      post('request_automation_change', disableArgs, disableAnswer),
    ]);
    expect(disabled.structuredContent, JSON.stringify(disabled)).toMatchObject({ applied: true });
    expect(replayed.structuredContent).toEqual(disabled.structuredContent);
    expect(
      await db.owner`select status from job_triggers where plan_id=${scheduled.planId}`,
    ).toMatchObject([{ status: 'disabled' }]);
    expect(
      await db.owner`select count(*)::int as count from automation_request_steps where request_id=${disabled.structuredContent.requestId} and operation='change_decision'`,
    ).toEqual([{ count: 1 }]);

    // A newly offered form cannot outlive an explicit opt-out, expiry or revision.
    const second = await post('prepare_automation', {
      request: {
        intent: 'create',
        idempotencyKey: randomUUID(),
        candidate: { kind: 'shared', version: reviewedVersion },
      },
    });
    const secondStatus = second.structuredContent as AutomationStatus;
    await validate(f, stepDraft(secondStatus));
    const secondArgs = { requestId: secondStatus.requestId };
    const outdated = await post('get_automation_status', secondArgs);
    const revised = await post('prepare_automation', {
      request: {
        intent: 'continue',
        step: 'job',
        requestId: secondStatus.requestId,
        expectedRevision: secondStatus.revision,
        candidate: { kind: 'shared', version: { ...reviewedVersion, goal: 'Revised goal' } },
        idempotencyKey: randomUUID(),
      },
    });
    expect(revised.isError, JSON.stringify(revised)).not.toBe(true);
    await validate(f, stepDraft(revised.structuredContent));
    expect(
      (
        await post('get_automation_status', secondArgs, {
          requestState: outdated.requestState,
          inputResponses: { decision: { action: 'accept', content: {} } },
        })
      ).isError,
    ).toBe(true);
    const stale = await post('get_automation_status', secondArgs);
    await db.owner`update automation_request_steps set created_at=clock_timestamp()-interval '6 minutes' where key=${stale.requestState}`;
    const accept = { inputResponses: { decision: { action: 'accept', content: {} } } };
    expect(
      (
        await post('get_automation_status', secondArgs, {
          ...accept,
          requestState: stale.requestState,
        })
      ).isError,
    ).toBe(true);
    const revoked = await post('get_automation_status', secondArgs);
    await db.owner`delete from automation_client_approvals where workspace_id=${f.workspace.id} and user_id=${f.admin.userId}`;
    expect(
      (
        await post('get_automation_status', secondArgs, {
          ...accept,
          requestState: revoked.requestState,
        })
      ).isError,
    ).toBe(true);
    expect(
      await db.owner`select active_version_id from job_plans where id=${stepDraft(secondStatus).planId}`,
    ).toEqual([{ active_version_id: null }]);
  } finally {
    await other.client.close();
  }
});

it('publishes a requested automation as soon as the other account owner allows it', async () => {
  const f = await fixture();
  const agent = await oauth(f);
  try {
    const result = await callTool<AutomationStatus>(agent.client, 'prepare_automation', {
      request: {
        intent: 'create',
        idempotencyKey: randomUUID(),
        candidate: {
          kind: 'shared',
          version: {
            ...version,
            grantCeiling: { ...version.grantCeiling, triggerMember: { userId: f.named.userId } },
          },
        },
        note: 'Use the named member',
      },
    });
    expect(result.isError, JSON.stringify(result.body)).toBe(false);
    const [step] = result.body.steps;
    if (!step?.ref || !step.revisionId || !step.draftId) throw new Error('Missing plan draft');
    const draft = {
      draftId: step.draftId,
      planId: step.ref.id,
      versionId: step.revisionId,
      reviewPath: '',
      validation: { status: 'pending' as const },
    };
    await validate(f, draft);
    await Promise.all(
      [0, 1].map(() =>
        json(f.browser(`/v1/job-drafts/${draft.draftId}/access`, { action: 'request' })),
      ),
    );
    const ownerHome = await json<{ items: { title: string; path: string }[] }>(
      f.browser('/v1/automations/access-requests', undefined, f.named.cookie),
    );
    expect(ownerHome.items).toEqual([
      expect.objectContaining({
        title: version.name,
        path: expect.stringContaining(result.body.requestId),
      }),
    ]);
    expect(await json(f.browser('/v1/automations/access-requests'))).toEqual({ items: [] });
    const sent: { recipient: string; link: string }[] = [];
    const deliver = () =>
      deliverMail(
        db.connect({ role: 'retainer_control' }),
        async (mail) => {
          sent.push(mail);
        },
        Date.now() + 5000,
        ORIGIN,
      );
    await Promise.all([deliver(), deliver()]);
    // The mail worker is global; other scenarios in this file have their own workspaces.
    expect(
      sent.filter(({ recipient }) =>
        [f.admin.profile.email, f.named.profile.email].includes(recipient),
      ),
    ).toEqual([
      expect.objectContaining({
        recipient: f.named.profile.email,
        link: `${ORIGIN}${ownerHome.items[0]?.path}`,
      }),
    ]);
    expect(
      await db.owner`select owner_id,queued_at is not null as queued from automation_access_notices
      where workspace_id=${f.workspace.id} and candidate_id=${draft.draftId}`,
    ).toEqual([{ owner_id: f.named.userId, queued: true }]);
    expect(
      await db.owner`select count(*)::int as count from cli_mail where recipient=${f.named.profile.email}
      and link=${ORIGIN + ownerHome.items[0]?.path}`,
    ).toEqual([{ count: 1 }]);
    const waiting = await callTool<AutomationStatus>(agent.client, 'get_automation_status', {
      requestId: result.body.requestId,
    });
    expect(waiting.body.waitingFor).toMatchObject({ userId: f.named.userId, name: 'Named Member' });
    expect(
      await db.owner`select active_version_id from job_plans where id=${draft.planId}`,
    ).toEqual([{ active_version_id: null }]);
    const consent = await review(f, draft, f.named.cookie);
    const allow = () =>
      f.browser(
        `/v1/job-plans/${draft.planId}/versions/${draft.versionId}/consent`,
        { bindingDigest: consent.version.consent?.bindingDigest },
        f.named.cookie,
      );
    const held = await holdLock(
      db,
      (tx) => lockWhatsAppAuthorization(tx, f.workspace.id, f.admin.userId, false),
      (tx) =>
        tx`update workspace_members set role='viewer' where workspace_id=${f.workspace.id} and user_id=${f.admin.userId}`,
    );
    const approval = allow();
    try {
      await lockWaiters(db, 1);
      await db.owner.begin(async (tx) => {
        const [configuration] = await tx<
          { available: boolean }[]
        >`select pg_try_advisory_xact_lock(21435,hashtext(${f.workspace.id})) as available`;
        expect(configuration?.available).toBe(true);
      });
    } finally {
      await held.release();
    }
    // The owner's decision stands, but nothing goes live for a publisher who lost access.
    expect((await approval).status).toBe(200);
    expect(
      await db.owner`select consented_by from job_plan_versions where id=${draft.versionId}`,
    ).toEqual([{ consented_by: f.named.userId }]);
    expect(
      await db.owner`select active_version_id from job_plans where id=${draft.planId}`,
    ).toEqual([{ active_version_id: null }]);
    await setWorkspaceMember(db.owner, {
      workspace: f.workspace.id,
      email: f.admin.profile.email,
      role: 'admin',
    });
    await json(allow());
    expect(
      await db.owner`select active_version_id from job_plans where id=${draft.planId}`,
    ).toEqual([{ active_version_id: draft.versionId }]);
  } finally {
    await agent.client.close();
  }
});

it('publishes a new automation in a CLI unattended window and records its notice', async () => {
  const f = await fixture(undefined, true);
  const cli = await cliAccess(f);
  const approval = await cli.elevate(true);
  const web = await json<AutomationStatus>(
    f.browser('/v1/automations/prepare', {
      intent: 'create',
      candidate: { kind: 'shared', version: reviewedVersion },
      idempotencyKey: randomUUID(),
    }),
    202,
  );
  const webStep = web.steps[0];
  if (!webStep?.draftId || !webStep.ref || !webStep.revisionId)
    throw new Error('Missing web draft');
  await validate(f, {
    draftId: webStep.draftId,
    planId: webStep.ref.id,
    versionId: webStep.revisionId,
    reviewPath: '',
    validation: { status: 'pending' },
  });
  expect((await cli.client.getAutomationStatus(web.requestId)).needsDecision).toBeDefined();
  expect(
    await db.owner`select active_version_id from job_plans where id=${webStep.ref.id}`,
  ).toEqual([{ active_version_id: null }]);
  await db.owner`update automation_requests set journey=false where id=${web.requestId}`;
  await expect(cli.client.getAutomationStatus(web.requestId)).rejects.toMatchObject({
    status: 404,
  });
  const result = await cli.client.prepareAutomation({
    intent: 'create',
    idempotencyKey: randomUUID(),
    candidate: { kind: 'shared', version: reviewedVersion },
    note: 'Turn on the handoff job',
  });
  const step = result.steps[0];
  if (!step?.draftId || !step.ref || !step.revisionId) throw new Error('Missing plan draft');
  await validate(f, {
    draftId: step.draftId,
    planId: step.ref.id,
    versionId: step.revisionId,
    reviewPath: '',
    validation: { status: 'pending' },
  });
  expect(await cli.client.getAutomationStatus(result.requestId)).toMatchObject({ applied: true });
  expect(
    await db.owner`select kind from cli_notices where window_id=${approval} order by created_at`,
  ).toContainEqual({ kind: 'Automation applied' });
});

it('reenables a previously live start rule without a decision and asks before expanding its frequency', async () => {
  const f = await fixture();
  const agent = await oauth(f);
  try {
    const planVersion = {
      ...version,
      grantCeiling: { ...version.grantCeiling, triggerMember: { userId: f.admin.userId } },
    };
    const rule = { mode: 'start', source: { kind: 'schedule', cron: '0 9 * * 1' } } as const;
    const initial = await prepare(f, shared({ version: planVersion, triggers: [rule] }));
    await validate(f, initial);
    const reviewed = await review(f, initial);
    await json(
      f.browser(`/v1/job-drafts/${initial.draftId}/publish`, {
        allowAccess: reviewed.version.consent?.bindingDigest,
      }),
    );
    const target = { kind: 'plan', id: initial.planId } as const;
    const read = () => json<AutomationDetail>(f.browser(`/v1/automations/plan/${initial.planId}`));
    const detail = await read();
    const off = detail.controls?.find((control) => control.action === 'disable');
    if (!off) throw new Error('Missing rule control');
    expect(
      (
        await callTool<AutomationStatus>(agent.client, 'request_automation_change', {
          ...off,
          target,
          idempotencyKey: randomUUID(),
        })
      ).body.applied,
    ).toBe(true);
    const edit = async (
      cron: string | string[],
      goal = version.goal,
      beforeValidation?: () => Promise<void>,
    ) => {
      const current = await read();
      const result = await callTool<AutomationStatus>(agent.client, 'prepare_automation', {
        request: {
          intent: 'edit',
          target,
          component: { kind: 'plan' },
          expectedRevision: current.revision,
          idempotencyKey: randomUUID(),
          candidate: { kind: 'shared', version: { ...planVersion, goal } },
          routing: {
            kind: 'replace',
            triggers: (Array.isArray(cron) ? cron : [cron]).map((time) => ({
              ...rule,
              source: { ...rule.source, cron: time },
            })),
            pending: 'drain',
          },
        },
      });
      expect(result.isError, JSON.stringify(result.body)).toBe(false);
      const step = result.body.steps[0];
      if (!step?.draftId || !step.revisionId) throw new Error('Missing draft');
      await beforeValidation?.();
      await validate(f, {
        draftId: step.draftId,
        planId: initial.planId,
        versionId: step.revisionId,
        reviewPath: '',
        validation: { status: 'pending' },
      });
      return (
        await callTool<AutomationStatus>(agent.client, 'get_automation_status', {
          requestId: result.body.requestId,
        })
      ).body;
    };
    expect(await edit(rule.source.cron)).toMatchObject({ applied: true });
    const stale = await edit(rule.source.cron, 'Stale wording change', async () => {
      const refreshed = await read();
      const disable = refreshed.controls?.find((control) => control.action === 'disable');
      if (!disable) throw new Error('Missing rule control');
      const disabled = await callTool<AutomationStatus>(agent.client, 'request_automation_change', {
        ...disable,
        target,
        idempotencyKey: randomUUID(),
      });
      expect(disabled.body.applied).toBe(true);
    });
    expect(stale.steps[0]?.state).toBe('superseded');
    expect(stale.applied).toBeUndefined();
    expect(await edit(rule.source.cron)).toMatchObject({ applied: true });
    expect((await edit(['0 9 * * 1', '0 10 * * 1'])).needsDecision).toBeDefined();
    expect(await edit('0 9 * * *')).toMatchObject({
      needsDecision: { path: expect.stringContaining('/automations/decide/') },
    });
    expect((await read()).plan?.routing).toMatchObject([
      { status: 'enabled', source: rule.source },
    ]);
    const control = (action: AutomationChangeInput['action']) =>
      changePlan(f, initial.planId, action);
    expect((await control('pause')).applied).toBe(true);
    expect((await control('archive')).applied).toBe(true);
    expect((await control('restore_archive')).applied).toBe(true);
    expect((await read()).plan?.plan.status).toBe('paused');
    expect((await control('resume')).applied).toBe(true);
    const wording = await edit(rule.source.cron, 'A new instruction');
    expect(wording.applied).toBe(true);
    const live = (await read()).plan?.plan.activeVersionId;
    if (!live) throw new Error('Missing live version');
    const revoke = await f.app.v1(`/v1/job-plans/${initial.planId}/versions/${live}/consent`, {
      method: 'DELETE',
      cookie: f.admin.cookie,
      workspace: f.workspace.id,
    });
    expect(revoke.status).toBe(204);
    const undo = await callTool(agent.client, 'undo_automation_change', {
      requestId: wording.requestId,
    });
    expect(undo.isError).toBe(true);
    expect((await read()).plan?.plan.activeVersionId).toBe(live);
    const archived = await control('archive');
    expect(archived.applied).toBe(true);
    await json(f.browser(`/v1/automations/requests/${archived.requestId}/undo`, {}), 409);
    expect((await read()).plan?.plan.status).toBe('archived');
  } finally {
    await agent.client.close();
  }
});

it('allows an admin to decide an Editor’s shared draft without exposing the Editor’s chat', async () => {
  const f = await fixture();
  const prepared = await json<AutomationStatus>(
    f.browser(
      '/v1/automations/prepare',
      {
        intent: 'create',
        candidate: { kind: 'shared', version: reviewedVersion },
        idempotencyKey: randomUUID(),
      },
      f.named.cookie,
    ),
    202,
  );
  const step = prepared.steps[0];
  if (!step?.draftId || !step.revisionId || !step.ref) throw new Error('Missing draft');
  const draft = {
    draftId: step.draftId,
    versionId: step.revisionId,
    planId: step.ref.id,
    reviewPath: '',
    validation: { status: 'pending' },
  } satisfies JobDraftReference;
  const chat = await json<{ id: string }>(
    f.browser(`/v1/agent/automation-request-chats/${prepared.requestId}`, {}, f.named.cookie),
  );
  await validate(f, draft);
  const statusPath = `/v1/automations/requests/${prepared.requestId}/status`;
  expect(
    await json<AutomationStatus>(f.browser(statusPath, undefined, f.named.cookie)),
  ).toMatchObject({
    chatId: chat.id,
    needsDecision: { path: prepared.statusPath },
    preview: { state: 'queued' },
  });
  expect(
    await processJobPreview(f.sql, f.workspace.id, async () => ({
      evidence: { status: 'failed', operations: [], code: 'fixture_failure' },
      problems: ['private sample diagnostic'],
    })),
  ).toBe(true);
  expect(
    await json<AutomationStatus>(f.browser(statusPath, undefined, f.named.cookie)),
  ).toMatchObject({
    preview: { reports: [{ status: 'failed', problems: ['private sample diagnostic'] }] },
  });
  const attention = await json<AutomationPage>(f.browser('/v1/automations?filter=attention'));
  expect(attention.items.find(({ ref }) => ref.id === draft.planId)?.review).toMatchObject({
    requestId: prepared.requestId,
  });
  const admin = await json<AutomationStatus>(f.browser(statusPath));
  expect(admin.needsDecision?.path).toBe(prepared.statusPath);
  expect(admin.chatId).toBeUndefined();
  expect(admin.undo).toBeUndefined();
  expect(admin.preview).toEqual({
    component: 'job',
    state: 'available',
    explanation: '1 dry run sample: 1 failed.',
  });
  const details = await review(f, draft);
  expect(details).toMatchObject({ canApprove: true, automationRequestId: prepared.requestId });
  await json(f.browser(`/v1/job-drafts/${draft.draftId}/publish`, {}));
  expect(await json<AutomationStatus>(f.browser(statusPath))).toMatchObject({ applied: true });
  expect(await db.owner`select active_version_id from job_plans where id=${draft.planId}`).toEqual([
    { active_version_id: draft.versionId },
  ]);
});

it('declines only the draft it names, while nobody has decided it', async () => {
  const f = await fixture();
  const prepare = (body: Record<string, unknown>) =>
    json<AutomationStatus>(
      f.browser(
        '/v1/automations/prepare',
        {
          idempotencyKey: randomUUID(),
          candidate: { kind: 'shared', version: reviewedVersion },
          ...body,
        },
        f.named.cookie,
      ),
      202,
    );
  const reference = ({ steps: [step] }: AutomationStatus) => {
    if (!step?.draftId || !step.revisionId || !step.ref) throw new Error('Missing draft');
    return {
      draftId: step.draftId,
      versionId: step.revisionId,
      planId: step.ref.id,
      reviewPath: '',
      validation: { status: 'pending' },
    } satisfies JobDraftReference;
  };
  const decline = (draft: JobDraftReference, cookie = f.admin.cookie) =>
    f.browser(`/v1/job-drafts/${draft.draftId}/decline`, {}, cookie);
  const publish = (draft: JobDraftReference) =>
    f.browser(`/v1/job-drafts/${draft.draftId}/publish`, {});

  // A card left open on the first draft can't decline the one that replaced it.
  const first = await prepare({ intent: 'create' });
  const next = await prepare({
    intent: 'continue',
    step: 'job',
    requestId: first.requestId,
    expectedRevision: first.revision,
  });
  expect(reference(next).draftId).not.toBe(reference(first).draftId);
  await json(decline(reference(first), f.named.cookie), 409);
  const draft = reference(next);
  await validate(f, draft);
  expect(await review(f, draft)).toMatchObject({ canDecline: true, canUndo: false });
  expect((await decline(draft)).status).toBe(204);
  expect(await review(f, draft)).toMatchObject({ state: 'withdrawn', canDecline: false });
  expect(
    await db.owner`select cancelled_at is not null as cancelled from automation_requests where id=${first.requestId}`,
  ).toEqual([{ cancelled: true }]);
  await json(publish(draft), 409);

  // Whoever comes second loses, and a live version never goes off by a decline.
  for (let round = 0; round < 4; round++) {
    const raced = reference(await prepare({ intent: 'create' }));
    await validate(f, raced);
    const order = [() => publish(raced), () => decline(raced)];
    if (round % 2) order.reverse();
    const results = await Promise.all(order.map((run) => run()));
    const [published, declined] = round % 2 ? results.reverse() : results;
    const [plan] = await db.owner<
      { active_version_id: string | null }[]
    >`select active_version_id from job_plans where id=${raced.planId}`;
    expect([published?.status, declined?.status]).toEqual(
      plan?.active_version_id ? [200, 409] : [409, 204],
    );
  }
});

it('offers Undo only to the person whose request an admin applied', async () => {
  const f = await fixture();
  const prepare = (body: Record<string, unknown>) =>
    json<AutomationStatus>(
      f.browser(
        '/v1/automations/prepare',
        { idempotencyKey: randomUUID(), ...body },
        f.named.cookie,
      ),
      202,
    );
  const publish = async ({ steps: [step] }: AutomationStatus) => {
    if (!step?.draftId || !step.revisionId || !step.ref) throw new Error('Missing draft');
    const draft = {
      draftId: step.draftId,
      versionId: step.revisionId,
      planId: step.ref.id,
      reviewPath: '',
      validation: { status: 'pending' },
    } satisfies JobDraftReference;
    await validate(f, draft);
    await json(f.browser(`/v1/job-drafts/${draft.draftId}/publish`, {}));
    return draft;
  };
  const { planId } = await publish(
    await prepare({ intent: 'create', candidate: { kind: 'shared', version } }),
  );
  const detail = await json<AutomationDetail>(f.browser(`/v1/automations/plan/${planId}`));
  const edit = await publish(
    await prepare({
      intent: 'edit',
      target: { kind: 'plan', id: planId },
      component: { kind: 'plan' },
      expectedRevision: detail.revision,
      candidate: {
        kind: 'shared',
        version: { ...version, limits: { ...version.limits, maxRuns: 9 } },
      },
    }),
  );
  expect(await review(f, edit)).toMatchObject({ state: 'approved', canUndo: false });
  expect(await review(f, edit, f.named.cookie)).toMatchObject({ canUndo: true });
});

it('exposes an Editor’s kept Voice proposal to an admin through the shared decision audience', async () => {
  const f = await fixture();
  const [event] = await db.owner<{ id: string }[]>`select universal_id as id from object_types
      where workspace_id=${f.workspace.id} and name_singular='conversation'`;
  if (!event) throw new Error('Missing fixture event');
  const prepared = await json<AutomationStatus>(
    f.browser(
      '/v1/automations/prepare',
      {
        intent: 'create',
        idempotencyKey: randomUUID(),
        candidate: {
          kind: 'voice_agent',
          definition: {
            name: 'Reception decision',
            language: 'English',
            instructions: 'Answer incoming calls.',
            event: event.id,
            voice: { greeting: 'Hello.' },
          },
        },
      },
      f.named.cookie,
    ),
    202,
  );
  const draft = prepared.steps[0]?.draftId;
  if (!draft) throw new Error('Missing Voice draft');
  const status = `/v1/automations/requests/${prepared.requestId}/status`;
  // The feature draft is private until it becomes a workspace Voice proposal.
  await json(f.browser(status), 404);
  const chat = await json<{ id: string }>(
    f.browser(`/v1/agent/automation-request-chats/${prepared.requestId}`, {}, f.named.cookie),
  );
  expect(await json<AutomationStatus>(f.browser(status, undefined, f.named.cookie))).toMatchObject({
    chatId: chat.id,
  });
  const kept = await json<{ savedId: string; revision: string }>(
    f.browser(`/v1/builds/${draft}/keep`, { action: 'propose' }, f.named.cookie),
  );
  const voice = await json<{ proposals: { id: string; automationRequestId?: string }[] }>(
    f.browser(`/v1/voice-agents/${kept.savedId}`),
  );
  expect(voice.proposals).toMatchObject([
    { id: kept.revision, automationRequestId: prepared.requestId },
  ]);
  const attention = await json<AutomationPage>(f.browser('/v1/automations?filter=attention'));
  expect(attention.items.find(({ ref }) => ref.id === kept.savedId)?.review).toMatchObject({
    requestId: prepared.requestId,
  });
  const admin = await json<AutomationStatus>(f.browser(status));
  expect(admin.needsDecision?.path).toBe(prepared.statusPath);
  expect(admin.chatId).toBeUndefined();
  await json(f.browser(`/v1/voice-agents/${kept.savedId}/publish`, { proposalId: kept.revision }));
  expect(await json<AutomationStatus>(f.browser(status))).toMatchObject({ applied: true });
});

it('serializes parallel prepare calls in the same automation chat without a deadlock', async () => {
  const f = await fixture();
  const tool = await chat(f);
  const request = {
    intent: 'create',
    candidate: { kind: 'shared', version },
    idempotencyKey: randomUUID(),
  };
  const held = await holdLock(
    db,
    (tx) => tx`select pg_advisory_xact_lock(21435,hashtext(${f.workspace.id}))`,
  );
  const first = tool<AutomationStatus>('prepare_automation', { request });
  const second = tool<AutomationStatus>('prepare_automation', { request });
  const both = Promise.allSettled([first, second]);
  try {
    await lockWaiters(db, 2);
  } finally {
    await held.release();
  }
  const results = await both;
  expect(results[0]).toMatchObject({ status: 'fulfilled' });
  expect(results[1]).toEqual(results[0]);
  expect(
    await db.owner`select id from job_drafts where workspace_id=${f.workspace.id}`,
  ).toHaveLength(1);
});

it('reuses one automation chat concurrently and reattaches only after deletion', async () => {
  const f = await fixture();
  const prepared = await json<AutomationStatus>(
    f.browser('/v1/automations/prepare', {
      intent: 'create',
      candidate: { kind: 'shared', version },
      idempotencyKey: randomUUID(),
    }),
    202,
  );
  const planId = prepared.steps[0]?.ref?.id;
  if (!planId) throw new Error('Missing draft plan');
  const open = () => json<{ id: string }>(f.browser(`/v1/agent/automation-chats/${planId}`, {}));
  const [first, retry] = await Promise.all([open(), open()]);
  expect(first.id).toBe(retry.id);
  expect(
    (
      await json<{ id: string }>(
        f.browser(`/v1/agent/automation-request-chats/${prepared.requestId}`, {}),
      )
    ).id,
  ).toBe(first.id);
  const deleted = await f.app.api.request(`${ORIGIN}/v1/agent/chats/${first.id}`, {
    method: 'DELETE',
    headers: {
      cookie: f.admin.cookie,
      origin: ORIGIN,
      'x-retainer-workspace': f.workspace.id,
      'x-retainer-client': 'web',
    },
  });
  expect(deleted.status).toBe(204);
  const next = await open();
  expect(next.id).not.toBe(first.id);
  expect(await db.owner`select chat_id from job_plans where id=${planId}`).toEqual([
    { chat_id: next.id },
  ]);
  expect((await open()).id).toBe(next.id);
  const openOther = () =>
    json<{ id: string }>(f.browser(`/v1/agent/automation-chats/${planId}`, {}, f.named.cookie));
  const [other, otherRetry] = await Promise.all([openOther(), openOther()]);
  expect(other.id).toBe(otherRetry.id);
  expect(other.id).not.toBe(next.id);
  expect((await open()).id).toBe(next.id);
});

it('emails the server-built automation decision link to the CLI member', async () => {
  const f = await fixture(undefined, true);
  const cli = await cliAccess(f);
  const prepared = await cli.client.prepareAutomation({
    intent: 'create',
    candidate: { kind: 'shared', version: reviewedVersion },
    idempotencyKey: randomUUID(),
  });
  const [step] = prepared.steps;
  if (!step?.draftId || !step.ref || !step.revisionId) throw new Error('Missing draft');
  await validate(f, {
    draftId: step.draftId,
    planId: step.ref.id,
    versionId: step.revisionId,
    reviewPath: '',
    validation: { status: 'pending' },
  });
  const decision = await cli.client.getAutomationStatus(prepared.requestId);
  expect(decision.needsDecision?.path).toContain(`/automations/decide/${prepared.requestId}`);
  const { url } = await json<{ url: string }>(cli.remoteDecision(prepared.requestId), 201);
  expect(url).toBe(`${ORIGIN}${decision.needsDecision?.path}`);
  expect(
    await db.owner`select recipient,link from cli_mail where recipient=${f.admin.profile.email}`,
  ).toContainEqual({ recipient: f.admin.profile.email, link: url });
  await db.owner`update automation_requests set journey=false where id=${prepared.requestId}`;
  expect((await cli.remoteDecision(prepared.requestId)).status).toBe(404);
});

const approveChange = (f: Fixture, status: AutomationStatus, choices: object = {}) =>
  f.browser(`/v1/automations/requests/${status.requestId}/decision`, {
    decision: 'approve',
    expectedRevision: status.revision,
    impact: status.change?.digest,
    idempotencyKey: randomUUID(),
    ...choices,
  });

it('asks before stopping every live job of a plan, and stops one job directly', async () => {
  const f = await fixture();
  const [object] = await db.owner<{ id: string }[]>`select id from object_types
    where workspace_id=${f.workspace.id} and name_singular='task'`;
  if (!object) throw new Error('Missing record type');
  const draft = await prepare(
    f,
    shared({
      version: { ...version, recordAction: { objectTypeId: object.id, label: 'Check tasks' } },
    }),
  );
  await validate(f, draft);
  await json(f.browser(`/v1/job-drafts/${draft.draftId}/publish`, {}));
  const other = await json<{ record: { id: string } }>(
    f.browser('/v1/objects/task/records', { values: { title: 'Second task' } }),
    201,
  );
  const plan = await json<AutomationDetail>(f.browser(`/v1/automations/plan/${draft.planId}`));
  await json(
    f.browser('/v1/automations/prepare', {
      intent: 'start',
      target: { kind: 'plan', id: draft.planId },
      expectedRevision: plan.revision,
      idempotencyKey: 'start both',
      candidate: {
        expectedVersionId: draft.versionId,
        recordIds: [f.record, other.record.id],
        input: {},
      },
    }),
    202,
  );
  const live = () =>
    db.owner<{ id: string }[]>`select id from jobs where plan_id=${draft.planId}
      and state in ('running','waiting','needs_you','stuck') order by id`;
  const stop = await changePlan(f, draft.planId, 'stop');
  expect(stop.needsDecision).toBeDefined();
  expect(stop.applied).toBeUndefined();
  expect(stop.change?.impact.live).toBe(2);
  // A job that starts after the review was made is not stopped without being shown.
  const late = await json<{ record: { id: string } }>(
    f.browser('/v1/objects/task/records', { values: { title: 'Late task' } }),
    201,
  );
  const current = await json<AutomationDetail>(f.browser(`/v1/automations/plan/${draft.planId}`));
  const started = await json<AutomationStatus>(
    f.browser('/v1/automations/prepare', {
      intent: 'start',
      target: { kind: 'plan', id: draft.planId },
      expectedRevision: current.revision,
      idempotencyKey: 'start late',
      candidate: { expectedVersionId: draft.versionId, recordIds: [late.record.id], input: {} },
    }),
    202,
  );
  expect(await json(approveChange(f, stop), 409)).toMatchObject({
    error: { code: 'automation_impact_changed' },
  });
  expect(await live()).toHaveLength(3);
  await json(f.browser(`/v1/automations/requests/${started.requestId}/undo`, {}));
  const [first] = await live();
  if (!first) throw new Error('Nothing was started');
  expect(await live()).toHaveLength(2);

  const job = await json<AutomationDetail>(f.browser(`/v1/automations/job/${first.id}`));
  const stopOne = job.controls?.find(({ action }) => action === 'stop');
  const one = await json<AutomationStatus>(
    f.browser('/v1/automations/changes', {
      ...stopOne,
      target: { kind: 'job', id: first.id },
      idempotencyKey: randomUUID(),
    }),
    202,
  );
  expect(one.applied).toBe(true);
  expect(await live()).toHaveLength(1);

  expect(await json(approveChange(f, stop))).toMatchObject({ stopped: 1 });
  expect(await live()).toEqual([]);
  // With nothing left to close, there is nothing to ask.
  expect((await changePlan(f, draft.planId, 'stop')).applied).toBe(true);
});

it('asks which start rules to turn on when an archive has no record of them, and undoes a restore', async () => {
  const f = await fixture();
  const draft = await prepare(
    f,
    shared({
      version: {
        ...version,
        grantCeiling: { ...version.grantCeiling, triggerMember: { userId: f.admin.userId } },
      },
      triggers: [{ mode: 'start', source: { kind: 'schedule', cron: '0 9 * * 1' } }],
    }),
  );
  await validate(f, draft);
  const reviewed = await review(f, draft);
  await json(
    f.browser(`/v1/job-drafts/${draft.draftId}/publish`, {
      allowAccess: reviewed.version.consent?.bindingDigest,
    }),
  );
  const state = async () => {
    const [plan] = await db.owner`select p.status,(select count(*)::int from job_triggers t
      where t.plan_id=p.id and t.status='enabled') as rules from job_plans p where p.id=${draft.planId}`;
    return plan;
  };
  const archive = await changePlan(f, draft.planId, 'archive');
  expect(archive.applied).toBe(true);
  await db.owner`update automation_requests set undo=null where id=${archive.requestId}`;

  const restore = await changePlan(f, draft.planId, 'restore_archive');
  expect(restore.needsDecision).toBeDefined();
  expect(restore.change?.impact.rules).toMatchObject([
    { mode: 'start', source: { kind: 'schedule', cron: '0 9 * * 1' } },
  ]);
  expect(await state()).toEqual({ status: 'archived', rules: 0 });
  await json(approveChange(f, restore), 422);
  await json(approveChange(f, restore, { rules: [randomUUID()] }), 422);
  const rules = restore.change?.impact.rules?.map(({ id }) => id);
  expect(await json(approveChange(f, restore, { rules }))).toMatchObject({
    state: 'active',
    rules,
  });
  expect(await state()).toEqual({ status: 'active', rules: 1 });

  await json(f.browser(`/v1/automations/requests/${restore.requestId}/undo`, {}));
  expect(await state()).toEqual({ status: 'archived', rules: 0 });

  // An archive that recorded its rules restores them without asking.
  const again = await changePlan(f, draft.planId, 'restore_archive');
  await json(approveChange(f, again, { rules: again.change?.impact.rules?.map(({ id }) => id) }));
  expect((await changePlan(f, draft.planId, 'archive')).applied).toBe(true);
  const direct = await changePlan(f, draft.planId, 'restore_archive');
  expect(direct.applied).toBe(true);
  expect(await state()).toEqual({ status: 'active', rules: 1 });
  // A start captured since the restore is not dropped by an undo.
  await db.owner`insert into job_trigger_occurrences(workspace_id,plan_id,version_id,trigger_id,focus_record_id,key_mode,cause,cause_depth)
    select workspace_id,plan_id,${draft.versionId},id,${f.record},'occurrence','[]',0 from job_triggers
    where plan_id=${draft.planId} and status='enabled'`;
  expect(
    await json(f.browser(`/v1/automations/requests/${direct.requestId}/undo`, {}), 409),
  ).toMatchObject({ error: { code: 'job_routing_work_pending' } });
  expect(await state()).toEqual({ status: 'active', rules: 1 });
  await db.owner`delete from job_trigger_occurrences where plan_id=${draft.planId}`;
  await json(f.browser(`/v1/automations/requests/${direct.requestId}/undo`, {}));
  expect(await state()).toEqual({ status: 'archived', rules: 0 });
});

it('reads status beside a delivery and waits for it before the checker publishes', async () => {
  const f = await fixture();
  const reader = await oauth(f, f.admin.cookie, false, 'read');
  try {
    const initial = await prepare(
      f,
      shared({ version: { ...version, limits: { ...version.limits, maxRuns: 5 } } }),
    );
    await validate(f, initial);
    await json(f.browser(`/v1/job-drafts/${initial.draftId}/publish`, {}));
    const detail = await json<AutomationDetail>(
      f.browser(`/v1/automations/plan/${initial.planId}`),
    );
    const edit = await json<AutomationStatus>(
      f.browser('/v1/automations/prepare', {
        intent: 'edit',
        target: { kind: 'plan', id: initial.planId },
        component: { kind: 'plan' },
        expectedRevision: detail.revision,
        idempotencyKey: randomUUID(),
        candidate: { kind: 'shared', version },
      }),
      202,
    );
    const status = () =>
      json<AutomationStatus>(f.browser(`/v1/automations/requests/${edit.requestId}/status`));
    // Deliveries and triggers hold the lock this way while they work.
    const delivery = () => holdLock(db, (tx) => lockJobConfiguration(tx, f.workspace.id));
    const checking = await delivery();
    try {
      // Nothing can be published yet, so the polling owner waits for nobody.
      const reads = await Promise.all([status(), status(), status()]);
      expect(reads.map(({ steps }) => steps[0]?.state)).toEqual(Array(3).fill('checking'));
    } finally {
      await checking.release();
    }
    const publishing = await delivery();
    const checked = validate(f, stepDraft(edit));
    try {
      await lockWaiters(db, 1);
      expect(
        await db.owner`select active_version_id from job_plans where id=${initial.planId}`,
      ).toEqual([{ active_version_id: initial.versionId }]);
    } finally {
      await publishing.release();
    }
    await checked;
    const settled = await delivery();
    try {
      const read = await callTool<AutomationStatus>(reader.client, 'get_automation_status', {
        requestId: edit.requestId,
      });
      expect(read.body.applied).toBe(true);
      expect(await Promise.all([status(), status()])).toMatchObject([
        { applied: true },
        { applied: true },
      ]);
    } finally {
      await settled.release();
    }
  } finally {
    await reader.client.close();
  }
});

it('leaves a Voice draft for a decision when it cannot be published', async () => {
  const f = await fixture(undefined, true);
  const cli = await cliAccess(f);
  await cli.elevate(true);
  const [event] = await db.owner<{ id: string }[]>`select universal_id as id from object_types
    where workspace_id=${f.workspace.id} and name_singular='conversation'`;
  if (!event) throw new Error('Missing fixture event');
  const create = (name: string) =>
    cli.client.prepareAutomation({
      intent: 'create',
      idempotencyKey: randomUUID(),
      candidate: {
        kind: 'voice_agent',
        definition: {
          name,
          language: 'English',
          instructions: 'Answer incoming calls.',
          event: event.id,
          voice: { greeting: 'Hello.' },
        },
      },
    });
  expect((await create('Published reception')).applied).toBe(true);
  await db.owner`update workspaces set workspace_bindings=null where id=${f.workspace.id}`;
  const held = await create('Held reception');
  expect(held.applied).toBeUndefined();
  expect(held.needsDecision).toBeDefined();
  expect(held.steps).toMatchObject([{ kind: 'voice_agent', state: 'waiting_for_review' }]);
  // The refused publication left nothing behind but the draft.
  expect(
    await db.owner`select name from voice_agents where workspace_id=${f.workspace.id}`,
  ).toEqual([{ name: 'Published reception' }]);
});

it('points a plan at its pending setup only, not a decided or replaced one', async () => {
  const f = await fixture();
  const prepareStep = async (body: Record<string, unknown>) => {
    const status = await json<AutomationStatus>(
      f.browser('/v1/automations/prepare', { idempotencyKey: randomUUID(), ...body }),
      202,
    );
    const draft = stepDraft(status);
    await validate(f, draft);
    return { requestId: status.requestId, draft };
  };
  const runs = (maxRuns: number) => ({
    kind: 'shared',
    version: { ...version, limits: { ...version.limits, maxRuns } },
  });
  const created = await prepareStep({ intent: 'create', candidate: runs(5) });
  const { planId } = created.draft;
  const read = () => json<AutomationDetail>(f.browser(`/v1/automations/plan/${planId}`));
  expect((await read()).setupRequestId).toBeUndefined();

  const edit = async (maxRuns: number) =>
    prepareStep({
      intent: 'edit',
      target: { kind: 'plan', id: planId },
      component: { kind: 'plan' },
      expectedRevision: (await read()).revision,
      candidate: runs(maxRuns),
    });
  const wider = await edit(9);
  expect((await read()).setupRequestId).toBe(wider.requestId);
  // A narrower edit goes live first, so the wider one no longer builds on the live version.
  const narrower = await edit(3);
  expect(
    await json<AutomationStatus>(
      f.browser(`/v1/automations/requests/${narrower.requestId}/status`),
    ),
  ).toMatchObject({ applied: true });
  expect((await read()).setupRequestId).toBeUndefined();

  // Pausing moves the plan under a pending edit without changing its version.
  const paused = await edit(9);
  expect((await read()).setupRequestId).toBe(paused.requestId);
  expect((await changePlan(f, planId, 'pause')).applied).toBe(true);
  expect((await read()).setupRequestId).toBeUndefined();
});

it('lets pending delete reads share the lock with deliveries and each other', async () => {
  const f = await fixture();
  const draft = await prepare(f, shared());
  const removal = await changePlan(f, draft.planId, 'delete');
  expect(removal.needsDecision).toBeDefined();
  const delivery = await holdLock(db, (tx) => lockJobConfiguration(tx, f.workspace.id));
  try {
    const reads = await Promise.all(
      Array.from({ length: 4 }, () =>
        json<AutomationStatus>(f.browser(`/v1/automations/requests/${removal.requestId}/status`)),
      ),
    );
    expect(reads.map(({ change }) => change?.state)).toEqual(Array(4).fill('pending'));
  } finally {
    await delivery.release();
  }
});

it('projects CLI retry permissions from current membership and uses the same route rules', async () => {
  const f = await fixture();
  const cli = await cliAccess(f);
  const draft = await prepare(f, oneOff(f, 'Retry the job'));
  await validate(f, draft);
  const { start } = await review(f, draft);
  if (!start) throw new Error('Missing start');
  const path = `/v1/job-plans/${draft.planId}/jobs`;
  const proof = await json<PreparedJob>(f.browser(`${path}/prepare`, start.input));
  const { jobId } = await json<JobStartReceipt>(
    f.browser(
      path,
      { ...start.input, approvalProof: proof.approvalProof },
      f.admin.cookie,
      start.requestId,
    ),
    202,
  );
  await db.owner`update jobs set state='stuck' where id=${jobId}`;
  expect((await cli.client.job(jobId)).actions.retry.ok).toBe(true);
  expect((await cli.client.retryJob(jobId)).state).toBe('waiting');

  const sharedDraft = await prepare(f, shared());
  await validate(f, sharedDraft);
  await json(f.browser(`/v1/job-drafts/${sharedDraft.draftId}/publish`, {}));
  await cli.client.pauseJobPlan(sharedDraft.planId, sharedDraft.versionId);
  await cli.client.resumeJobPlan(sharedDraft.planId, sharedDraft.versionId);
  await expect(
    cli.client.retryJobPlanJobs(sharedDraft.planId, sharedDraft.versionId),
  ).rejects.toMatchObject({ code: 'elevation_required' });
  await cli.elevate(); // Bulk controls still require a person's elevation.
  const plan = await cli.client.jobPlan(sharedDraft.planId);
  expect(plan.actions).toEqual({ retry: { ok: true }, stop: { ok: true } });
  expect(await cli.client.retryJobPlanJobs(plan.id, sharedDraft.versionId)).toMatchObject({
    affectedJobs: 0,
  });
});

it('turns on a record-only plan after validation and undoes it by pausing, even under concurrent Undo', async () => {
  const f = await fixture();
  const [task] = await db.owner<{ id: string }[]>`select id from object_types
    where workspace_id=${f.workspace.id} and name_singular='task'`;
  if (!task) throw new Error('Missing task object');
  const request = {
    intent: 'create',
    idempotencyKey: randomUUID(),
    candidate: {
      kind: 'shared',
      version: {
        ...version,
        grantCeiling: {
          ...version.grantCeiling,
          records: [{ operation: 'records.get', objectTypeId: task.id }],
          triggerMember: { userId: f.admin.userId },
        },
      },
      triggers: [{ mode: 'start', source: { kind: 'schedule', cron: '0 9 * * 1' } }],
    },
  };
  const prepared = await json<AutomationStatus>(f.browser('/v1/automations/prepare', request), 202);
  const draft = stepDraft(prepared);
  await validate(f, draft);
  expect(
    await db.owner`select status,active_version_id from job_plans where id=${draft.planId}`,
  ).toEqual([{ status: 'active', active_version_id: draft.versionId }]);
  const statusPath = `/v1/automations/requests/${prepared.requestId}/status`;
  expect(await json<AutomationStatus>(f.browser(statusPath))).toMatchObject({
    applied: true,
    undo: { requestId: prepared.requestId },
  });
  const undo = () => f.browser(`/v1/automations/requests/${prepared.requestId}/undo`, {});
  expect((await Promise.all([undo(), undo()])).map((r) => r.status)).toEqual([200, 200]);
  expect(
    await db.owner`select status,active_version_id from job_plans where id=${draft.planId}`,
  ).toEqual([{ status: 'paused', active_version_id: draft.versionId }]);
  expect(await db.owner`select status from job_triggers where plan_id=${draft.planId}`).toEqual([
    { status: 'enabled' },
  ]);
});

it.each([false, true])(
  'starts an owned one-off exactly once on validation and stops it with Undo (scheduled=%s)',
  async (scheduled) => {
    const f = await fixture();
    const request = {
      intent: 'create',
      idempotencyKey: randomUUID(),
      candidate: {
        kind: 'one_off',
        version,
        input: { reason: 'One run' },
        focusRecordId: f.record,
        ...(scheduled && {
          startAt: jobStartAtForInstant(new Date(Date.now() + 3600000), 'Asia/Jerusalem'),
        }),
      },
    };
    const prepareOnce = () =>
      json<AutomationStatus>(f.browser('/v1/automations/prepare', request), 202);
    const [first, second] = await Promise.all([prepareOnce(), prepareOnce()]);
    expect(first).toEqual(second);
    const draft = stepDraft(first);
    const candidate = await f.jobs.claimValidation(f.workspace.id);
    if (!candidate) throw new Error('Missing one-off candidate');
    const checked = await compileCandidate(f, candidate);
    await Promise.all(
      [0, 1].map(() =>
        f.jobs.recordValidation(
          f.workspace.id,
          candidate.plan_id,
          candidate.id,
          checked,
          candidate.validation.attempt,
        ),
      ),
    );
    const jobs = await db.owner`select id,state,authority->>'principalUserId' as principal
    from jobs where plan_id=${draft.planId}`;
    expect(jobs).toEqual([
      {
        id: expect.any(String),
        state: scheduled ? 'waiting' : 'running',
        principal: f.admin.userId,
      },
    ]);
    const status = await json<AutomationStatus>(
      f.browser(`/v1/automations/requests/${first.requestId}/status`),
    );
    expect(await prepareOnce()).toMatchObject({ applied: true, requestId: first.requestId });
    expect(status).toMatchObject({
      applied: true,
      undo: { requestId: first.requestId },
      target: { kind: 'job', id: jobs[0]?.id },
      decisions: [],
    });
    await json(f.browser(`/v1/automations/requests/${first.requestId}/undo`, {}));
    expect(await db.owner`select state from jobs where plan_id=${draft.planId}`).toEqual([
      { state: 'stopped' },
    ]);
  },
);

it('reuses another member’s consent for wording and code, and serializes competing edits from the same base', async () => {
  const manifest = googleCalendarManifest({
    packageDigest: 'a'.repeat(64),
    handlerDigest: 'b'.repeat(64),
    runtimeContract: 1,
    version: '1.0.0',
  });
  const extensions = new ExtensionCatalog([
    { manifest, actorCeiling: 'integration', runtimeEnabled: true },
  ]);
  const f = await fixture(extensions);
  const account = randomUUID();
  const installation = randomUUID();
  const digest = extensions.list()[0]?.digest;
  await db.owner`insert into extension_installations(id,workspace_id,registration_id,version,
    release_digest,state,connection_health,granted_actor,granted_scopes,granted_uses,created_by)
    values(${installation},${f.workspace.id},${manifest.universalId},${manifest.version},${digest ?? ''},
      'active','ok','integration','["read","write"]','["calendar_guests"]','{"type":"user","id":"fixture"}')`;
  await db.owner`insert into source_accounts(id,workspace_id,registration_id,provider,namespace,identity)
    values(${account},${f.workspace.id},${manifest.universalId},'google-calendar','fixture','fixture')`;
  await db.owner`insert into extension_connections(workspace_id,installation_id,owner,owner_id,state,health,source_account_id)
    values(${f.workspace.id},${installation},${db.owner.json({ type: 'user', id: f.named.userId, name: 'Calendar owner' })},
      ${f.named.userId},'active','ok',${account})`;
  const [tool] = await inWorkspace(f.sql, f.workspace.id, (tx) =>
    installedTools(tx, f.runtimeCatalog),
  );
  if (!tool) throw new Error('Missing calendar tool');
  const namedVersion = {
    ...version,
    limits: { ...version.limits, maxRuns: 10 },
    grantCeiling: {
      ...version.grantCeiling,
      tools: [jobToolGrant(tool)],
      triggerMember: { userId: f.named.userId },
    },
  };
  const prepareRequest = (request: Record<string, unknown>) =>
    json<AutomationStatus>(
      f.browser('/v1/automations/prepare', { idempotencyKey: randomUUID(), ...request }),
      202,
    );
  const initial = await prepareRequest({
    intent: 'create',
    candidate: { kind: 'shared', version: namedVersion },
  });
  const initialDraft = stepDraft(initial);
  await validate(f, initialDraft);
  expect(
    await db.owner`select active_version_id from job_plans where id=${initialDraft.planId}`,
  ).toEqual([{ active_version_id: null }]);
  await json(f.browser(`/v1/job-drafts/${initialDraft.draftId}/access`, { action: 'request' }));
  const consent = (await review(f, initialDraft, f.named.cookie)).version.consent;
  await json(
    f.browser(
      `/v1/job-plans/${initialDraft.planId}/versions/${initialDraft.versionId}/consent`,
      { bindingDigest: consent?.bindingDigest },
      f.named.cookie,
    ),
  );
  const target = { kind: 'plan', id: initialDraft.planId };
  const live = async () => json<AutomationDetail>(f.browser(`/v1/automations/plan/${target.id}`));
  const edit = (revision: string, n: number, maxRuns: number) =>
    prepareRequest({
      intent: 'edit',
      component: { kind: 'plan' },
      expectedRevision: revision,
      target,
      candidate: {
        kind: 'shared',
        version: {
          ...namedVersion,
          goal: `Edited goal ${n}`,
          completionCriteria: `Edited completion ${n}`,
          source: namedVersion.source.replace('Done', `Done ${n}`),
          limits: { ...namedVersion.limits, maxRuns },
        },
      },
    });
  const base = (await live()).revision;
  const [left, right] = await Promise.all([edit(base, 1, 9), edit(base, 2, 8)]);
  // Claim both validation candidates before completing either.
  const checks = await Promise.all([
    f.jobs.claimValidation(f.workspace.id),
    f.jobs.claimValidation(f.workspace.id),
  ]);
  await Promise.all(
    checks.map(async (candidate) => {
      if (!candidate) throw new Error('Missing concurrent candidate');
      const checked = await compileCandidate(f, candidate);
      await f.jobs.recordValidation(
        f.workspace.id,
        candidate.plan_id,
        candidate.id,
        checked,
        candidate.validation.attempt,
      );
    }),
  );
  const [winner] = await db.owner<
    { active_version_id: string }[]
  >`select active_version_id from job_plans where id=${target.id}`;
  expect([stepDraft(left).versionId, stepDraft(right).versionId]).toContain(
    winner?.active_version_id,
  );
  expect(
    await db.owner`select consent_source_id from job_plan_versions where id=${winner?.active_version_id ?? null}`,
  ).toEqual([{ consent_source_id: initialDraft.versionId }]);
  const applied = winner?.active_version_id === stepDraft(left).versionId ? left : right;
  const undone = () => f.browser(`/v1/automations/requests/${applied.requestId}/undo`, {});
  await json(undone());
  expect((await live()).plan?.plan.activeVersionId).toBe(initialDraft.versionId);

  // Multiple small edits can narrow, but widening from the latest live scope needs a new owner decision.
  let lastApplied: AutomationStatus | undefined;
  for (const [n, runs] of [
    [3, 9],
    [4, 8],
    [5, 7],
    [6, 6],
  ] as const) {
    const updated = await edit((await live()).revision, n, runs);
    lastApplied = updated;
    await validate(f, stepDraft(updated));
    expect((await live()).plan?.plan.activeVersionId).toBe(stepDraft(updated).versionId);
  }
  const wider = await edit((await live()).revision, 7, 7);
  await validate(f, stepDraft(wider));
  expect((await review(f, stepDraft(wider))).reusableConsent).toBe(false);
  const pending = await json<AutomationStatus>(
    f.browser(`/v1/automations/requests/${wider.requestId}/status`),
  );
  expect(pending.needsDecision).toBeDefined();
  expect((await f.browser(`/v1/job-drafts/${stepDraft(wider).draftId}/publish`, {})).status).toBe(
    409,
  );

  if (!lastApplied) throw new Error('Missing applied edit');
  const lastVersion = stepDraft(lastApplied).versionId;
  const pendingEdit = await edit((await live()).revision, 8, 6);
  const pendingDraft = stepDraft(pendingEdit);
  const candidate = await f.jobs.claimValidation(f.workspace.id);
  if (!candidate || candidate.id !== pendingDraft.versionId)
    throw new Error('Missing pending edit');
  const checked = await compileCandidate(f, candidate);
  const [_, withdrawn] = await Promise.all([
    f.jobs.recordValidation(
      f.workspace.id,
      candidate.plan_id,
      candidate.id,
      checked,
      candidate.validation.attempt,
    ),
    f.app.v1(`/v1/job-plans/${target.id}/versions/${lastVersion}/consent`, {
      method: 'DELETE',
      cookie: f.named.cookie,
      workspace: f.workspace.id,
    }),
  ]);
  expect(withdrawn.status).toBe(204);
  const [active] = await db.owner<
    { id: string; withdrawn: boolean }[]
  >`select v.id, v.consent_withdrawn_at is not null as withdrawn
    from job_plans p join job_plan_versions v on v.id=p.active_version_id where p.id=${target.id}`;
  expect(active).toMatchObject({ withdrawn: true });
  expect(
    await db.owner`select id from job_plan_versions where plan_id=${target.id}
    and consented_by=${f.named.userId} and consent_withdrawn_at is null`,
  ).toEqual([]);
  const undoRequest =
    active?.id === pendingDraft.versionId ? pendingEdit.requestId : lastApplied.requestId;
  await json(f.browser(`/v1/automations/requests/${undoRequest}/undo`, {}), 409);
  const afterWithdrawal = await edit((await live()).revision, 9, 6);
  const afterDraft = stepDraft(afterWithdrawal);
  await validate(f, afterDraft);
  expect((await live()).plan?.plan.activeVersionId).toBe(active?.id);
  expect((await review(f, afterDraft)).reusableConsent).toBe(false);
});

it('does not apply a checked request after its author loses write access', async () => {
  const f = await fixture();
  const prepared = await json<AutomationStatus>(
    f.browser(
      '/v1/automations/prepare',
      { intent: 'create', idempotencyKey: randomUUID(), candidate: { kind: 'shared', version } },
      f.named.cookie,
    ),
    202,
  );
  const draft = stepDraft(prepared);
  const candidate = await f.jobs.claimValidation(f.workspace.id);
  if (!candidate) throw new Error('Missing candidate');
  const checked = await compileCandidate(f, candidate);
  const held = await holdLock(
    db,
    (tx) => lockWhatsAppAuthorization(tx, f.workspace.id, f.named.userId, false),
    (tx) => tx`update workspace_members set role='viewer'
      where workspace_id=${f.workspace.id} and user_id=${f.named.userId}`,
  );
  const recorded = f.jobs.recordValidation(
    f.workspace.id,
    candidate.plan_id,
    candidate.id,
    checked,
    candidate.validation.attempt,
  );
  try {
    await lockWaiters(db, 1);
  } finally {
    await held.release();
  }
  await recorded;
  expect(await db.owner`select active_version_id from job_plans where id=${draft.planId}`).toEqual([
    { active_version_id: null },
  ]);
});

it.each(['oauth-revoked', 'oauth-read-only', 'cli-revoked'] as const)(
  'keeps a valid draft for a decision if its admitting connection changes (%s)',
  async (kind) => {
    const f = await fixture();
    const request = {
      intent: 'create',
      idempotencyKey: randomUUID(),
      candidate: { kind: 'shared', version },
    } satisfies AutomationPrepareInput;
    let prepared: AutomationStatus;
    if (kind === 'cli-revoked') {
      const cli = await cliAccess(f);
      prepared = await cli.client.prepareAutomation(request);
    } else {
      const connection = await oauth(f);
      try {
        const result = await callTool<AutomationStatus>(connection.client, 'prepare_automation', {
          request,
        });
        expect(result.isError, JSON.stringify(result.body)).toBe(false);
        prepared = result.body;
      } finally {
        await connection.client.close();
      }
    }
    const draft = stepDraft(prepared);
    await validate(f, draft, async () => {
      if (kind === 'oauth-revoked')
        await db.owner`delete from oauth_consents where user_id=${f.admin.userId}`;
      else if (kind === 'oauth-read-only')
        await db.owner`update oauth_consents set scopes=array['read'] where user_id=${f.admin.userId}`;
      else {
        const [login] = await db.owner<
          { id: string }[]
        >`select id from cli_logins where user_id=${f.admin.userId}`;
        if (!login) throw new Error('Missing CLI login');
        await revokeCliLogin(db.owner, { userId: f.admin.userId, loginId: login.id });
      }
    });
    expect(
      await db.owner`select active_version_id from job_plans where id=${draft.planId}`,
    ).toEqual([{ active_version_id: null }]);
    const status = await json<AutomationStatus>(
      f.browser(`/v1/automations/requests/${prepared.requestId}/status`),
    );
    expect(status.needsDecision).toBeDefined();
    expect(status.applied).toBeUndefined();
    expect((await review(f, draft)).validation.status).toBe('valid');
    await json(f.browser(`/v1/job-drafts/${draft.draftId}/publish`, {}));
  },
);

it('keeps a successful one-off check when its focus disappears, without starting or retrying it', async () => {
  const f = await fixture();
  const prepared = await json<AutomationStatus>(
    f.browser('/v1/automations/prepare', {
      intent: 'create',
      idempotencyKey: randomUUID(),
      candidate: { kind: 'one_off', version, input: {}, focusRecordId: f.record },
    }),
    202,
  );
  const draft = stepDraft(prepared);
  await validate(
    f,
    draft,
    () => db.owner`update records set deleted_at=clock_timestamp() where id=${f.record}`,
  );
  expect(
    await db.owner`select validation->>'status' as status from job_plan_versions where id=${draft.versionId}`,
  ).toEqual([{ status: 'valid' }]);
  expect(await db.owner`select id from jobs where plan_id=${draft.planId}`).toEqual([]);
  expect(await f.jobs.claimValidation(f.workspace.id)).toBeUndefined();
  const status = await json<AutomationStatus>(
    f.browser(`/v1/automations/requests/${prepared.requestId}/status`),
  );
  expect(status).toMatchObject({
    steps: [{ state: 'unavailable' }],
    next: expect.stringContaining('focus record is unavailable'),
  });
  expect(status.applied).toBeUndefined();
});

it('prepares both parts of a phone setup and publishes them together after its reserved line and check', async () => {
  const f = await fixture();
  const connection = await oauth(f, f.named.cookie);
  const [event] = await db.owner<{ id: string }[]>`select universal_id as id from object_types
    where workspace_id=${f.workspace.id} and name_singular='conversation'`;
  if (!event) throw new Error('Missing event');
  const request = {
    intent: 'create',
    idempotencyKey: randomUUID(),
    candidate: {
      kind: 'voice_agent',
      definition: {
        name: 'Joint reception',
        language: 'English',
        instructions: 'Answer calls for the clinic.',
        event: event.id,
        voice: { greeting: 'Hello, how can I help?', style: '' },
      },
      followUp: {
        kind: 'shared',
        version: {
          ...version,
          grantCeiling: { ...version.grantCeiling, triggerMember: { userId: f.named.userId } },
        },
      },
    },
  } satisfies AutomationPrepareInput;
  try {
    const first = await callTool<AutomationStatus>(connection.client, 'prepare_automation', {
      request,
    });
    expect(first.isError, JSON.stringify(first.body)).toBe(false);
    const { requestId, revision } = first.body;
    const voice = first.body.steps.find((step) => step.kind === 'voice_agent');
    const agentId = voice?.ref?.id;
    const proposalId = voice?.proposalId;
    if (!agentId || !proposalId) throw new Error('Missing staged phone agent');
    const draft = stepDraft(first.body);
    await validate(f, draft);
    const status = () =>
      json<AutomationStatus>(
        f.browser(`/v1/automations/requests/${requestId}/status`, undefined, f.named.cookie),
      );
    expect((await status()).needsDecision).toBeUndefined();
    expect((await status()).steps.map((step) => step.state)).toEqual([
      'waiting_for_publication',
      'waiting_for_line',
    ]);
    const assignments = await Promise.allSettled(
      ['+12025550876', '+12025550877'].map((number) =>
        assignCustomerNumber(db.owner, {
          number,
          providerId: `PN${randomUUID().replaceAll('-', '')}`,
          workspace: f.workspace.id,
          confirmWorkspace: f.workspace.id,
          agent: agentId,
        }),
      ),
    );
    expect(assignments.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(await db.owner`select id from voice_agent_lines where agent_id=${agentId}`).toHaveLength(
      1,
    );
    const ready = await status();
    expect(ready.needsDecision).toBeDefined();
    expect(ready.decisions).toHaveLength(1);
    const job = await review(f, draft, f.named.cookie);
    const phone = await json<{ proposals: { id: string; review: VoicePublicationReview }[] }>(
      f.browser(`/v1/voice-agents/${agentId}`, undefined, f.named.cookie),
    );
    const voiceReview = phone.proposals.find((p) => p.id === proposalId)?.review;
    expect(voiceReview?.actions.publish.ok).toBe(true);
    expect(job.version.consent?.bindingDigest).toBeTruthy();
    if (!voiceReview || !job.version.consent?.bindingDigest)
      throw new Error('Missing joint review digests');
    const approval = {
      decision: 'approve',
      expectedRevision: revision,
      voiceAccess: voiceReview.accessDigest,
      voiceImpact: voiceReview.impactDigest,
      jobAccess: job.version.consent.bindingDigest,
      idempotencyKey: randomUUID(),
    };
    const live = async () => ({
      voice: (await db.owner`select active_version_id from voice_agents where id=${agentId}`)[0]
        ?.active_version_id,
      plan: (await db.owner`select active_version_id from job_plans where id=${draft.planId}`)[0]
        ?.active_version_id,
      rules:
        await db.owner`select source_spec,status from job_triggers where plan_id=${draft.planId}`,
    });
    expect(await live()).toEqual({ voice: null, plan: null, rules: [] });
    const attempts = await Promise.all([
      f.browser(`/v1/voice-agents/${agentId}/publish`, { proposalId }, f.named.cookie),
      f.browser(`/v1/job-drafts/${draft.draftId}/decline`, {}, f.named.cookie),
      f.browser(
        `/v1/job-drafts/${draft.draftId}/publish`,
        { allowAccess: approval.jobAccess },
        f.named.cookie,
      ),
    ]);
    expect(attempts.map((response) => response.status)).toEqual([409, 409, 409]);
    expect(
      (await f.browser(`/v1/voice-agents/${agentId}/publish`, { proposalId }, f.named.cookie))
        .status,
    ).toBe(409);
    const decide = (payload: typeof approval) =>
      f.browser(`/v1/automations/requests/${requestId}/setup-decision`, payload, f.named.cookie);
    expect(
      (await f.browser(`/v1/automations/requests/${requestId}/setup-decision`, approval)).status,
    ).toBe(404);
    expect(
      (await decide({ ...approval, jobAccess: 'wrong', idempotencyKey: randomUUID() })).status,
    ).toBe(409);
    expect(await live()).toEqual({ voice: null, plan: null, rules: [] });
    const [one, two] = await Promise.all([
      json<AutomationStatus>(decide(approval)),
      json<AutomationStatus>(decide(approval)),
    ]);
    expect(one).toEqual(two);
    expect(one).toMatchObject({ applied: true, complete: true });
    expect(await live()).toEqual({
      voice: proposalId,
      plan: draft.versionId,
      rules: [
        {
          status: 'enabled',
          source_spec: expect.objectContaining({
            kind: 'inbound_call',
            agentId,
            voiceVersionId: proposalId,
          }),
        },
      ],
    });
    expect(
      await db.owner`select id from voice_agent_versions where agent_id=${agentId}`,
    ).toHaveLength(1);
  } finally {
    await connection.client.close();
  }
});

it('keeps other owners’ approval separate and declines both staged components together', async () => {
  const f = await fixture();
  const [event] = await db.owner<
    { id: string }[]
  >`select universal_id as id from object_types where workspace_id=${f.workspace.id} and name_singular='conversation'`;
  if (!event) throw new Error('Missing event');
  const candidate = {
    kind: 'voice_agent' as const,
    definition: {
      name: 'New reception',
      language: 'English',
      instructions: 'Answer calls.',
      event: event.id,
      voice: { greeting: 'Hello.', style: '' },
    },
    followUp: {
      kind: 'shared' as const,
      version: {
        ...version,
        grantCeiling: { ...version.grantCeiling, triggerMember: { userId: f.named.userId } },
      },
    },
  };
  const prepare = (input: typeof candidate) =>
    f.browser('/v1/automations/prepare', {
      intent: 'create',
      idempotencyKey: randomUUID(),
      candidate: input,
    });
  expect((await prepare(candidate)).status).toBe(422);
  expect(await db.owner`select id from voice_agents where workspace_id=${f.workspace.id}`).toEqual(
    [],
  );
  const own = {
    ...candidate,
    followUp: {
      ...candidate.followUp,
      version: {
        ...candidate.followUp.version,
        grantCeiling: {
          ...candidate.followUp.version.grantCeiling,
          triggerMember: { userId: f.admin.userId },
        },
      },
    },
  };
  const staged = await json<AutomationStatus>(prepare(own), 202);
  const draft = stepDraft(staged);
  const agent = staged.steps.find((step) => step.kind === 'voice_agent')?.ref?.id;
  if (!agent) throw new Error('Missing staged Voice');
  await validate(f, draft);
  await assignCustomerNumber(db.owner, {
    number: '+12025550878',
    providerId: `PN${randomUUID().replaceAll('-', '')}`,
    workspace: f.workspace.id,
    confirmWorkspace: f.workspace.id,
    agent,
  });
  await unassignCustomerNumber(db.owner, '+12025550878');
  const status = await json<AutomationStatus>(
    f.browser(`/v1/automations/requests/${staged.requestId}/status`),
  );
  expect(status.steps[1]?.state).toBe('unavailable');
  expect(status.next).toContain('reserved number was removed');
  expect(status.needsDecision).toBeUndefined();
  // A closed Job cannot strand a liveable Voice proposal or prevent joint decline.
  await json(f.browser(`/v1/job-plans/${draft.planId}/versions/${draft.versionId}/withdraw`, {}));
  const receipt = {
    decision: 'decline',
    expectedRevision: staged.revision,
    idempotencyKey: randomUUID(),
    voiceAccess: null,
    voiceImpact: null,
    jobAccess: null,
  };
  const decline = () =>
    json<AutomationStatus>(
      f.browser(`/v1/automations/requests/${staged.requestId}/setup-decision`, receipt),
    );
  const [one, two] = await Promise.all([decline(), decline()]);
  expect(one).toEqual(two);
  expect(one.steps.map((step) => step.state)).toEqual(['cancelled', 'cancelled']);
  expect(await db.owner`select active_version_id from job_plans where id=${draft.planId}`).toEqual([
    { active_version_id: null },
  ]);
  expect(
    await db.owner`select active_version_id from voice_agents where workspace_id=${f.workspace.id}`,
  ).toEqual([{ active_version_id: null }]);
});

it.each(['failures', 'admin'] as const)(
  'publishes a checked edit of a %s-paused plan with the correct state and Undo',
  async (reason) => {
    const f = await fixture();
    const created = await json<AutomationStatus>(
      f.browser('/v1/automations/prepare', {
        intent: 'create',
        idempotencyKey: randomUUID(),
        candidate: { kind: 'shared', version },
      }),
      202,
    );
    const first = stepDraft(created);
    await validate(f, first);
    await db.owner`update job_plans set status='paused',paused_reason=${reason},failed_streak=5,updated_at=clock_timestamp() where id=${first.planId}`;
    const current = await json<AutomationDetail>(f.browser(`/v1/automations/plan/${first.planId}`));
    const prepared = await json<AutomationStatus>(
      f.browser('/v1/automations/prepare', {
        intent: 'edit',
        idempotencyKey: randomUUID(),
        target: { kind: 'plan', id: first.planId },
        component: { kind: 'plan' },
        expectedRevision: current.revision,
        candidate: { kind: 'shared', version: { ...version, goal: 'Repaired plan' } },
      }),
      202,
    );
    const second = stepDraft(prepared);
    const next = await f.jobs.claimValidation(f.workspace.id);
    if (!next) throw new Error('Missing candidate');
    const checked = await compileCandidate(f, next);
    await Promise.all(
      [0, 1].map(() =>
        f.jobs.recordValidation(
          f.workspace.id,
          next.plan_id,
          next.id,
          checked,
          next.validation.attempt,
        ),
      ),
    );
    const state = () =>
      db.owner`select active_version_id,status,paused_reason,failed_streak from job_plans where id=${first.planId}`;
    expect(await state()).toEqual([
      {
        active_version_id: second.versionId,
        status: reason === 'failures' ? 'active' : 'paused',
        paused_reason: reason === 'failures' ? null : reason,
        failed_streak: reason === 'failures' ? 0 : 5,
      },
    ]);
    const undo = () => f.browser(`/v1/automations/requests/${prepared.requestId}/undo`, {});
    expect((await Promise.all([undo(), undo()])).map((response) => response.status)).toEqual([
      200, 200,
    ]);
    expect(await state()).toEqual([
      {
        active_version_id: first.versionId,
        status: 'paused',
        paused_reason: reason,
        failed_streak: 5,
      },
    ]);
  },
);

it('keeps captured starts and the failure pause when a routing replacement cannot safely drain them', async () => {
  const f = await fixture();
  const candidateVersion = {
    ...version,
    grantCeiling: { ...version.grantCeiling, triggerMember: { userId: f.admin.userId } },
  };
  const prepared = await json<AutomationStatus>(
    f.browser('/v1/automations/prepare', {
      intent: 'create',
      idempotencyKey: randomUUID(),
      candidate: {
        kind: 'shared',
        version: candidateVersion,
        triggers: [{ mode: 'start', source: { kind: 'schedule', cron: '0 8 * * *' } }],
      },
    }),
    202,
  );
  const first = stepDraft(prepared);
  await validate(f, first);
  await db.owner`update job_plans set status='paused',paused_reason='failures',failed_streak=5,updated_at=clock_timestamp() where id=${first.planId}`;
  await db.owner`insert into job_trigger_occurrences(workspace_id,plan_id,version_id,trigger_id,focus_record_id,key_mode,cause,cause_depth)
    select workspace_id,plan_id,${first.versionId},id,${f.record},'occurrence','[]',0 from job_triggers
    where plan_id=${first.planId} and status='enabled'`;
  const plan = await json<AutomationDetail>(f.browser(`/v1/automations/plan/${first.planId}`));
  const edit = await json<AutomationStatus>(
    f.browser('/v1/automations/prepare', {
      intent: 'edit',
      idempotencyKey: randomUUID(),
      target: { kind: 'plan', id: first.planId },
      component: { kind: 'plan' },
      expectedRevision: plan.revision,
      candidate: { kind: 'shared', version: candidateVersion },
      routing: {
        kind: 'replace',
        pending: 'drain',
        triggers: [{ mode: 'start', source: { kind: 'schedule', cron: '0 9 * * *' } }],
      },
    }),
    202,
  );
  const draft = stepDraft(edit);
  await validate(f, draft);
  const reviewed = await review(f, draft);
  const result = await json<{ error: { code: string; message: string } }>(
    f.browser(`/v1/job-drafts/${draft.draftId}/publish`, {
      allowAccess: reviewed.version.consent?.bindingDigest,
    }),
    409,
  );
  expect(result.error).toMatchObject({
    code: 'job_routing_work_pending',
    message: expect.stringContaining('cannot drain while the plan is paused'),
  });
  expect(
    await db.owner`select active_version_id,status,paused_reason from job_plans where id=${first.planId}`,
  ).toEqual([{ active_version_id: first.versionId, status: 'paused', paused_reason: 'failures' }]);
  expect(
    await db.owner`select routed_at from job_trigger_occurrences where plan_id=${first.planId}`,
  ).toEqual([{ routed_at: null }]);
});
