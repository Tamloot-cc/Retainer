import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import type { ExtensionManifest, Invocation } from '@retainer/extension';
import { executeGmail } from '@retainer/runner/gmail';
import { GMAIL, gmailManifest } from '@retainer/runner/gmail-contract';
import { checkJobPlan, executeJobPlan } from '@retainer/runner/job';
import { executeTreg } from '@retainer/runner/treg';
import { tregManifest } from '@retainer/runner/treg-contract';
import {
  GOOGLE_CALENDAR_REGISTRATION_ID,
  type InputSchema,
  JOB_RUNTIME_PREFIX,
  JOB_SDK_VERSION,
  type JobAccountBinding,
  type JobEffectRequest,
  type JobInvocation,
  jobReportSchema,
} from '@retainer/shared';
import { generateKeyPair } from 'jose';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { executeGoogleCalendar } from '../../../runner/src/google-calendar.js';
import { googleCalendarManifest } from '../../../runner/src/google-calendar-contract.js';
import { jobModelWorker } from '../../src/agents/model-actions.js';
import { jobToolGrant } from '../../src/agents/tool-contracts.js';
import { createJobsApi } from '../../src/api/routes/jobs-service.js';
import { createApiKey } from '../../src/auth/keys.js';
import type { Caller } from '../../src/caller.js';
import { RUNTIME_ROLE, type Sql } from '../../src/db/client.js';
import { inWorkspace } from '../../src/db/tx.js';
import { createExtensionControlApp } from '../../src/extension-control/app.js';
import { type ClaimedJob, ExtensionQueue } from '../../src/extension-runtime/queue.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { installedTools } from '../../src/extensions/tools.js';
import { requestHash } from '../../src/idempotency.js';
import {
  claimJobThread,
  resolveJobAction,
  submitJobAction,
} from '../../src/job-runtime/actions.js';
import { routeJobDelivery } from '../../src/job-runtime/delivery.js';
import { JobEngine } from '../../src/job-runtime/engine.js';
import {
  checkFamilyTool,
  familyScope,
  restrictFamily,
} from '../../src/job-runtime/family-fence.js';
import type { ClaimedJobRun } from '../../src/job-runtime/types.js';
import { JobActionBroker } from '../../src/jobs/action-broker.js';
import { enqueueJobAgent, jobAgentTool, jobAgentWorker } from '../../src/jobs/agent-bridge.js';
import { jobCapabilities } from '../../src/jobs/capabilities.js';
import { jobSdkDescription } from '../../src/jobs/check.js';
import { jobExtensionTools } from '../../src/jobs/extension-tools.js';
import { jobGmailActions } from '../../src/jobs/gmail-actions.js';
import { reserveModelAction } from '../../src/jobs/model-actions.js';
import { processJobPreview } from '../../src/jobs/previews.js';
import { jobRecordActions } from '../../src/jobs/record-actions.js';
import { Jobs } from '../../src/jobs/service.js';
import { logEventFor } from '../../src/memory/service.js';
import { createModelProxy } from '../../src/model/proxy.js';
import { getAutomationOverview } from '../../src/reads/automation-overview.js';
import { createRecord, patchRecord, withWrite } from '../../src/records/service.js';
import { getSchema } from '../../src/schema/compiled.js';
import { runSchemaChange } from '../../src/schema-engine/engine.js';
import { appendGmailMessage } from '../../src/sources/gmail.js';
import { applyTemplate, seedWorkspace } from '../../src/templates/apply.js';
import { ExecutionRegistry, ExtensionExecutor } from '../../src/worker/extensions.js';
import { startTestApp } from '../helpers/app.js';
import { holdLock, lockWaiters, useTestDatabase } from '../helpers/db.js';
import { extensionFixture } from '../helpers/extensions.js';
import { gmailBindingPlan } from '../helpers/gmail-evidence.js';
import { type Received, testRunTokens } from '../helpers/model.js';

const db = useTestDatabase();
const inputSchema = { type: 'object', additionalProperties: false, properties: {} } as const;
const origin = 'https://retainer.invalid';

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('fixture row missing');
  return value;
}

/** An admin of a new workspace, or a member with `role` of an existing one. */
async function member(join?: { workspaceId: string; role: 'editor' }) {
  const workspaceId = join?.workspaceId ?? randomUUID();
  const role = join?.role ?? 'admin';
  const userId = randomUUID();
  const sessionToken = randomUUID();
  const [existing] = join
    ? await db.owner<{ organization_id: string }[]>`
      select organization_id from workspaces where id=${workspaceId}`
    : [];
  const organizationId = existing?.organization_id ?? randomUUID();
  if (!join) {
    await db.owner`insert into organizations(id,name) values(${organizationId},'Jobs runtime')`;
    await db.owner`insert into workspaces(id,organization_id,slug,name)
      values(${workspaceId},${organizationId},${workspaceId},'Jobs runtime')`;
  }
  await db.owner`insert into users(id,name,email) values(${userId},'Operator',${`${userId}@example.test`})`;
  await db.owner`insert into organization_members(organization_id,user_id,role)
    values(${organizationId},${userId},'member')`;
  await db.owner`insert into workspace_members(organization_id,workspace_id,user_id,role)
    values(${organizationId},${workspaceId},${userId},${role})`;
  await db.owner`insert into sessions(token,user_id,expires_at)
    values(${sessionToken},${userId},now()+interval '1 hour')`;
  return {
    workspaceId,
    userId,
    actor: { type: 'user', id: userId },
    scopes: role === 'admin' ? ['read', 'write', 'admin'] : ['read', 'write'],
    person: { id: userId, name: 'Operator', check: { kind: 'session', token: sessionToken } },
  } satisfies Caller;
}

it('executes a checked plan and settles its typed model answer through the real lease and ledger', async () => {
  const owner = await member();
  const { workspaceId } = owner;
  const sql = db.connect({ role: RUNTIME_ROLE });
  const jobs = new Jobs(sql, { approvalSecret: 'job-runtime-test-approval-secret' });
  const engine = new JobEngine(sql, 'job-runtime-test-ending-secret');
  const { privateKey, publicKey } = await generateKeyPair('EdDSA');
  const tokens = new RunTokens({
    issuer: origin,
    keyId: 'test',
    signingKey: privateKey,
    verificationKey: publicKey,
  });
  const source = `
    export async function main({ retainer, deliveries }: JobContext): Promise<JobReport> {
      const notes = deliveries.flatMap((delivery) => delivery.kind === 'note' ? [delivery.payload.text] : []);
      if (notes.length !== 30 || notes.some((note, index) => note !== 'Note ' + index))
        throw Error('incomplete or unordered deliveries');
      const answer = await retainer.model({ scope: 'batch', step: 'summarize', item: deliveries[0].id }, {
        instructions: 'Summarize the task.',
        output: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
      });
      if (answer.status !== 'done') throw Error('summary unavailable');
      return { ending: { kind: 'finish', outcome: answer.result.summary }, notes: {}, log: 'Summarized', changed: true };
    }
  `;
  const { artifact } = await checkJobPlan(
    source,
    {
      input: inputSchema,
      model: true,
      objects: [],
      tools: [],
    },
    AbortSignal.timeout(10_000),
  );
  const checked = required(artifact);
  const plan = required(await jobs.createPlan(owner, 'one_off'));
  const version = required(
    await jobs.createVersion(owner, plan.id, {
      name: 'Summarize',
      goal: 'Summarize',
      completionCriteria: 'A typed summary is recorded',
      source,
      inputSchema,
      grantCeiling: { records: [], model: true, tools: [] },
      limits: { maxRuns: 3, maxDays: 1, maxSends: 0 },
      intentSteps: { summarize: { scope: 'batch', operation: 'model.generate' } },
    }),
  );
  await jobs.recordValidation(workspaceId, plan.id, version.id, {
    status: 'valid',
    sourceDigest: version.source_digest,
    sdkVersion: version.sdk_version,
    artifact: checked,
  });
  const input = { expectedVersionId: version.id, input: {} };
  const prepared = await jobs.prepareStart(owner, plan.id, input);
  const accepted = await jobs.start(
    owner,
    plan.id,
    { ...input, approvalProof: prepared.approvalProof },
    'start',
  );
  const jobId = required(accepted.jobId);
  for (let index = 0; index < 30; index++) {
    await jobs.note(owner, jobId, `Note ${index}`, `note-${index}`);
  }
  const claim = required(await engine.claim(workspaceId, jobId));
  const { lease } = claim;
  const effectsUntil = required(claim.run.effects_until);
  const invocation: JobInvocation = {
    kind: 'job_plan',
    protocolVersion: 1,
    releaseDigest: 'a'.repeat(64),
    jobId,
    runId: lease.runId,
    attempt: claim.run.attempt,
    apiOrigin: origin,
    runToken: await tokens.issueJob(lease, effectsUntil),
    deadline: effectsUntil.toISOString(),
    artifact: checked,
  };
  const denyTool = async () => {
    throw new Error('fixture has no extension tools');
  };
  const broker = new JobActionBroker({
    sql,
    engine,
    tool: { enqueue: denyTool, retry: denyTool },
    model: { enqueue: reserveModelAction },
    recordWrite: jobRecordActions(sql),
  });
  const app = createExtensionControlApp({ sql, runTokens: tokens, jobRuntime: broker });
  expect((await app.request(`${JOB_RUNTIME_PREFIX}run`)).status).toBe(401);
  const stop = new AbortController();
  let providerCalls = 0;
  const record = vi.fn(async () => {});
  const trace = vi.fn(async () => {});
  const proxy = createModelProxy({
    tokens,
    apiKey: 'fixture-provider-key',
    upstream: 'https://anthropic.invalid',
    record,
    trace,
    fetch: async (url, options) => {
      providerCalls++;
      expect(String(url)).toBe('https://anthropic.invalid/v1/messages');
      expect(new Headers(options?.headers).get('x-api-key')).toBe('fixture-provider-key');
      expect(await new Response(options?.body).json()).toMatchObject({
        system: [{ type: 'text', cache_control: { type: 'ephemeral' } }],
      });
      return Response.json({
        model: 'fixture-model',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify({ summary: 'Task finished' }) }],
        usage: { input_tokens: 8, output_tokens: 4 },
      });
    },
  });
  const drive = jobModelWorker({
    sql,
    tokens,
    origin: new URL('https://model.invalid'),
    model: 'fixture-model',
    dailyLimit: 5,
    transport: async (url, options) => {
      const token = required(new Headers(options?.headers).get('x-api-key'));
      expect(await tokens.verifyModel(token)).toMatchObject({
        kind: 'job',
        jobId,
        runId: lease.runId,
      });
      const request = new Request(url, options);
      return proxy(request, new URL(request.url).pathname);
    },
  });
  const worker = drive(modelRun(claim), stop.signal);
  try {
    const sandboxFetch: typeof fetch = async (url, options) =>
      app.request(new Request(String(url), options));
    const execution = await executeJobPlan(invocation, AbortSignal.timeout(15_000), sandboxFetch);
    expect(execution).toMatchObject({
      status: 'succeeded',
      output: { report: { ending: { kind: 'finish', outcome: 'Task finished' } } },
    });
    const { report: usable } = z.object({ report: jobReportSchema }).parse(execution.output);
    await expect(engine.settle(lease, usable)).resolves.toMatchObject({ state: 'done' });
    expect(providerCalls).toBe(1);
    expect(record).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        kind: 'job',
        jobId,
        runId: lease.runId,
      }),
      expect.objectContaining({ inputTokens: 8, outputTokens: 4 }),
    );
    expect(trace).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        kind: 'job',
        jobId,
        runId: lease.runId,
      }),
      expect.objectContaining({ outcome: 'completed' }),
    );
    expect(
      await inWorkspace(
        sql,
        workspaceId,
        (tx) => tx`select status,result from job_actions where job_id=${jobId}`,
      ),
    ).toEqual([{ status: 'done', result: { summary: 'Task finished' } }]);
    expect(
      (
        await app.request(`${JOB_RUNTIME_PREFIX}run`, {
          headers: { authorization: `Bearer ${invocation.runToken}` },
        })
      ).status,
    ).toBe(409);
  } finally {
    stop.abort();
    await worker;
  }
});

function modelRun(claim: ClaimedJobRun) {
  return {
    lease: claim.lease,
    attempt: claim.run.attempt,
    effectsUntil: required(claim.run.effects_until),
  };
}

it('runs a short scoped agent visit on selected input and reuses its durable answer', async () => {
  const owner = await member();
  const { workspaceId } = owner;
  const sql = db.connect({ role: RUNTIME_ROLE });
  const jobs = new Jobs(sql, { approvalSecret: 'job-runtime-test-approval-secret' });
  const engine = new JobEngine(sql, 'job-runtime-test-ending-secret');
  const { privateKey, publicKey } = await generateKeyPair('EdDSA');
  const tokens = new RunTokens({
    issuer: origin,
    keyId: 'test',
    signingKey: privateKey,
    verificationKey: publicKey,
  });
  const unavailable = async () => {
    throw new Error('this job has no approved extension tools');
  };
  const broker = new JobActionBroker({
    sql,
    engine,
    tool: { enqueue: unavailable, retry: unavailable },
    agent: { enqueue: enqueueJobAgent },
    recordWrite: jobRecordActions(sql),
  });
  const runtimeSecret = 'job-agent-fixture-runtime-secret';
  const app = startTestApp(db, {
    runTokens: tokens,
    jobRuntime: Object.assign(broker, { agentTool: jobAgentTool(sql, broker) }),
    agent: { runtimeSecret },
  });
  const visitInput = {
    ...inputSchema,
    properties: { contact: { type: 'string' } },
    required: ['contact'],
  } satisfies InputSchema;
  const confirmation = 'Dana confirmed she can attend Friday.';
  const playbook = 'א'.repeat(200_000);
  const source = `
    export async function main({ job, deliveries, retainer }: JobContext): Promise<JobReport> {
      const note = deliveries.at(-1);
      if (note?.kind !== 'note') throw Error('claimed note unavailable');
      const agent = await retainer.agent({ scope: 'batch', step: 'followUp', item: 'primary' }, {
        instructions: ${JSON.stringify(playbook)},
        includeRunContext: false,
        input: { contact: job.input.contact, confirmation: note.payload.text.slice(0, ${confirmation.length}) },
      });
      if (agent.status !== 'done') throw Error('agent unavailable');
      return agent.result;
    }
  `;
  const { artifact } = await checkJobPlan(
    source,
    {
      input: visitInput,
      objects: [],
      tools: [],
      model: false,
      agent: true,
    },
    AbortSignal.timeout(10_000),
  );
  const checked = required(artifact);
  const plan = required(await jobs.createPlan(owner, 'one_off'));
  const version = required(
    await jobs.createVersion(owner, plan.id, {
      name: 'Follow up with Dana',
      goal: 'Follow up with Dana',
      completionCriteria: 'Dana has confirmed',
      source,
      inputSchema: visitInput,
      grantCeiling: { records: [], model: true, tools: [] },
      limits: { maxRuns: 3, maxDays: 1, maxSends: 0, runSeconds: 9 },
      intentSteps: { followUp: { scope: 'batch', operation: 'agent.turn' } },
    }),
  );
  await jobs.recordValidation(workspaceId, plan.id, version.id, {
    status: 'valid',
    sourceDigest: version.source_digest,
    sdkVersion: version.sdk_version,
    artifact: checked,
  });
  const input = { expectedVersionId: version.id, input: { contact: 'Dana' } };
  const { approvalProof } = await jobs.prepareStart(owner, plan.id, input);
  const jobId = required(
    (await jobs.start(owner, plan.id, { ...input, approvalProof }, 'start')).jobId,
  );
  for (let index = 0; index < 18; index++) {
    const note = index === 17 ? confirmation : `Accepted note ${index}.`;
    await jobs.note(owner, jobId, note.padEnd(4000, 'x'), `visit-note-${index}`);
  }
  let polls = 0;
  const execute = async (claim: ClaimedJobRun, signal = AbortSignal.timeout(10_000)) => {
    const effectsUntil = required(claim.run.effects_until);
    const invocation: JobInvocation = {
      kind: 'job_plan',
      protocolVersion: 1,
      releaseDigest: 'a'.repeat(64),
      jobId,
      runId: claim.lease.runId,
      attempt: claim.run.attempt,
      apiOrigin: origin,
      deadline: effectsUntil.toISOString(),
      artifact: checked,
      runToken: await tokens.issueJob(claim.lease, effectsUntil),
    };
    return executeJobPlan(invocation, signal, (url, init) => {
      if (init?.method === 'GET' && String(url).includes('/effects/')) polls++;
      return app.inProcessFetch(url, init);
    });
  };
  let deliveries = 0;
  let markFirstTurn!: (turn: { url: string; key: string }) => void;
  const firstTurn = new Promise<{ url: string; key: string }>((resolve) => {
    markFirstTurn = resolve;
  });
  const step = {
    stepId: 'job-agent-fixture-step',
    usage: { input: 12, output: 2, cacheRead: 0, cacheWrite: 0 },
    webSearches: 0,
    toolCalls: 1,
  };
  const output = {
    ending: { kind: 'finish', outcome: 'Confirmed' },
    notes: { confirmed: true },
    log: 'Dana confirmed',
    changed: true,
  };
  const drive = jobAgentWorker({
    sql,
    catalog: new ExtensionCatalog().runtime,
    context: (lease) => broker.context(lease),
    driver: {
      deliverCustomer: unavailable,
      async deliver({ sessionId, jobToken }) {
        deliveries++;
        const url = `/v1/agent/runtime/sessions/${sessionId}`;
        const claim = await app.request(`${url}/claim`, {
          key: runtimeSecret,
          body: { job: jobToken },
        });
        expect(claim.status, JSON.stringify(claim.body)).toBe(200);
        const [session] = await db.owner<
          { system_blocks: string[] }[]
        >`select system_blocks from agent_sessions where id=${sessionId}`;
        expect(session?.system_blocks.join('\n')).toContain(playbook);
        // A visit's tools report success in their own shape, not with `done`.
        expect(session?.system_blocks[0]).toContain('ok: true');
        const message = String(claim.body.task.firstMessage);
        expect(JSON.parse(required(message.match(/<input>\n([\s\S]+)\n<\/input>/)?.[1]))).toEqual({
          context: null,
          input: { contact: 'Dana', confirmation },
        });
        expect(claim.body.session.tools.map(({ name }: { name: string }) => name)).toEqual([
          'job_history',
        ]);
        const key = claim.body.turnToken;
        const budget = await app.request(`${url}/report`, { key, body: step });
        expect(budget.body).toMatchObject({ action: 'continue' });
        const history = await app.request(`${url}/tools/job_history`, {
          key,
          body: { toolCallId: 'fixture-history', input: {} },
        });
        expect(history.body).toMatchObject({
          ok: true,
          output: { items: [{ operation: 'agent.turn', status: 'pending' }] },
        });
        const invalid = await app.request(`${url}/tools/job_history`, {
          key,
          body: { toolCallId: 'invalid-history', input: { cursor: 'wrong-format' } },
        });
        expect(invalid.body).toMatchObject({ ok: false, error: { code: 'invalid_job_request' } });
        const denied = await app.request(`${url}/tools/gmail_send_email`, {
          key,
          body: { toolCallId: 'fixture-denied', input: { slot: '0' } },
        });
        expect(denied.body).toMatchObject({ ok: false, error: { code: 'tool_not_available' } });
        if (deliveries === 1) {
          markFirstTurn({ url, key });
          return;
        }
        // A run this short polls faster: at the usual pace, eight polls outlast it.
        const seen = polls;
        await vi.waitFor(() => expect(polls - seen).toBeGreaterThanOrEqual(8), 9_000);
        const { notes, ...report } = output;
        const close = await app.request(`${url}/close`, {
          key,
          body: {
            status: 'completed',
            durationMs: 1,
            answer: { ...report, notesJson: JSON.stringify(notes) },
          },
        });
        expect(close.status, JSON.stringify(close.body)).toBe(200);
      },
    },
  });
  const claim = required(await engine.claim(workspaceId, jobId));
  expect(Buffer.byteLength(JSON.stringify(claim.deliveries))).toBeGreaterThan(65_536);
  expect(required(claim.run.effects_until).getTime() - claim.run.claimed_at.getTime()).toBe(9000);
  const firstAbort = new AbortController();
  let firstWorker: Promise<void> | undefined;
  const firstRun = execute(
    claim,
    AbortSignal.any([firstAbort.signal, AbortSignal.timeout(10_000)]),
  );
  const first = await (async () => {
    await vi.waitFor(async () => {
      expect(
        await db.owner`select id from job_actions where job_id=${jobId}
        and dispatch_state='reserved'`,
      ).toHaveLength(1);
    });
    await drive({ ...modelRun(claim), effectsUntil: new Date(0) }, firstAbort.signal);
    expect(
      await db.owner`select session_id from agent_tasks where job_run_id=${claim.run.id}`,
    ).toEqual([]);
    expect(deliveries).toBe(0);
    firstWorker = drive(modelRun(claim), firstAbort.signal);
    return Promise.race([
      firstTurn,
      firstRun.then(() => {
        throw new Error('sandbox ended before the agent claimed');
      }),
    ]);
  })().finally(async () => {
    firstAbort.abort();
    await Promise.all([firstWorker, firstRun]);
  });
  await engine.fail(claim.lease, 'execution_unavailable');
  const restarted = required(await engine.claim(workspaceId, jobId));
  expect(restarted.lease.runId).toBe(claim.lease.runId);
  expect(restarted.lease.fence).not.toBe(claim.lease.fence);
  const fencedTool = await app.request(`${first.url}/tools/job_history`, {
    key: first.key,
    body: { toolCallId: 'stale-tool', input: {} },
  });
  expect(fencedTool.status).toBe(409);
  expect(fencedTool.body).toMatchObject({ code: 'turn_cancelled' });
  expect(
    (await app.request(`${first.url}/report`, { key: first.key, body: step })).body,
  ).toMatchObject({ action: 'stop', reason: 'cancelled' });
  await app.request(`${first.url}/close`, {
    key: first.key,
    body: {
      status: 'completed',
      durationMs: 1,
      answer: {
        ending: { kind: 'finish', outcome: 'Stale' },
        notesJson: '{}',
        log: '',
        changed: true,
      },
    },
  });
  const stop = new AbortController();
  const worker = drive(modelRun(restarted), stop.signal);
  try {
    await expect(execute(restarted)).resolves.toMatchObject({
      status: 'succeeded',
      output: { report: output },
    });
  } finally {
    stop.abort();
    await worker;
  }
  await engine.fail(restarted.lease, 'execution_unavailable');
  const recovered = required(await engine.claim(workspaceId, jobId));
  const next = await execute(recovered);
  expect(next).toMatchObject({ status: 'succeeded', output: { report: output } });
  const { report } = z.object({ report: jobReportSchema }).parse(next.output);
  await expect(engine.settle(recovered.lease, report)).resolves.toMatchObject({ state: 'done' });
  expect(deliveries).toBe(2);
  expect(await db.owner`select kind,status,result from job_actions where job_id=${jobId}`).toEqual([
    { kind: 'agent_call', status: 'done', result: output },
  ]);
}, 25_000);

function gmailJobCatalog() {
  const manifest = gmailManifest({
    packageDigest: 'a'.repeat(64),
    handlerDigest: 'b'.repeat(64),
    runtimeContract: 1,
  });
  const catalog = new ExtensionCatalog([
    { manifest, actorCeiling: 'integration', runtimeEnabled: true },
  ]);
  return catalog;
}

async function connectGmailFixture(
  owner: Awaited<ReturnType<typeof member>>,
  catalog: ExtensionCatalog,
  sql: Sql,
) {
  const { workspaceId, userId } = owner;
  const release = required(catalog.list()[0]);
  const installationId = randomUUID();
  const connectionId = randomUUID();
  await db.owner`insert into extension_installations(id,workspace_id,registration_id,version,release_digest,state,connection_health,
    granted_actor,granted_scopes,created_by) values(${installationId},${workspaceId},${GMAIL.registration},${release.manifest.version},
    ${release.digest},'active','ok','agent','["read","write"]',${db.owner.json(owner.actor)})`;
  await db.owner`insert into extension_connections(id,workspace_id,installation_id,owner,owner_id,state,health,settings)
    values(${connectionId},${workspaceId},${installationId},${db.owner.json(owner.actor)},${userId},'active','ok',${db.owner.json(
      {
        gmailCompose: true,
        gmailConnectionId: 'ca_fixture',
        gmailComposioUserId: `retainer-gmail-${'a'.repeat(64)}`,
        gmailAddress: 'operator@example.test',
      },
    )})`;
  const tool = required(
    await inWorkspace(sql, workspaceId, async (tx) =>
      (await installedTools(tx, catalog.runtime)).find(({ name }) => name === 'gmail_send_email'),
    ),
  );
  const grant = {
    operation: tool.name,
    registrationId: tool.registrationId,
    functionId: tool.functionId,
    connection: tool.connection,
    model: tool.model,
    effectClass: tool.effect,
    inputDigest: requestHash(tool.inputSchema),
    outputDigest: requestHash(tool.outputSchema),
  };
  return { installationId, connectionId, grant };
}

const imaging = { name: 'Example Imaging', email: 'scans@example.com' };

async function starter(sql: Sql, owner: Awaited<ReturnType<typeof member>>) {
  await inWorkspace(sql, owner.workspaceId, async (tx) => {
    await seedWorkspace(tx, owner.workspaceId);
    await applyTemplate(tx, {
      workspaceId: owner.workspaceId,
      actor: owner.actor,
      scopes: ['admin', 'schema:write'],
      name: 'starter',
      trusted: true,
    });
  });
}

it('isolates concurrent Gmail replies by the sending assignment, even for a known outside person', async () => {
  const owner = await member();
  const { workspaceId } = owner;
  const sql = db.connect({ role: RUNTIME_ROLE });
  await starter(sql, owner);
  const catalog = gmailJobCatalog();
  const { installationId, connectionId, grant } = await connectGmailFixture(owner, catalog, sql);
  const plan = await gmailBindingPlan(sql, workspaceId, required(catalog.list()[0]).manifest);
  await db.owner`update extension_installations set bindings=${db.owner.json(plan)},bindings_revision=1 where id=${installationId}`;
  const contact = await createRecord(sql, owner, 'person', {
    name: imaging.name,
    emails: imaging.email,
  });
  const jobs = new Jobs(sql, {
    catalog: catalog.runtime,
    approvalSecret: 'job-runtime-test-approval-secret',
  });
  const engine = new JobEngine(sql, 'job-runtime-test-ending-secret');
  const broker = new JobActionBroker({
    sql,
    engine,
    tool: jobGmailActions(catalog.runtime, new ExtensionQueue(sql, catalog.runtime)),
    recordWrite: jobRecordActions(sql),
  });
  const source = `export async function main(): Promise<JobReport> {
    return { ending: { kind: 'wait' }, notes: {}, log: '', changed: false };
  }`;
  const { artifact } = await checkJobPlan(
    source,
    { input: inputSchema, objects: [], tools: [], model: false },
    AbortSignal.timeout(10000),
  );
  const shared = await jobs.createPlan(owner, 'shared');
  const objects = await inWorkspace(sql, workspaceId, (tx) => getSchema(tx, workspaceId));
  const version = await jobs.createVersion(owner, shared.id, {
    name: 'Schedule a scan',
    goal: 'Arrange a scan',
    completionCriteria: 'Scheduled',
    source,
    inputSchema,
    grantCeiling: {
      records: ['conversation', 'person'].map((name) => ({
        operation: 'records.get',
        objectTypeId: required(objects.objectsByName.get(name)).id,
      })),
      model: false,
      tools: [grant],
      fence: { family: [], outsideContacts: [imaging] },
    },
    limits: { maxDays: 1, maxRuns: 4, maxSends: 4 },
    intentSteps: { send: { scope: 'job', operation: grant.operation } },
  });
  await jobs.recordValidation(workspaceId, shared.id, version.id, {
    status: 'valid',
    sourceDigest: version.source_digest,
    sdkVersion: version.sdk_version,
    artifact: required(artifact),
  });
  await jobs.approveVersion(owner, shared.id, version.id, null);
  const write = (lease: ClaimedJobRun['lease'], to: string, cc: string[], replyTo?: string) =>
    broker.invoke(lease, {
      intent: { scope: 'job', step: 'send', item: randomUUID() },
      kind: 'tool',
      operation: grant.operation,
      input: {
        to: [{ email: to }],
        cc: cc.map((email) => ({ email })),
        subject: 'Scan',
        body: 'Any openings?',
        ...(replyTo ? { replyTo } : {}),
      },
    });
  async function start(name: string) {
    const email = `${name}@example.com`;
    const focus = await createRecord(sql, owner, 'person', { name, emails: email });
    const input = { expectedVersionId: version.id, input: {}, focusRecordId: focus.id };
    const { approvalProof } = await jobs.prepareStart(owner, shared.id, input);
    const jobId = required(
      (await jobs.start(owner, shared.id, { ...input, approvalProof }, randomUUID())).jobId,
    );
    const { lease } = required(await engine.claim(workspaceId, jobId));
    for (const attempt of [
      () => write(lease, 'other@example.com', []),
      () => write(lease, imaging.email, ['other@example.com']),
    ])
      await expect(attempt()).rejects.toMatchObject({ code: 'job_family_fence' });
    const { actionId } =
      name === 'first'
        ? await write(lease, imaging.email, [email])
        : await write(lease, email, [imaging.email]);
    // The provider has created a draft. Claim it, dispatch and record its receipt.
    const threadId = `thread-${name}`;
    await inWorkspace(sql, workspaceId, async (tx) => {
      await claimJobThread(tx, lease, actionId, {
        provider: 'gmail',
        accountId: connectionId,
        providerThreadId: threadId,
      });
      const action = await submitJobAction(tx, lease, actionId, {
        providerDraftId: `draft-${name}`,
      });
      await resolveJobAction(tx, workspaceId, actionId, required(action.dispatch_nonce), {
        status: 'done',
        providerMessageId: `sent-${name}`,
        providerThreadId: threadId,
      });
    });
    await engine.settle(lease, { ending: { kind: 'wait' }, notes: {}, log: '', changed: false });
    return { jobId, threadId };
  }
  const senders = [await start('first'), await start('second')];
  const receive = async (threadId: string, from = imaging.email, sent = false) => {
    const result = await withWrite(
      sql,
      owner,
      (tx, ctx) =>
        appendGmailMessage(
          tx,
          ctx,
          { connectionId, installationId, plan },
          {
            from: [from],
            to: sent ? [imaging.email, 'first@example.com'] : ['team@example.com'],
            sent,
            threadId,
            messageId: sent ? 'sent-first' : `answer-${threadId}`,
            occurredAt: new Date().toISOString(),
            subject: 'Scan',
            body: threadId,
          },
        ),
      { schema: 'exclusive', asPerson: false },
    );
    if (result.kind !== 'imported') throw new Error('missing reply');
    return result.messageId;
  };
  const other = await receive('unrelated');
  // Gmail carries the contact from the sent copy onto a family-only answer without a handle.
  await receive('thread-first', 'team@example.com', true);
  const familyOnly = await receive('family', 'first@example.com');
  const answers = await Promise.all([
    receive('thread-first', 'first@example.com'),
    receive('thread-second'),
  ]);
  for (const [index, { jobId, threadId }] of senders.entries()) {
    const { lease } = required(await engine.claim(workspaceId, jobId));
    const own = required(answers[index]);
    const foreign = required(answers[1 - index]);
    expect((await broker.context(lease)).deliveries).toMatchObject([
      { kind: 'reply', payload: { eventId: own } },
    ]);
    expect(
      await broker.read(lease, {
        operation: 'records.get',
        args: { object: 'person', id: contact.id },
      }),
    ).toBeNull();
    const content = (id: string) =>
      broker.read(lease, { operation: 'events.content', args: { object: 'conversation', id } });
    expect(await content(own)).toBe(threadId);
    if (index === 0) {
      expect(await content(familyOnly)).toBe('family');
      await expect(
        write(lease, 'first@example.com', [imaging.email], familyOnly),
      ).rejects.toMatchObject({
        code: 'job_family_fence',
        message: expect.stringContaining('start a new email'),
      });
    }
    for (const id of [foreign, other]) {
      expect(await content(id)).toBeNull();
      await expect(write(lease, imaging.email, [], id)).rejects.toMatchObject({
        code: 'job_family_fence',
      });
    }
    await expect(write(lease, imaging.email, ['bad@example.com'], own)).rejects.toMatchObject({
      code: 'job_family_fence',
    });
    expect(await write(lease, imaging.email, [], own)).toMatchObject({ status: 'pending' });
  }
});

it('returns a pre-submit Gmail worker failure to the agent on its next tool poll', async () => {
  const owner = await member();
  const { workspaceId } = owner;
  const catalog = gmailJobCatalog();
  const sql = db.connect({ role: RUNTIME_ROLE });
  const { grant } = await connectGmailFixture(owner, catalog, sql);
  await starter(sql, owner);
  const focus = await createRecord(sql, owner, 'person', { name: 'Example patient' });
  const jobs = new Jobs(sql, {
    catalog: catalog.runtime,
    approvalSecret: 'job-runtime-test-approval-secret',
  });
  const engine = new JobEngine(sql);
  const queue = new ExtensionQueue(sql, catalog.runtime);
  const broker = new JobActionBroker({
    sql,
    engine,
    tool: jobGmailActions(catalog.runtime, queue),
    agent: { enqueue: enqueueJobAgent },
    recordWrite: jobRecordActions(sql),
  });
  const runtimeSecret = 'job-agent-fixture-runtime-secret';
  const app = startTestApp(db, {
    jobRuntime: Object.assign(broker, { agentTool: jobAgentTool(sql, broker) }),
    agent: { runtimeSecret },
  });

  const source = `export async function main(): Promise<JobReport> {
    return { ending: { kind: 'finish', outcome: 'Done' }, notes: {}, log: '', changed: false };
  }`;
  const { artifact } = await checkJobPlan(
    source,
    { input: inputSchema, objects: [], tools: [], model: false, agent: true },
    AbortSignal.timeout(10_000),
  );
  const plan = await jobs.createPlan(owner, 'one_off');
  const version = await jobs.createVersion(owner, plan.id, {
    name: 'Send a follow-up',
    goal: 'Send a follow-up',
    completionCriteria: 'Mail accepted',
    source,
    inputSchema,
    grantCeiling: {
      records: [],
      model: true,
      tools: [grant],
      fence: { family: [], outsideContacts: [imaging] },
    },
    limits: { maxRuns: 2, maxDays: 1, maxSends: 1 },
    intentSteps: {
      followUp: { scope: 'batch', operation: 'agent.turn' },
      send: { scope: 'job', operation: grant.operation },
    },
  });
  await jobs.recordValidation(workspaceId, plan.id, version.id, {
    status: 'valid',
    sourceDigest: version.source_digest,
    sdkVersion: version.sdk_version,
    artifact: required(artifact),
  });
  const input = { expectedVersionId: version.id, input: {}, focusRecordId: focus.id };
  const { approvalProof } = await jobs.prepareStart(owner, plan.id, input);
  const jobId = required(
    (await jobs.start(owner, plan.id, { ...input, approvalProof }, 'start')).jobId,
  );
  const claim = required(await engine.claim(workspaceId, jobId));
  await broker.invoke(claim.lease, {
    intent: { scope: 'batch', step: 'followUp', item: 'primary' },
    kind: 'agent_call',
    operation: 'agent.turn',
    input: {
      instructions: 'Send the follow-up using the approved slot.',
      slots: [{ scope: 'job', step: 'send', item: 'follow-up' }],
    },
  });
  const stop = new AbortController();
  let onDelivery!: (task: { sessionId: string; jobToken: string }) => void;
  const delivery = new Promise<{ sessionId: string; jobToken: string }>((resolve) => {
    onDelivery = resolve;
  });
  const drive = jobAgentWorker({
    sql,
    catalog: catalog.runtime,
    context: (lease) => broker.context(lease),
    driver: {
      async deliver(task) {
        onDelivery(task);
      },
      async deliverCustomer() {
        throw new Error('unexpected customer task');
      },
    },
  });
  const worker = drive(modelRun(claim), stop.signal);
  try {
    const { sessionId, jobToken } = await Promise.race([
      delivery,
      worker.then(() => {
        throw new Error('agent worker stopped before delivering the task');
      }),
    ]);
    await db.owner.begin(async (tx) => {
      const [task] = await tx<{ lease_until: Date }[]>`
        select lease_until from agent_tasks where session_id=${sessionId} for update`;
      await tx`update agent_tasks set lease_until=now()-interval '1 second'
        where session_id=${sessionId}`;
      expect(await tx`select * from retainer_agent_tasks_due(1)`).toEqual([]);
      await tx`update agent_tasks set lease_until=${required(task).lease_until}
        where session_id=${sessionId}`;
    });
    const url = `/v1/agent/runtime/sessions/${sessionId}`;
    const turn = await app.request(`${url}/claim`, { key: runtimeSecret, body: { job: jobToken } });
    expect(turn.status, JSON.stringify(turn.body)).toBe(200);
    expect(turn.body.task.firstMessage).toContain('"deliveries": [');
    expect(turn.body.task.firstMessage).toContain(imaging.name);
    expect(turn.body.task.firstMessage).toContain(imaging.email);
    const call = () =>
      app.request(`${url}/tools/${grant.operation}`, {
        key: turn.body.turnToken,
        body: {
          toolCallId: 'send-follow-up',
          input: {
            slot: '0',
            input: { to: [{ email: imaging.email }], subject: 'Follow-up', body: 'Hello.' },
          },
        },
      });
    expect((await call()).body).toEqual({ pending: true });
    const [action] = await db.owner<{ extension_job_id: string; dispatch_nonce: string | null }[]>`
      select extension_job_id,dispatch_nonce from job_actions
      where job_id=${jobId} and kind='tool' and dispatch_state='reserved'`;
    expect(required(action).dispatch_nonce).toBeNull();
    const gmailRun = required(
      await queue.claim(workspaceId, required(action).extension_job_id, 'gmail-agent-test'),
    );
    // Draft creation fails before the Gmail worker receives a send nonce.
    await queue.complete(gmailRun, { status: 'failed', code: 'provider_invalid_request' });

    expect((await call()).body).toMatchObject({
      ok: false,
      error: { code: 'provider_invalid_request' },
    });
    expect(
      await db.owner`
      select status,dispatch_nonce,error_code from job_actions where job_id=${jobId} and kind='tool'`,
    ).toEqual([{ status: 'failed', dispatch_nonce: null, error_code: 'provider_invalid_request' }]);
  } finally {
    stop.abort();
    await worker;
  }
});

it('claims the Gmail thread before sending and keeps a provider acknowledgment after Stop', async () => {
  const owner = await member();
  const { workspaceId } = owner;
  const catalog = gmailJobCatalog();
  const release = required(catalog.list()[0]);
  const { privateKey, publicKey } = await generateKeyPair('EdDSA');
  const tokens = new RunTokens({
    issuer: origin,
    keyId: 'test',
    signingKey: privateKey,
    verificationKey: publicKey,
  });
  const app = startTestApp(db, {
    runTokens: tokens,
    extensionCatalog: catalog,
    extensionActivation: new Set([release.digest]),
  });
  const { sql } = app;
  const jobs = new Jobs(sql, {
    catalog: catalog.runtime,
    approvalSecret: 'job-runtime-test-approval-secret',
  });
  const engine = new JobEngine(sql);
  const { installationId, grant } = await connectGmailFixture(owner, catalog, sql);
  const source = `export async function main(): Promise<JobReport> {
    return { ending: { kind: 'finish', outcome: 'Done' }, notes: {}, log: '', changed: false };
  }`;
  const compiled = required(
    (
      await checkJobPlan(
        source,
        { objects: [], tools: [], input: inputSchema, model: false },
        AbortSignal.timeout(10_000),
      )
    ).artifact,
  );
  const plan = required(await jobs.createPlan(owner, 'one_off'));
  const version = required(
    await jobs.createVersion(owner, plan.id, {
      name: 'Mail the summary',
      goal: 'Mail the summary',
      completionCriteria: 'Mail accepted',
      source,
      inputSchema,
      grantCeiling: {
        records: [],
        model: false,
        tools: [grant],
      },
      limits: { maxRuns: 1, maxDays: 1, maxSends: 1 },
      intentSteps: { send: { scope: 'job', operation: grant.operation } },
    }),
  );
  await jobs.recordValidation(workspaceId, plan.id, version.id, {
    status: 'valid',
    sourceDigest: version.source_digest,
    sdkVersion: version.sdk_version,
    artifact: compiled,
  });
  const input = { expectedVersionId: version.id, input: {} };
  const { approvalProof } = await jobs.prepareStart(owner, plan.id, input);
  const jobId = required(
    (await jobs.start(owner, plan.id, { ...input, approvalProof }, 'start')).jobId,
  );
  const { lease } = required(await engine.claim(workspaceId, jobId));
  const queue = new ExtensionQueue(sql, catalog.runtime);
  const broker = new JobActionBroker({
    sql,
    engine,
    tool: jobGmailActions(catalog.runtime, queue),
    recordWrite: jobRecordActions(sql),
  });
  const request: JobEffectRequest = {
    intent: { scope: 'job', step: 'send', item: 'summary' },
    kind: 'tool',
    operation: grant.operation,
    input: { to: [{ email: 'dana@example.test' }], subject: 'Summary', body: 'The task is done.' },
  };
  const action = await broker.invoke(lease, request);
  expect(action.status).toBe('pending');
  const [ledger] = await db.owner<
    { extension_job_id: string }[]
  >`select extension_job_id from job_actions where id=${action.actionId}`;
  const leased = required(
    await queue.claim(workspaceId, required(ledger).extension_job_id, 'gmail-job-test'),
  );
  const runToken = await tokens.issue(sql, leased, GMAIL.registration, leased.scopes);
  const inv: Invocation = {
    protocolVersion: 1,
    runId: leased.jobId,
    installationId,
    attempt: leased.attempt,
    functionId: leased.functionId,
    apiOrigin: origin,
    runToken,
    deadline: leased.deadline.toISOString(),
    input: leased.input as Invocation['input'],
    releaseDigest: leased.releaseDigest,
  };
  let sends = 0;
  vi.stubEnv('COMPOSIO_API_KEY', 'stubbed-job-gmail-key');
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    expect(new URL(url).origin).toBe('https://backend.composio.dev');
    const proxy = JSON.parse(String(init.body));
    expect(proxy.connected_account_id).toBe('ca_fixture');
    const endpoint = new URL(proxy.endpoint).pathname;
    if (endpoint.endsWith('/drafts'))
      return Response.json({
        status: 200,
        data: { id: 'draft-test', message: { id: 'draft-message', threadId: 'thread-one' } },
      });
    expect(endpoint.endsWith('/drafts/send')).toBe(true);
    sends++;
    const [before] =
      await db.owner`select dispatch_state,provider_thread_id from job_actions where id=${action.actionId}`;
    expect(before).toMatchObject({ dispatch_state: 'submitted', provider_thread_id: 'thread-one' });
    await jobs.stop(owner, jobId);
    return Response.json({ status: 200, data: { id: 'message-one', threadId: 'thread-one' } });
  });
  try {
    const result = await executeGmail(inv, AbortSignal.timeout(10_000), async (url, options) =>
      app.inProcessFetch(url, options),
    );
    expect(result.status).toBe('succeeded');
    expect(sends).toBe(1);
    expect(
      await db.owner`select status,provider_message_id from job_actions where id=${action.actionId}`,
    ).toEqual([{ status: 'done', provider_message_id: 'message-one' }]);
    await expect(broker.poll(lease, action.actionId)).rejects.toMatchObject({
      code: 'stale_lease',
    });
    await expect(jobs.get(owner, jobId)).resolves.toMatchObject({ state: 'stopped' });
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

async function parityToolJob(
  effect: 'read' | 'write' | 'send',
  {
    agent = false,
    retainedCalendar,
    calendarOperation = 'create',
  }: {
    agent?: boolean;
    retainedCalendar?: ExtensionManifest;
    calendarOperation?: 'create' | 'cancel';
  } = {},
) {
  const owner = await member();
  const { workspaceId, userId } = owner;
  const calendar = effect === 'send';
  const toolName = calendar ? `google_calendar_${calendarOperation}_event` : 'workspace_lookup';
  const io = {
    type: 'object',
    additionalProperties: false,
    properties: { name: { type: 'string' } },
    required: ['name'],
  } satisfies InputSchema;
  const scopes = effect === 'read' ? (['read'] as const) : (['read', 'write'] as const);
  const manifest =
    retainedCalendar ??
    (calendar
      ? googleCalendarManifest({
          packageDigest: 'a'.repeat(64),
          handlerDigest: 'b'.repeat(64),
          runtimeContract: 1,
          version: '1.0.0',
        })
      : extensionFixture({
          scopes: [...scopes],
          functions: [
            {
              universalId: randomUUID(),
              name: toolName,
              description: 'Look up an installed tool entry.',
              handlerDigest: 'b'.repeat(64),
              trigger: {
                kind: 'tool',
                title: 'Look up entry',
                connection: 'workspace',
                effect,
                outputSchema: io,
              },
              timeoutSeconds: 30,
              inputSchema: io,
            },
          ],
        }));
  const catalog = new ExtensionCatalog([
    { manifest, actorCeiling: 'integration', runtimeEnabled: true },
  ]);
  const release = required(catalog.list()[0]);
  const installationId = randomUUID();
  const connectionId = calendar ? randomUUID() : null;
  const calendarId = calendar ? randomUUID() : null;
  await db.owner`insert into extension_installations(id,workspace_id,registration_id,version,
    release_digest,state,connection_health,granted_actor,granted_scopes,granted_uses,created_by)
    values(${installationId},${workspaceId},${manifest.universalId},${manifest.version},
    ${release.digest},'active','ok','integration',${db.owner.json([...scopes])},
    ${db.owner.json(calendar ? ['calendar_guests'] : [])},${db.owner.json(owner.actor)})`;
  const calendarEmail = 'calendar-owner@example.test';
  if (connectionId) {
    const accountId = randomUUID();
    const identity = requestHash(['provider-calendar-account']);
    await db.owner`insert into source_accounts(id,workspace_id,registration_id,provider,namespace,identity)
      values(${accountId},${workspaceId},${manifest.universalId},'google-calendar',${identity},${identity})`;
    await db.owner`insert into extension_connections(id,workspace_id,installation_id,owner,owner_id,state,health,source_account_id)
      values(${connectionId},${workspaceId},${installationId},${db.owner.json(owner.actor)},${userId},'active','ok',${accountId})`;
    await db.owner`insert into calendars(id,workspace_id,kind,owner_id,owner_email,name,installation_id,
      connection_id,source_account_id,sync_interval,state)
      values(${calendarId},${workspaceId},'member',${userId},${calendarEmail},${calendarEmail},${installationId},
        ${connectionId},${accountId},300,'syncing')`;
  }
  const sql = db.connect({ role: RUNTIME_ROLE });
  const queue = new ExtensionQueue(sql, catalog.runtime);
  const jobs = new Jobs(sql, {
    catalog: catalog.runtime,
    approvalSecret: 'job-tool-test-approval-secret',
  });
  const api = createJobsApi(sql, jobs, { catalog: catalog.runtime, agent, model: false });
  const engine = new JobEngine(sql);
  const broker = new JobActionBroker({
    sql,
    engine,
    tool: jobExtensionTools(catalog.runtime, queue),
    recordWrite: jobRecordActions(sql),
    agent: { enqueue: enqueueJobAgent },
  });
  const grant = await inWorkspace(sql, workspaceId, async (tx) =>
    jobToolGrant(
      required((await installedTools(tx, catalog.runtime)).find(({ name }) => name === toolName)),
    ),
  );
  const plan = await jobs.createPlan(owner, 'one_off');
  const source =
    "export async function main() { return { ending: { kind: 'finish', outcome: 'Done' }, notes: {}, log: '', changed: false }; }";
  const version = await jobs.createVersion(owner, plan.id, {
    name: 'Call the approved tool',
    goal: 'Call the approved tool',
    completionCriteria: 'A result is stored',
    source,
    inputSchema,
    grantCeiling: { records: [], model: agent, tools: [grant] },
    limits: { maxRuns: 2, maxDays: 1, maxSends: calendar ? 1 : 0 },
    intentSteps: {
      call: { scope: 'job', operation: toolName },
      ...(agent ? { visit: { scope: 'batch', operation: 'agent.turn' } } : {}),
    },
  });
  const description = await jobSdkDescription(sql, workspaceId, version, catalog.runtime, {
    agent,
    model: false,
  });
  expect(description.tools.map(({ name }) => name)).toEqual([toolName]);
  // These tests exercise the real tool transport after compiler acceptance.
  await jobs.recordValidation(workspaceId, plan.id, version.id, {
    status: 'valid',
    sourceDigest: version.source_digest,
    sdkVersion: version.sdk_version,
    artifact: {
      sdkVersion: JOB_SDK_VERSION,
      sourceDigest: version.source_digest,
      sdkDigest: 'a'.repeat(64),
      compiledDigest: createHash('sha256').update(source).digest('hex'),
      javascript: source,
    },
  });
  const input = { expectedVersionId: version.id, input: {} };
  const approval = await api.prepare(owner, plan.id, input);
  if (calendar) {
    expect(approval.accounts).toEqual([{ provider: manifest.name, label: calendarEmail }]);
    expect(approval.permissions).toContain(
      calendarOperation === 'cancel'
        ? 'Cancel Google Calendar events'
        : 'Create Google Calendar events',
    );
  }
  const jobId = required(
    (await jobs.start(owner, plan.id, { ...input, approvalProof: approval.approvalProof }, 'start'))
      .jobId,
  );
  const run = required(await engine.claim(workspaceId, jobId));
  const { lease } = run;
  const request: JobEffectRequest = {
    intent: { scope: 'job', step: 'call', item: 'one' },
    operation: toolName,
    kind: 'tool',
    input: calendar
      ? {
          ...(calendarOperation === 'cancel'
            ? { entry: randomUUID() }
            : {
                title: 'Reviewed meeting',
                start: '2026-12-16T12:00:00Z',
                end: '2026-12-16T12:30:00Z',
                timeZone: 'UTC',
                guests: [{ email: 'guest@example.test' }],
              }),
        }
      : { name: 'Reviewed entry' },
  };
  const childId = async (actionId: string) => {
    const [row] = await db.owner<
      { extension_job_id: string }[]
    >`select extension_job_id from job_actions where id=${actionId}`;
    return required(row).extension_job_id;
  };
  return {
    owner,
    sql,
    catalog,
    calendarId,
    api,
    approval,
    plan,
    startInput: input,
    run,
    grant,
    workspaceId,
    installationId,
    connectionId,
    jobId,
    lease,
    request,
    childId,
    queue,
    jobs,
    broker,
    engine,
  };
}

/** A plan version with one step, "act". */
const stepVersion = (
  act: { scope: 'batch' | 'job'; operation: string },
  grants: Record<string, unknown> = {},
) => ({
  name: 'Follow up',
  goal: 'Follow up',
  completionCriteria: 'Followed up',
  source: 'export async function main() {}',
  inputSchema,
  grantCeiling: { records: [], model: false, tools: [], ...grants },
  limits: { maxRuns: 2, maxDays: 1, maxSends: 1 },
  intentSteps: { act },
});

it('refuses a plan version whose Calendar send step is not job scope', async () => {
  const { jobs, owner, grant } = await parityToolJob('send');
  const plan = await jobs.createPlan(owner, 'one_off');
  const save = (scope: 'batch' | 'job') =>
    jobs.createVersion(
      owner,
      plan.id,
      stepVersion({ scope, operation: grant.operation }, { tools: [grant] }),
    );
  await expect(save('batch')).rejects.toMatchObject({
    message: `step "act" sends with ${grant.operation}, so it must use job scope`,
  });
  await expect(save('job')).resolves.toMatchObject({ plan_id: plan.id });
});

it('refuses a plan version that declares a step it has no grant for', async () => {
  const { jobs, owner, grant } = await parityToolJob('send');
  const plan = await jobs.createPlan(owner, 'one_off');
  const save = (operation: string, grants?: Record<string, unknown>) =>
    jobs.createVersion(owner, plan.id, stepVersion({ scope: 'job', operation }, grants));
  for (const [operation, needs] of [
    ['calls.place', 'grantCeiling.calls'],
    ['whatsapp.send', 'grantCeiling.messages'],
    ['agent.turn', 'grantCeiling.model: true'],
    ['model.generate', 'grantCeiling.model: true'],
    ['records.patch', 'records.patch in grantCeiling.records'],
    [grant.operation, 'that tool in grantCeiling.tools'],
  ] as const)
    await expect(save(operation)).rejects.toMatchObject({
      status: 422,
      code: 'invalid_job_spec',
      message: `step "act" uses ${operation}, which needs ${needs}. Add the grant, or remove the step`,
    });
  // A grant for another record operation is not enough.
  await expect(
    save('records.patch', {
      records: [{ operation: 'records.get', objectTypeId: randomUUID() }],
    }),
  ).rejects.toMatchObject({ code: 'invalid_job_spec' });
  await expect(save('agent.turn', { model: true })).resolves.toMatchObject({ plan_id: plan.id });
});

it('requires a fresh Calendar approval after a generation or account change', async () => {
  const { api, owner, approval, plan, startInput, connectionId, installationId, workspaceId } =
    await parityToolJob('send');
  const originalProof = { ...startInput, approvalProof: approval.approvalProof };
  await db.owner`update extension_connections set generation=generation+1 where id=${connectionId}`;
  await expect(api.start(owner, plan.id, originalProof, 'stale-generation')).rejects.toMatchObject({
    code: 'job_approval_changed',
  });
  const refreshed = await api.prepare(owner, plan.id, startInput);
  expect(refreshed.accounts).toEqual(approval.accounts);
  expect(refreshed.approvalProof).not.toBe(approval.approvalProof);

  const secondConnection = randomUUID(),
    secondAccount = randomUUID();
  const identity = requestHash(['replacement-calendar-account']);
  await db.owner`update extension_connections set state='disconnected' where id=${connectionId}`;
  await db.owner`insert into source_accounts(id,workspace_id,registration_id,provider,namespace,identity)
    values(${secondAccount},${workspaceId},${GOOGLE_CALENDAR_REGISTRATION_ID},'google-calendar',${identity},${identity})`;
  await db.owner`insert into extension_connections(id,workspace_id,installation_id,owner,owner_id,state,health,source_account_id)
    values(${secondConnection},${workspaceId},${installationId},${db.owner.json(owner.actor)},${owner.userId},'active','ok',${secondAccount})`;
  await db.owner`insert into calendars(workspace_id,kind,owner_id,owner_email,name,installation_id,
    connection_id,source_account_id,sync_interval,state)
    values(${workspaceId},'member',${owner.userId},'replacement@example.test','Replacement',${installationId},
      ${secondConnection},${secondAccount},300,'syncing')`;
  expect((await api.prepare(owner, plan.id, startInput)).accounts).toEqual([
    { provider: 'google-calendar', label: 'replacement@example.test' },
  ]);
  await expect(
    api.start(
      owner,
      plan.id,
      { ...startInput, approvalProof: refreshed.approvalProof },
      'substituted',
    ),
  ).rejects.toMatchObject({ code: 'job_approval_changed' });
  expect(await db.owner`select count(*)::int as count from jobs where plan_id=${plan.id}`).toEqual([
    { count: 1 },
  ]);
});

async function runParityCalendar(
  { calendarId, catalog, sql }: Awaited<ReturnType<typeof parityToolJob>>,
  claim: ClaimedJob,
  google: (input: RequestInit) => Promise<Response>,
  {
    execute = executeGoogleCalendar,
    checkCopy,
    hostedSurface = false,
  }: {
    execute?: typeof executeGoogleCalendar;
    checkCopy?: (
      response: Response,
      token: string,
      app: ReturnType<typeof createExtensionControlApp>,
    ) => Promise<void>;
    hostedSurface?: boolean;
  } = {},
) {
  const keys = await generateKeyPair('EdDSA');
  const tokens = new RunTokens({
    issuer: origin,
    keyId: 'calendar-parity',
    signingKey: keys.privateKey,
    verificationKey: keys.publicKey,
  });
  const runToken = await tokens.issue(sql, claim, claim.registrationId, claim.scopes);
  const app = hostedSurface
    ? createExtensionControlApp({ sql, extensionCatalog: catalog, runTokens: tokens })
    : startTestApp(db, { extensionCatalog: catalog, runTokens: tokens }).app;
  const io: typeof fetch = async (url, init) => {
    const target = new URL(String(url));
    if (target.origin === 'https://www.googleapis.com') return google(init ?? {});
    expect(target.origin).toBe(origin);
    if (target.pathname.endsWith('/kv/google-calendar-sync'))
      return Response.json({
        value: {
          calendar: calendarId,
          generation: 1,
          from: '2026-12-16T00:00:00Z',
          timeZone: 'UTC',
        },
        revision: 1,
      });
    if (target.pathname.endsWith('/secrets/oauthTokens'))
      return Response.json({
        value: JSON.stringify({
          code: 'fixture',
          account: 'provider-calendar-account',
          email: 'calendar-owner@example.test',
          accessToken: 'fixture',
          refreshToken: 'fixture',
          expiresAt: Date.now() + 3_600_000,
        }),
        revision: 1,
      });
    const response = await app.request(target.toString(), init);
    if (target.pathname.endsWith('/calendar/copies'))
      await checkCopy?.(response.clone(), runToken, app);
    return response;
  };
  return execute(
    {
      protocolVersion: 1,
      runId: claim.jobId,
      ...(claim.toolKey ? { toolKey: claim.toolKey } : {}),
      attempt: claim.attempt,
      installationId: claim.installationId,
      releaseDigest: claim.releaseDigest,
      functionId: claim.functionId,
      input: z.json().parse(claim.input),
      apiOrigin: origin,
      runToken,
      deadline: claim.deadline.toISOString(),
    },
    AbortSignal.timeout(20_000),
    io,
  );
}

async function expectNoCalendarWrites(workspaceId: string) {
  expect(
    await db.owner`select
    (select count(*)::int from records where workspace_id=${workspaceId}) as records,
    (select count(*)::int from calendar_copies where workspace_id=${workspaceId}) as copies,
    (select count(*)::int from calendar_observations where workspace_id=${workspaceId} and closed_at is not null) as observations_closed`,
  ).toEqual([{ records: 0, copies: 0, observations_closed: 0 }]);
}

it('charges and dispatches the approved Calendar invitation once and records a late acknowledgement', async () => {
  const fixture = await parityToolJob('send');
  const { owner, workspaceId, connectionId, jobId, lease, request, childId, queue, jobs, broker } =
    fixture;
  const action = await broker.invoke(lease, request);
  expect(await broker.invoke(lease, request)).toEqual(action);
  await expect(
    broker.invoke(lease, { ...request, intent: { ...request.intent, item: 'second' } }),
  ).rejects.toMatchObject({ code: 'job_send_limit' });
  const id = await childId(action.actionId);
  const claims = await Promise.all(
    ['calendar-first', 'calendar-second'].map((worker) => queue.claim(workspaceId, id, worker)),
  );
  const [claimed] = claims.filter((value) => value !== null);
  expect(claims.filter(Boolean)).toHaveLength(1);
  expect(claimed).toMatchObject({
    connectionId,
    toolKey: `job-action:${action.actionId}`,
    input: request.input,
  });
  expect(
    await db.owner`select dispatch_state,status from job_actions where id=${action.actionId}`,
  ).toEqual([{ dispatch_state: 'submitted', status: 'pending' }]);
  const child = required(claimed);
  const provider = vi.fn(async ({ body }: RequestInit) => {
    const event = JSON.parse(String(body));
    expect(event.attendees).toEqual([{ email: 'guest@example.test' }]);
    await jobs.stop(owner, jobId);
    expect(await queue.renew(child)).toBeDefined();
    return Response.json({ ...event, htmlLink: 'https://calendar.google.com' });
  });
  const checkCopy = vi.fn(
    async (
      response: Response,
      token: string,
      app: ReturnType<typeof createExtensionControlApp>,
    ) => {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ accepted: 0, entries: {} });
      expect(await db.owner`select status from job_actions where id=${action.actionId}`).toEqual([
        { status: 'unknown' },
      ]);
      await expectNoCalendarWrites(workspaceId);
      const headers = { authorization: `Bearer ${token}` };
      const observation = await app.request('/v1/extensions/calendar/observations', {
        method: 'POST',
        headers,
      });
      expect(observation.status).toBe(409);
      const wrongWorkspace = await app.request('/v1/extensions/calendar/copies', {
        method: 'POST',
        headers: { ...headers, 'x-retainer-workspace': randomUUID() },
      });
      expect(wrongWorkspace.status).toBe(409);
    },
  );
  const result = await runParityCalendar(fixture, child, provider, { checkCopy });
  expect(provider, JSON.stringify(result)).toHaveBeenCalledOnce();
  expect(checkCopy).toHaveBeenCalledOnce();
  await expect(checkCopy.mock.results[0]?.value).resolves.toBeUndefined();
  const completion = {
    entry: null,
    eventId: JSON.parse(String(provider.mock.calls[0]?.[0].body)).id,
    googleLink: 'https://calendar.google.com',
    meetingLink: null,
  };
  expect(result).toEqual({ status: 'succeeded', output: completion });
  await queue.complete(child, result);
  expect(await db.owner`select status,result from job_actions where id=${action.actionId}`).toEqual(
    [{ status: 'done', result: completion }],
  );
  await expectNoCalendarWrites(workspaceId);
  expect(await queue.claim(workspaceId, id, 'calendar-after-stop')).toBeNull();
});

it.each(['stale-execution', 'unsubmitted-action'] as const)(
  'rejects the Calendar copy acknowledgement for %s',
  async (mode) => {
    const fixture = await parityToolJob('send');
    const { owner, workspaceId, jobId, lease, request, childId, queue, jobs, broker } = fixture;
    const action = await broker.invoke(lease, request);
    const id = await childId(action.actionId);
    const child = required(await queue.claim(workspaceId, id, 'invalid-calendar-receipt'));
    const provider = vi.fn(async (input: RequestInit) => {
      await jobs.stop(owner, jobId);
      if (mode === 'stale-execution')
        await db.owner`update extension_jobs set fence=fence+1 where id=${id}`;
      else
        await db.owner`update job_actions set dispatch_state='reserved', dispatch_nonce=null,
          dispatch_at=null, status='pending', error_code=null, finished_at=null
          where id=${action.actionId}`;
      return Response.json(JSON.parse(String(input.body)));
    });
    const checkCopy = vi.fn(async (response: Response) => {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: 'stale_lease' } });
    });
    await runParityCalendar(fixture, child, provider, { checkCopy });
    expect(provider).toHaveBeenCalledOnce();
    expect(checkCopy).toHaveBeenCalledOnce();
    await expect(checkCopy.mock.results[0]?.value).resolves.toBeUndefined();
    await expectNoCalendarWrites(workspaceId);
    expect(
      await db.owner`select status,result from job_actions where id=${action.actionId}`,
    ).toEqual([{ status: mode === 'stale-execution' ? 'unknown' : 'pending', result: null }]);
  },
);

it('leaves a malformed Calendar response after Stop unknown and never sends again', async () => {
  const fixture = await parityToolJob('send');
  const { owner, workspaceId, jobId, lease, request, childId, queue, jobs, broker } = fixture;
  const action = await broker.invoke(lease, request);
  const id = await childId(action.actionId);
  const child = required(await queue.claim(workspaceId, id, 'malformed-calendar-receipt'));
  const provider = vi.fn(async (_input: RequestInit) => {
    await jobs.stop(owner, jobId);
    return Response.json({ missingEventId: true });
  });
  const result = await runParityCalendar(fixture, child, provider);
  expect(provider).toHaveBeenCalledOnce();
  expect(result).toEqual({ status: 'failed', code: 'provider_invalid_response' });
  await queue.complete(child, result);
  expect(await db.owner`select status,result from job_actions where id=${action.actionId}`).toEqual(
    [{ status: 'unknown', result: null }],
  );
  await expectNoCalendarWrites(workspaceId);
  expect(await queue.claim(workspaceId, id, 'calendar-after-malformed')).toBeNull();
});

const retainedCalendarDir = process.env.RETAINER_TEST_RETAINED_CALENDAR_DIR;
it
  .runIf(!!retainedCalendarDir)
  .each([
    'late-receipt',
    'lost-response-after-stop',
    'revoked-connection',
    'unconfirmed-reconciliation',
  ] as const)('settles the retained Calendar artifact’s %s without resending', async (mode) => {
  const root = required(retainedCalendarDir);
  const manifest: ExtensionManifest = JSON.parse(
    await readFile(join(root, 'manifest.json'), 'utf8'),
  );
  const release: { releaseDigest: string } = JSON.parse(
    await readFile(join(root, 'bundle/release.json'), 'utf8'),
  );
  const moduleUrl = pathToFileURL(join(root, 'bundle/dist/google-calendar.js')).href;
  const {
    executeGoogleCalendar: retained,
  }: { executeGoogleCalendar: typeof executeGoogleCalendar } = await import(
    /* @vite-ignore */ moduleUrl
  );
  const fixture = await parityToolJob('send', { retainedCalendar: manifest });
  const { owner, workspaceId, jobId, connectionId, lease, request, childId, queue, jobs, broker } =
    fixture;
  const action = await broker.invoke(lease, request);
  const id = await childId(action.actionId);
  const child = required(await queue.claim(workspaceId, id, 'retained-calendar'));
  expect(child.releaseDigest).toBe(release.releaseDigest);
  const provider = vi.fn(async (input: RequestInit) => {
    if (mode === 'unconfirmed-reconciliation')
      return Response.json({}, { status: input.method === 'POST' ? 409 : 404 });
    await jobs.stop(owner, jobId);
    if (mode === 'lost-response-after-stop') throw new Error('fixture lost the response');
    if (mode === 'revoked-connection')
      await db.owner`update extension_connections set generation=generation+1 where id=${connectionId}`;
    const sent = JSON.parse(String(input.body));
    return Response.json({ ...sent, htmlLink: 'https://calendar.google.com' });
  });
  const result = await runParityCalendar(fixture, child, provider, {
    execute: retained,
    hostedSurface: true,
  });
  if (mode === 'late-receipt') {
    expect(provider).toHaveBeenCalledOnce();
    const sent = JSON.parse(String(provider.mock.calls[0]?.[0].body));
    expect(result).toEqual({
      status: 'succeeded',
      output: {
        eventId: sent.id,
        entry: null,
        googleLink: 'https://calendar.google.com',
        meetingLink: null,
      },
    });
    expect(await db.owner`select status from job_actions where id=${action.actionId}`).toEqual([
      { status: 'unknown' },
    ]);
    await queue.complete(child, result);
    expect(
      await db.owner`select status,result from job_actions where id=${action.actionId}`,
    ).toEqual([{ status: 'done', result: result.output }]);
  } else if (mode === 'unconfirmed-reconciliation') {
    expect(result).toEqual({ status: 'failed', code: 'not_on_calendar' });
    await queue.complete(child, result);
    expect(await broker.invoke(lease, request)).toMatchObject({
      actionId: action.actionId,
      status: 'unknown',
    });
  } else {
    if (mode === 'revoked-connection') {
      expect(result).toEqual({ status: 'failed', code: 'stale_lease' });
      await expect(queue.complete(child, result)).rejects.toMatchObject({ code: 'lease_expired' });
    } else {
      expect(result).toMatchObject({ status: 'retry', code: 'provider_unavailable' });
      await queue.complete(child, result);
    }
    expect(
      await db.owner`select status,result from job_actions where id=${action.actionId}`,
    ).toEqual([{ status: 'unknown', result: null }]);
  }
  expect(provider.mock.calls.filter(([input]) => input.method === 'POST')).toHaveLength(1);
  await expectNoCalendarWrites(workspaceId);
  expect(await queue.claim(workspaceId, id, 'calendar-after-evidence')).toBeNull();
});

it.each([
  { status: 403, code: 'provider_calendar_rejected', ledger: 'failed' },
  { status: 408, code: 'provider_event_unconfirmed', ledger: 'unknown' },
])(
  'classifies Calendar HTTP $status as $ledger without redispatch',
  async ({ status, code, ledger }) => {
    const fixture = await parityToolJob('send');
    const { workspaceId, lease, request, childId, queue, broker } = fixture;
    const action = await broker.invoke(lease, request);
    const id = await childId(action.actionId);
    const child = required(await queue.claim(workspaceId, id, 'calendar-refusal'));
    const provider = vi.fn(async (_input: RequestInit) => Response.json({}, { status }));
    const result = await runParityCalendar(fixture, child, provider);
    expect(provider, JSON.stringify(result)).toHaveBeenCalledOnce();
    expect(result).toEqual({ status: 'failed', code });
    await queue.complete(child, result);
    expect(await broker.invoke(lease, request)).toMatchObject({
      actionId: action.actionId,
      status: ledger,
      errorCode: code,
    });
    expect(await queue.claim(workspaceId, id, 'calendar-after-refusal')).toBeNull();
  },
);

it('records missing Calendar entries as a failure before the provider is called', async () => {
  const fixture = await parityToolJob('send', { calendarOperation: 'cancel' });
  const { workspaceId, lease, request, childId, queue, broker } = fixture;
  const action = await broker.invoke(lease, request);
  const id = await childId(action.actionId);
  const child = required(await queue.claim(workspaceId, id, 'calendar-no-copy'));
  const provider = vi.fn(async () => Response.json({}));
  const result = await runParityCalendar(fixture, child, provider);
  expect(provider).not.toHaveBeenCalled();
  expect(result).toEqual({ status: 'failed', code: 'calendar_entry_missing' });
  await queue.complete(child, result);
  expect(await broker.poll(lease, action.actionId)).toMatchObject({
    status: 'failed',
    errorCode: 'calendar_entry_missing',
  });
});

it('settles a calendar family refusal as a failed send instead of unknown', async () => {
  const { workspaceId, lease, request, childId, queue, broker } = await parityToolJob('send');
  const action = await broker.invoke(lease, request);
  const child = required(
    await queue.claim(workspaceId, await childId(action.actionId), 'family-refusal'),
  );
  await queue.complete(child, { status: 'failed', code: 'job_family_fence' });
  expect(await broker.poll(lease, action.actionId)).toMatchObject({
    status: 'failed',
    errorCode: 'job_family_fence',
  });
});

it('records a submitted extension claim released before launch as failed', async () => {
  const { workspaceId, lease, request, childId, queue, broker } = await parityToolJob('write');
  const action = await broker.invoke(lease, request);
  const id = await childId(action.actionId);
  const child = required(await queue.claim(workspaceId, id, 'unstarted-tool'));
  await queue.release(child, true);
  expect(await broker.poll(lease, action.actionId)).toMatchObject({
    status: 'failed',
    errorCode: 'executor_stopped',
  });
});

it('lets a record transaction lock the Job before a competing tool takes both fences', async () => {
  const { owner, sql, catalog, workspaceId, jobId, lease, request, childId, queue, broker } =
    await parityToolJob('write');
  await inWorkspace(sql, workspaceId, (tx) =>
    applyTemplate(tx, {
      workspaceId,
      actor: owner.actor,
      scopes: ['admin', 'schema:write'],
      name: 'starter',
      trusted: true,
    }),
  );
  const action = await broker.invoke(lease, request);
  const child = required(await queue.claim(workspaceId, await childId(action.actionId), 'writer'));
  const keys = await generateKeyPair('EdDSA');
  const tokens = new RunTokens({
    issuer: origin,
    keyId: 'write-order',
    signingKey: keys.privateKey,
    verificationKey: keys.publicKey,
  });
  const app = startTestApp(db, { extensionCatalog: catalog, runTokens: tokens });
  const { key } = await createApiKey(db.owner, {
    workspace: workspaceId,
    name: 'lock-order-fixture',
    actor: owner.actor,
    scopes: ['admin'],
  });
  const added = await app.request('/v1/objects/task/records', {
    key,
    body: { values: { title: 'Tool work item' } },
  });
  expect(added.status).toBe(201);
  const recordId = added.body.record.id as string;
  const runToken = await tokens.issue(sql, child, child.registrationId, child.scopes);
  const caller = await tokens.authenticate(sql, runToken);
  let signalRecordLocked: () => void;
  let signalToolWaiting: () => void;
  const lockedRecord = new Promise<void>((resolve) => {
    signalRecordLocked = resolve;
  });
  const toolWaiting = new Promise<void>((resolve) => {
    signalToolWaiting = resolve;
  });
  const recordWriter = inWorkspace(sql, workspaceId, async (tx) => {
    await tx`select id from records where id=${recordId} for update`;
    signalRecordLocked();
    await toolWaiting;
    // Merge takes the record first and then the Job it needs to fence.
    await tx`select id from jobs where id=${jobId} for update nowait`;
  }).finally(() => signalRecordLocked());
  const toolWriter = lockedRecord
    .then(() =>
      withWrite(sql, caller, async (tx) => {
        signalToolWaiting();
        await tx`select id from records where id=${recordId} for update`;
      }),
    )
    .finally(() => signalToolWaiting());
  await Promise.all([recordWriter, toolWriter]);
});

it('lets the named member consent to an installed tool using its advertised binding', async () => {
  const fixture = await parityToolJob('read');
  const { api, owner } = fixture;
  const { account, tool } = await advertisedTool(fixture, 'workspace_lookup');
  expect(tool.role).toBeNull();
  expect(account).toMatchObject({ connectionId: null, ownerId: null, generation: null });
  const plan = await api.createPlan(owner, 'shared');
  const version = await api.createVersion(owner, plan.id, {
    name: 'Look up approved entries',
    goal: 'Look up approved entries',
    completionCriteria: 'A result is stored',
    source: 'export async function main() {}',
    inputSchema,
    grantCeiling: {
      records: [],
      model: false,
      tools: [{ ...tool, role: 'email_send' }],
      triggerMember: { userId: owner.userId, accounts: [account] },
    },
    intentSteps: { lookup: { scope: 'job', operation: tool.operation } },
    limits: { maxRuns: 2, maxDays: 1, maxSends: 0 },
  });
  await expect(
    api.consent(owner, plan.id, version.id, version.approvalDigest),
  ).resolves.toMatchObject({ consent: { granted: true } });
  const [stored] =
    await db.owner`select grant_ceiling from job_plan_versions where id=${version.id}`;
  expect(stored?.grant_ceiling.tools[0]).not.toHaveProperty('role');
  expect((await api.plan(owner, plan.id)).versions[0]?.grantCeiling.tools[0]?.role).toBeNull();
});

/** The owner's tool as Jobs advertises it: its account, and the rest as a grant. */
async function advertisedTool(
  { sql, owner, catalog }: Awaited<ReturnType<typeof parityToolJob>>,
  name: string,
) {
  const { tools } = await jobCapabilities(sql, owner, {
    catalog: catalog.runtime,
    model: false,
    agent: false,
  });
  const {
    account,
    label: _label,
    inputSchema: _input,
    outputSchema: _output,
    ...tool
  } = required(tools.find(({ operation }) => operation === name));
  return { account: required(account), tool };
}

/** A shared Calendar version that names `userId`, with whatever accounts the author sent. */
const calendarVersion = (
  tool: Awaited<ReturnType<typeof advertisedTool>>['tool'],
  userId: string,
  accounts?: JobAccountBinding[],
) => ({
  name: 'Book the follow-up',
  goal: 'Book the follow-up',
  completionCriteria: 'The visit is booked',
  source: 'export async function main() {}',
  inputSchema,
  grantCeiling: {
    records: [],
    model: false,
    tools: [tool],
    triggerMember: { userId, accounts },
  },
  intentSteps: { book: { scope: 'job' as const, operation: tool.operation } },
  limits: { maxRuns: 2, maxDays: 1, maxSends: 1 },
});

/** A shared Calendar plan that names its owner, with whatever accounts the author sent. */
async function namedCalendarPlan(accounts?: JobAccountBinding[]) {
  const fixture = await parityToolJob('send');
  const { api, owner } = fixture;
  const { account, tool } = await advertisedTool(fixture, 'google_calendar_create_event');
  const plan = await api.createPlan(owner, 'shared');
  const version = await api.createVersion(
    owner,
    plan.id,
    calendarVersion(tool, owner.userId, accounts),
  );
  return { ...fixture, account, plan, version };
}

it('shows another member’s account address on a draft only to an admin or that member', async () => {
  const fixture = await parityToolJob('send');
  const { api, owner } = fixture;
  const { tool } = await advertisedTool(fixture, 'google_calendar_create_event');
  const editor = await member({ workspaceId: owner.workspaceId, role: 'editor' });
  const reference = await api.proposeDraft(editor, 'rest', {
    kind: 'shared',
    version: calendarVersion(tool, owner.userId),
  });
  const draftId = required('draftId' in reference ? reference.draftId : null);
  expect((await api.reviewDraft(editor, draftId)).accounts).toEqual(['Google Calendar']);
  expect((await api.reviewDraft(owner, draftId)).accounts).toEqual(['calendar-owner@example.test']);
});

it('fills in the named member’s accounts and names the provider', async () => {
  const { account, version, installationId, connectionId, owner } = await namedCalendarPlan();
  expect(account.provider).toBe('google-calendar');
  // Jobs use the installed release, so a binding never pins one (#384).
  expect(account).not.toHaveProperty('releaseDigest');
  expect(version.grantCeiling.triggerMember?.accounts).toEqual([account]);
  expect(account).toMatchObject({ installationId, connectionId, ownerId: owner.userId });
  // Accounts an author copies by hand are replaced with the member's own.
  const copied = await namedCalendarPlan([{ ...account, generation: 99, releaseDigest: 'old' }]);
  expect(copied.version.grantCeiling.triggerMember?.accounts).toEqual([copied.account]);
});

it('lets the named member consent after an upgrade, not after a reconnect', async () => {
  const { api, owner, plan, version } = await namedCalendarPlan();
  // As if the extension upgraded between preparing the plan and consenting.
  await db.owner`update job_plan_versions set grant_ceiling=jsonb_set(grant_ceiling,
    '{triggerMember,accounts,0,releaseDigest}','"an-older-release"') where id=${version.id}`;
  const upgraded = required(
    (await api.plan(owner, plan.id)).versions.find(({ id }) => id === version.id),
  );
  await expect(
    api.consent(owner, plan.id, version.id, upgraded.approvalDigest),
  ).resolves.toMatchObject({ consent: { granted: true } });
  await api.withdrawConsent(owner, plan.id, version.id);

  const second = await namedCalendarPlan();
  await db.owner`update extension_connections set generation=generation+1 where id=${second.connectionId}`;
  await expect(
    second.api.consent(
      second.owner,
      second.plan.id,
      second.version.id,
      second.version.approvalDigest,
    ),
  ).rejects.toMatchObject({
    code: 'job_account_changed',
    message: expect.stringContaining('your google-calendar account changed'),
  });

  // A disconnected account is a changed account too, not a request to connect.
  const third = await namedCalendarPlan();
  await db.owner`update extension_connections set state='disconnected' where id=${third.connectionId}`;
  await expect(
    third.api.consent(third.owner, third.plan.id, third.version.id, third.version.approvalDigest),
  ).rejects.toMatchObject({ code: 'job_account_changed' });
});

it('keeps Gmail draft creation outside Jobs discovery and the approved SDK', async () => {
  const owner = await member();
  const catalog = gmailJobCatalog();
  const sql = db.connect({ role: RUNTIME_ROLE });
  await connectGmailFixture(owner, catalog, sql);
  const service = new Jobs(sql, { catalog: catalog.runtime });
  const { tools } = await jobCapabilities(sql, owner, {
    catalog: catalog.runtime,
    model: false,
    agent: false,
  });
  expect(tools.map(({ operation }) => operation)).toEqual(['gmail_send_email']);
  const draft = await inWorkspace(sql, owner.workspaceId, async (tx) =>
    jobToolGrant(
      required(
        (await installedTools(tx, catalog.runtime)).find(
          ({ name }) => name === 'gmail_create_draft',
        ),
      ),
    ),
  );
  const plan = await service.createPlan(owner, 'one_off');
  const version = await service.createVersion(owner, plan.id, {
    name: 'Draft a message',
    goal: 'Draft a message',
    completionCriteria: 'A draft is stored',
    source: 'export async function main() {}',
    inputSchema,
    grantCeiling: { records: [], model: false, tools: [draft] },
    limits: { maxRuns: 1, maxDays: 1, maxSends: 1 },
    intentSteps: { draft: { scope: 'job', operation: draft.operation } },
  });
  await expect(
    jobSdkDescription(sql, owner.workspaceId, version, catalog.runtime, {
      model: false,
      agent: false,
    }),
  ).rejects.toMatchObject({ status: 422 });
});

it('approves and runs a checked treg job against a local provider', async () => {
  const owner = await member();
  const { workspaceId } = owner;
  const manifest = tregManifest({
    packageDigest: 'a'.repeat(64),
    handlerDigest: 'b'.repeat(64),
    runtimeContract: 1,
  });
  const catalog = new ExtensionCatalog([{ manifest, actorCeiling: 'agent', runtimeEnabled: true }]);
  const release = catalog.get(manifest.universalId, manifest.version);
  const activation = new Set([release.digest]);
  const { tokens } = await testRunTokens();
  const web = startTestApp(db, { extensionCatalog: catalog, extensionActivation: activation });
  const { sql } = web;
  const { key } = await createApiKey(db.owner, {
    workspace: workspaceId,
    name: 'treg installer',
    actor: owner.actor,
    scopes: ['admin'],
  });
  const install = { registrationId: manifest.universalId, version: manifest.version, settings: {} };
  const preview = await web.request('/v1/extensions/preview', { key, body: install });
  expect(preview.status).toBe(200);
  const installed = await web.request<{ id: string }>('/v1/extensions', {
    key,
    body: { ...install, planDigest: preview.body.planDigest },
    headers: { 'Idempotency-Key': randomUUID() },
  });
  expect(installed.status).toBe(201);
  const installationId = installed.body.id;

  const received: Received[] = [];
  // A fake treg answering in process, recording each request the tool makes.
  const transport: typeof fetch = async (url, options) => {
    const target = new URL(String(url));
    expect(target.origin).toBe('https://treg.to');
    received.push({
      method: options?.method ?? 'GET',
      url: target.pathname + target.search,
      headers: Object.fromEntries(new Headers(options?.headers)),
      body: String(options?.body ?? ''),
    });
    return Response.json(
      { output: { companies: [{ name: 'Example Company' }] }, raw: { unused: true } },
      {
        headers: {
          'X-Treg-Call-Id': 'fake-company-search',
          'X-Treg-Cost-Micro': '900',
          'X-Treg-Served-By': 'fake-provider',
        },
      },
    );
  };
  vi.stubEnv('TREG_TOKEN', 'fixture-treg-token');
  try {
    const executor = new ExtensionExecutor({
      sql,
      discoverySql: db.owner,
      catalog,
      tokens,
      activation,
      apiOrigin: origin,
      owner: 'treg-test',
      registry: new ExecutionRegistry(
        manifest.functions.map((fn) => ({
          registrationId: manifest.universalId,
          releaseDigest: release.digest,
          functionId: fn.universalId,
          handlerDigest: fn.handlerDigest,
          packageDigest: manifest.packageDigest,
          runtimeVersion: 'node24',
          driverTarget: 'treg',
        })),
      ),
      driver: {
        invoke: (_executable, invocation, signal) => executeTreg(invocation, signal, transport),
      },
    });
    const [setup] = await db.owner<{ id: string }[]>`
      select id from extension_jobs where installation_id=${installationId} and trigger_kind='install'`;
    await executor.execute(
      required(await executor.queue.claim(workspaceId, required(setup).id, 'setup')),
    );
    expect(received).toEqual([]);

    const jobs = new Jobs(sql, {
      catalog: catalog.runtime,
      approvalSecret: 'treg-job-approval-fixture',
    });
    const engine = new JobEngine(sql);
    const broker = new JobActionBroker({
      sql,
      engine,
      tool: jobExtensionTools(catalog.runtime, executor.queue),
      recordWrite: jobRecordActions(sql),
    });
    const control = createExtensionControlApp({ sql, runTokens: tokens, jobRuntime: broker });
    const grant = await inWorkspace(sql, workspaceId, async (tx) =>
      jobToolGrant(
        required(
          (await installedTools(tx, catalog.runtime)).find(({ name }) => name === 'treg_call'),
        ),
      ),
    );
    const source = `
      export async function main({ retainer }: JobContext): Promise<JobReport> {
        const reply = await retainer.tools.call({ scope: 'job', step: 'lookup', item: 'company' }, 'treg_call', {
          id: 'treg.companies.search', body: JSON.stringify({ q: 'fintech', country: 'IL', limit: 1 })
        });
        if (reply.status !== 'done' || reply.result.error || !reply.result.result.includes('Example Company'))
          throw new Error('Company result unavailable');
        return { ending: { kind: 'finish', outcome: reply.result.callId }, notes: {}, log: '', changed: false };
      }
    `;
    const plan = await jobs.createPlan(owner, 'one_off');
    const version = await jobs.createVersion(owner, plan.id, {
      name: 'Find a company',
      goal: 'Find a fintech company in Israel',
      completionCriteria: 'A company is found',
      source,
      inputSchema,
      grantCeiling: { records: [], model: false, tools: [grant] },
      limits: { maxRuns: 1, maxDays: 1, maxSends: 0 },
      intentSteps: { lookup: { scope: 'job', operation: 'treg_call' } },
    });
    const description = await jobSdkDescription(sql, workspaceId, version, catalog.runtime, {
      agent: false,
      model: false,
    });
    const checked = await checkJobPlan(source, description, AbortSignal.timeout(10_000));
    expect(checked.problems).toEqual([]);
    const artifact = required(checked.artifact);
    await jobs.recordValidation(workspaceId, plan.id, version.id, {
      status: 'valid',
      sourceDigest: version.source_digest,
      sdkVersion: version.sdk_version,
      artifact,
    });
    const input = { expectedVersionId: version.id, input: {} };
    const approval = await createJobsApi(sql, jobs, {
      catalog: catalog.runtime,
      agent: false,
      model: false,
    }).prepare(owner, plan.id, input);
    expect(approval.permissions).toContain('treg_call');
    const jobId = required(
      (
        await jobs.start(
          owner,
          plan.id,
          { ...input, approvalProof: approval.approvalProof },
          'treg-start',
        )
      ).jobId,
    );
    const { lease, run } = required(await engine.claim(workspaceId, jobId));
    const effectsUntil = required(run.effects_until);
    let toolRunId: string | undefined;
    const execution = await executeJobPlan(
      {
        kind: 'job_plan',
        protocolVersion: 1,
        releaseDigest: 'a'.repeat(64),
        jobId,
        runId: lease.runId,
        attempt: run.attempt,
        apiOrigin: origin,
        deadline: effectsUntil.toISOString(),
        artifact,
        runToken: await tokens.issueJob(lease, effectsUntil),
      },
      AbortSignal.timeout(10_000),
      async (url, options) => {
        const response = await control.request(new Request(url, options));
        // Run the durable tool job when it first appears. Subsequent polls read its completed result.
        if (!toolRunId) {
          const [toolRun] = await db.owner<{ id: string }[]>`
          select id from extension_jobs where installation_id=${installationId} and trigger_kind='tool'`;
          if (toolRun) {
            toolRunId = toolRun.id;
            await executor.execute(
              required(await executor.queue.claim(workspaceId, toolRun.id, 'treg-tool')),
            );
          }
        }
        return response;
      },
    );
    expect(execution).toMatchObject({ status: 'succeeded' });
    const { report } = z.object({ report: jobReportSchema }).parse(execution.output);
    expect(report.ending).toMatchObject({ kind: 'finish', outcome: 'fake-company-search' });
    await expect(engine.settle(lease, report)).resolves.toMatchObject({ state: 'done' });
    expect(toolRunId).toBeDefined();
    expect(received).toEqual([
      expect.objectContaining({
        method: 'POST',
        url: '/call/treg.companies.search',
        headers: expect.objectContaining({
          'idempotency-key': toolRunId,
          'x-treg-token': 'fixture-treg-token',
          'x-treg-meta': `installation=${installationId}`,
          'x-treg-route-max-cost': '0.25',
          'x-treg-route-strict-filters': '1',
        }),
        body: JSON.stringify({ q: 'fintech', country: 'IL', limit: 1 }),
      }),
    ]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('runs a pinned installed read tool with a read-only installation and reuses its terminal output', async () => {
  const { workspaceId, lease, request, childId, queue, broker } = await parityToolJob('read');
  const action = await broker.invoke(lease, request);
  const id = await childId(action.actionId);
  const claimed = required(await queue.claim(workspaceId, id, 'lookup'));
  expect(claimed.scopes).toEqual(['read']);
  await queue.complete(claimed, { status: 'succeeded', output: { name: 'Found' } });
  expect(await broker.poll(lease, action.actionId)).toMatchObject({
    status: 'done',
    result: { name: 'Found' },
  });
  expect(await broker.invoke(lease, request)).toMatchObject({
    actionId: action.actionId,
    status: 'done',
  });
  expect(await queue.claim(workspaceId, id, 'lookup-replay')).toBeNull();
});

it('keeps an ambiguous installed write when its extension worker lease and Job attempt are lost', async () => {
  const { workspaceId, jobId, lease, request, childId, queue, broker, engine } =
    await parityToolJob('write');
  const action = await broker.invoke(lease, request);
  const id = await childId(action.actionId);
  expect(await queue.claim(workspaceId, id, 'first-write')).not.toBeNull();
  await db.owner`update extension_jobs set lease_until=clock_timestamp()-interval '1 second' where id=${id}`;
  expect(await queue.claim(workspaceId, id, 'second-write')).toBeNull();
  expect(await broker.poll(lease, action.actionId)).toMatchObject({
    status: 'unknown',
    errorCode: 'dispatch_unconfirmed',
  });
  await engine.fail(lease, 'execution_unavailable');
  const next = required(await engine.claim(workspaceId, jobId)).lease;
  expect(await broker.invoke(next, request)).toMatchObject({
    actionId: action.actionId,
    status: 'unknown',
  });
  expect(await db.owner`select attempt from extension_jobs where id=${id}`).toEqual([
    { attempt: 1 },
  ]);
});

it('keeps a queued extension call from dispatching after revocation of the reviewed account', async () => {
  const { workspaceId, jobId, connectionId, lease, request, childId, queue, broker, jobs, owner } =
    await parityToolJob('send');
  const action = await broker.invoke(lease, request);
  const id = await childId(action.actionId);
  await db.owner`update extension_connections set generation=generation+1 where id=${connectionId}`;
  expect(await queue.claim(workspaceId, id, 'revoked')).toBeNull();
  expect(await db.owner`select attempt,status from extension_jobs where id=${id}`).toEqual([
    { attempt: 0, status: 'cancelled' },
  ]);
  await expect(broker.poll(lease, action.actionId)).rejects.toMatchObject({
    code: 'job_authority_lost',
  });
  await expect(jobs.get(owner, jobId)).resolves.toMatchObject({
    state: 'waiting',
    state_reason: 'job_authority_lost',
  });
  expect(
    await db.owner`select dispatch_state,dispatch_nonce from job_actions where id=${action.actionId}`,
  ).toEqual([{ dispatch_state: 'reserved', dispatch_nonce: null }]);
});

it('gives the job agent the same installed-tool intent and durable result as the sandbox', async () => {
  const { sql, catalog, run, workspaceId, lease, request, childId, queue, broker } =
    await parityToolJob('read', { agent: true });
  const runtimeSecret = 'job-agent-fixture-runtime-secret';
  const app = startTestApp(db, {
    jobRuntime: Object.assign(broker, { agentTool: jobAgentTool(sql, broker) }),
    agent: { runtimeSecret },
  });
  const visit = await broker.invoke(lease, {
    kind: 'agent_call',
    operation: 'agent.turn',
    intent: { scope: 'batch', step: 'visit', item: 'one' },
    input: { instructions: 'Look up the reviewed entry.', slots: [request.intent] },
  });
  type Delivery = { sessionId: string; jobToken: string };
  let deliver!: (task: Delivery) => void;
  const delivery = new Promise<Delivery>((resolve) => {
    deliver = resolve;
  });
  const stop = new AbortController();
  const drive = jobAgentWorker({
    sql,
    catalog: catalog.runtime,
    context: (binding) => broker.context(binding),
    driver: {
      async deliver(task) {
        deliver(task);
      },
      async deliverCustomer() {
        throw new Error('unexpected voice agent');
      },
    },
  })(modelRun(run), stop.signal);
  try {
    const { sessionId, jobToken } = await Promise.race([
      delivery,
      drive.then(() => {
        throw new Error('job agent worker ended before delivery');
      }),
    ]);
    const url = `/v1/agent/runtime/sessions/${sessionId}`;
    const claimed = await app.request(`${url}/claim`, {
      key: runtimeSecret,
      body: { job: jobToken },
    });
    expect(claimed.status).toBe(200);
    expect(claimed.body.session.tools.map(({ name }: { name: string }) => name)).toEqual([
      'job_history',
      request.operation,
    ]);
    const key = claimed.body.turnToken;
    const tool = `${url}/tools/${request.operation}`;
    const body = { toolCallId: 'lookup', input: { slot: '0', input: request.input } };
    expect((await app.request(tool, { key, body })).body).toEqual({ pending: true });
    const action = await broker.invoke(lease, request);
    const child = required(
      await queue.claim(workspaceId, await childId(action.actionId), 'agent-lookup'),
    );
    await queue.complete(child, { status: 'succeeded', output: { name: 'Found' } });
    expect((await app.request(tool, { key, body })).body).toEqual({
      ok: true,
      output: { name: 'Found' },
    });
    expect(await broker.poll(lease, action.actionId)).toMatchObject({
      status: 'done',
      result: { name: 'Found' },
    });
    expect(await broker.poll(lease, visit.actionId)).toMatchObject({ status: 'pending' });
  } finally {
    stop.abort();
    await drive;
  }
});

it('names a Gmail job and lists the mailbox it sends from wherever it is shown', async () => {
  const owner = await member();
  const { workspaceId } = owner;
  const catalog = gmailJobCatalog();
  const sql = db.connect({ role: RUNTIME_ROLE });
  const { grant } = await connectGmailFixture(owner, catalog, sql);
  const accountId = randomUUID();
  await db.owner`insert into source_accounts(id,workspace_id,registration_id,provider,namespace,identity)
    values(${accountId},${workspaceId},${GMAIL.registration},'gmail','ca_fixture','ca_fixture')`;
  await db.owner`update extension_connections set source_account_id=${accountId}
    where workspace_id=${workspaceId}`;
  const jobs = new Jobs(sql, {
    catalog: catalog.runtime,
    approvalSecret: 'job-runtime-test-approval-secret',
  });
  const api = createJobsApi(sql, jobs, { catalog: catalog.runtime, model: false, agent: false });
  const source = `export async function main(): Promise<JobReport> {
    return { ending: { kind: 'finish', outcome: 'Done' }, notes: {}, log: '', changed: false };
  }`;
  const { artifact } = await checkJobPlan(
    source,
    { input: inputSchema, objects: [], tools: [], model: false, agent: false },
    AbortSignal.timeout(10_000),
  );
  const plan = await jobs.createPlan(owner, 'one_off');
  const version = await jobs.createVersion(owner, plan.id, {
    name: 'Pre-treatment reminders',
    description: 'Emails each patient two days before treatment. Stops after the visit.',
    goal: 'Remind each patient with a treatment in the next two days how to prepare for it.',
    completionCriteria: 'Every patient due this week has been reminded once',
    source,
    inputSchema,
    grantCeiling: { records: [], model: false, tools: [grant] },
    limits: { maxRuns: 2, maxDays: 1, maxSends: 1 },
    intentSteps: { send: { scope: 'job', operation: grant.operation } },
  });
  await jobs.recordValidation(workspaceId, plan.id, version.id, {
    status: 'valid',
    sourceDigest: version.source_digest,
    sdkVersion: version.sdk_version,
    artifact: required(artifact),
  });
  const named = {
    name: 'Pre-treatment reminders',
    description: 'Emails each patient two days before treatment. Stops after the visit.',
  };
  // The Composio account ID is not shown: the verified address from the connection is.
  const mailbox = 'Send Gmail messages from operator@example.test';

  // Before Start, the plan page cannot know which mailbox the job will use.
  const before = await api.plan(owner, plan.id);
  expect(before).toMatchObject({ ...named, goal: expect.stringContaining('Remind each') });
  expect(before.versions[0]).toMatchObject({
    ...named,
    permissions: ['Send Gmail messages'],
    access: [
      {
        kind: 'tool',
        role: 'email_send',
        account: 'the owner’s account',
        text: 'Send Gmail messages from the owner’s account',
      },
    ],
  });

  const input = { expectedVersionId: version.id, input: {} };
  const prepared = await api.prepare(owner, plan.id, input);
  expect(prepared).toMatchObject({
    ...named,
    access: [{ kind: 'tool', role: 'email_send', account: 'operator@example.test', text: mailbox }],
  });
  expect(prepared.accounts).toEqual([{ label: 'operator@example.test', provider: 'gmail' }]);
  const { jobId } = await api.start(
    owner,
    plan.id,
    { ...input, approvalProof: prepared.approvalProof },
    'start',
  );

  expect(await api.job(owner, jobId)).toMatchObject({
    ...named,
    goal: expect.stringContaining('Remind each'),
    access: [{ kind: 'tool', role: 'email_send', account: 'operator@example.test', text: mailbox }],
  });
  expect((await api.listJobs(owner, { limit: 10 })).items).toEqual([
    expect.objectContaining({ id: jobId, ...named }),
  ]);
  expect((await api.listPlans(owner, { limit: 10 })).items).toEqual([
    expect.objectContaining({ id: plan.id, ...named }),
  ]);

  // A shared automation that sends from this member's mailbox names it only to
  // that member and an Admin.
  const boss = await member({ workspaceId, role: 'editor' });
  const colleague = await member({ workspaceId, role: 'editor' });
  await db.owner.begin(async (tx) => {
    await tx`update job_plan_versions v set grant_ceiling=v.grant_ceiling||jsonb_build_object(
        'triggerMember',jsonb_build_object('userId',${boss.userId}::text,'accounts',j.authority->'accounts'))
      from jobs j where j.id=${jobId} and v.id=${version.id}`;
    // The job itself keeps its own kind: only the plan is read below.
    await tx`set local session_replication_role=replica`;
    await tx`update job_plans set kind='shared',owner_user_id=null,status='active',
      active_version_id=${version.id} where id=${plan.id}`;
  });
  const mailboxes = async (caller: typeof owner) =>
    JSON.stringify(await getAutomationOverview(sql, caller, plan.id)).includes(
      'operator@example.test',
    );
  expect(await mailboxes(owner)).toBe(true);
  expect(await mailboxes(boss)).toBe(true);
  expect(await mailboxes(colleague)).toBe(false);
});

it('limits a focused job to one family, including related records, evidence and writes', async () => {
  const owner = await member();
  const { workspaceId } = owner;
  const sql = db.connect({ role: RUNTIME_ROLE });
  await starter(sql, owner);
  await inWorkspace(sql, workspaceId, async (tx) => {
    const changed = await runSchemaChange(tx, {
      workspaceId,
      actor: owner.actor,
      scopes: ['admin', 'schema:write'],
      operations: [
        {
          op: 'create_field',
          object: 'task',
          field: { name: 'calendarEntryId', label: 'Calendar entry', type: 'text' },
        },
        {
          op: 'create_field',
          object: 'person',
          field: {
            name: 'parent',
            label: 'Parent',
            type: 'relation',
            settings: { targetObject: 'person', inverseField: 'children' },
          },
        },
      ],
    });
    expect(changed.status).toBe('applied');
  });
  const makePerson = async (name: string, parent?: string) =>
    (
      await createRecord(sql, owner, 'person', {
        name: { first: name },
        emails: `${name}@example.test`,
        ...(parent ? { parent } : {}),
      })
    ).id;
  const parent = await makePerson('parent');
  const focus = await makePerson('focus', parent);
  const sibling = await makePerson('sibling', parent);
  const child = await makePerson('child', focus);
  const stranger = await makePerson('stranger');
  const makeTask = async (person: string) =>
    (await createRecord(sql, owner, 'task', { title: 'Follow up', person })).id;
  const firstTask = await makeTask(focus);
  const parentTask = await makeTask(parent);
  const strangerTask = await makeTask(stranger);
  const siblingTask = await makeTask(sibling);
  const log = async (about: string[]) => {
    const event = await logEventFor(sql, owner, {
      type: 'conversation',
      channel: 'api',
      occurredAt: new Date().toISOString(),
      title: 'Message',
      summary: 'Test conversation',
      fields: {},
      participants: [],
      about,
    });
    await db.owner`insert into event_bodies(workspace_id,event_id,occurred_at,body,search)
      values(${workspaceId},${event.id},now(),'Test evidence',to_tsvector('simple','Test evidence'))`;
    return event.id;
  };
  const directEvent = await log([focus]);
  const parentEvent = await log([parent]);
  const groupEvent = await log([focus, stranger]);
  const otherEvent = await log([stranger]);
  const schema = await inWorkspace(sql, workspaceId, (tx) => getSchema(tx, workspaceId));
  const personObject = required(schema.objectsByName.get('person'));
  const taskObject = required(schema.objectsByName.get('task'));
  const eventObject = required(schema.objectsByName.get('conversation'));
  const jobs = new Jobs(sql, { approvalSecret: 'job-family-test-approval-secret' });
  const engine = new JobEngine(sql, 'job-family-test-ending-secret');
  const plan = required(await jobs.createPlan(owner, 'one_off'));
  const source = `export async function main(): Promise<JobReport> {
    return { ending: {kind: 'finish', outcome: 'done'}, notes:{}, log:'Done', changed:false };
  }`;
  await expect(
    jobs.createVersion(owner, plan.id, {
      name: 'Invalid family',
      goal: 'Follow up',
      completionCriteria: 'Done',
      source,
      inputSchema,
      grantCeiling: { fence: { family: ['not_a_relation'] }, records: [], model: false, tools: [] },
      limits: { maxRuns: 1, maxDays: 1, maxSends: 0 },
      intentSteps: {},
    }),
  ).rejects.toMatchObject({ code: 'invalid_job_spec' });
  await expect(
    jobs.createVersion(owner, plan.id, {
      name: 'Unsupported input keyword',
      goal: 'Follow up',
      completionCriteria: 'Done',
      source,
      inputSchema: {
        type: 'object',
        properties: { purpose: { type: 'string', minLength: 1 } },
        additionalProperties: false,
      } as never,
      grantCeiling: { records: [], model: false, tools: [] },
      limits: { maxRuns: 1, maxDays: 1, maxSends: 0 },
      intentSteps: {},
    }),
  ).rejects.toMatchObject({
    code: 'invalid_job_spec',
    message: expect.stringMatching(/inputSchema\.properties\.purpose: .*minLength/),
  });
  const version = required(
    await jobs.createVersion(owner, plan.id, {
      name: 'Family follow-up',
      goal: 'Follow up',
      completionCriteria: 'Done',
      source,
      inputSchema,
      grantCeiling: {
        fence: {
          outsideContacts: [imaging],
          calendarEntryField: required(taskObject.fieldsByName.get('calendarEntryId')?.id),
          family: ['parent', 'children'].map(
            (name) => required(personObject.fieldsByName.get(name)).key,
          ),
        },
        model: false,
        tools: [],
        records: [
          ...[personObject, taskObject, eventObject].flatMap(({ id }) =>
            ['records.get', 'records.query'].map((operation) => ({ operation, objectTypeId: id })),
          ),
          { operation: 'records.patch', objectTypeId: personObject.id },
          { operation: 'records.patch', objectTypeId: taskObject.id },
          { operation: 'records.upsert', objectTypeId: taskObject.id },
          { operation: 'records.remember', objectTypeId: personObject.id },
        ],
      },
      limits: { maxRuns: 2, maxDays: 1, maxSends: 0 },
      intentSteps: {
        task: { scope: 'batch', operation: 'records.patch' },
        create: { scope: 'batch', operation: 'records.upsert' },
        person: { scope: 'batch', operation: 'records.patch' },
        fact: { scope: 'batch', operation: 'records.remember' },
      },
    }),
  );
  const checked = required(
    (
      await checkJobPlan(
        source,
        { input: inputSchema, objects: [], tools: [], model: false },
        AbortSignal.timeout(10_000),
      )
    ).artifact,
  );
  await jobs.recordValidation(workspaceId, plan.id, version.id, {
    status: 'valid',
    sourceDigest: version.source_digest,
    sdkVersion: version.sdk_version,
    artifact: checked,
  });
  await expect(
    jobs.prepareStart(owner, plan.id, { expectedVersionId: version.id, input: {} }),
  ).rejects.toMatchObject({ code: 'invalid_job_spec' });
  const input = { expectedVersionId: version.id, input: {}, focusRecordId: focus };
  const prepared = await jobs.prepareStart(owner, plan.id, input);
  expect(prepared.permissions.join(' ')).toContain('Family only');
  expect(prepared.permissions.join(' ')).toContain('Example Imaging <scans@example.com>');
  const sample = await jobs.preview(owner, plan.id, version.id, {
    input: {},
    focusRecordId: focus,
  });
  expect(sample.permissions.join(' ')).toContain('Example Imaging <scans@example.com>');
  expect(
    await processJobPreview(sql, workspaceId, async ({ preview, version }) => {
      expect(version.grant_ceiling.fence?.outsideContacts).toEqual([imaging]);
      expect(preview.record?.id).toBe(focus);
      expect(JSON.stringify(preview.record)).not.toContain(imaging.email);
      return { evidence: { status: 'complete', ending: 'finish', operations: [] } };
    }),
  ).toBe(true);
  const accepted = await jobs.start(
    owner,
    plan.id,
    { ...input, approvalProof: prepared.approvalProof },
    'start-family',
  );
  const jobId = required(accepted.jobId);
  await inWorkspace(sql, workspaceId, async (tx) => {
    for (const recordId of [directEvent, groupEvent])
      await routeJobDelivery(tx, workspaceId, {
        planId: plan.id,
        sourceKind: 'record_event',
        sourceScope: 'test',
        sourceId: recordId,
        kind: 'event',
        jobIds: [jobId],
        payload: { recordId },
      });
  });
  const { lease } = required(await engine.claim(workspaceId, jobId));
  const denyTool = async () => {
    throw new Error('fixture has no tools');
  };
  const broker = new JobActionBroker({
    sql,
    engine,
    tool: { enqueue: denyTool, retry: denyTool },
    recordWrite: jobRecordActions(sql),
  });
  const runtime = await broker.context(lease);
  expect(runtime.deliveries).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'event', payload: { recordId: directEvent } }),
    ]),
  );
  expect(JSON.stringify(runtime.deliveries)).not.toContain(groupEvent);
  const get = (object: string, id: string) =>
    broker.read(lease, { operation: 'records.get', args: { object, id } });
  const query = (object: string, filter: Record<string, string> = {}) =>
    broker.read(lease, { operation: 'records.query', args: { object, filter } });
  expect(await get('person', stranger)).toBeNull();
  expect(await get('person', sibling)).toBeNull();
  expect(await get('person', parent)).toMatchObject({ id: parent, children: [focus] });
  expect(await query('person')).toMatchObject({ count: 3 });
  expect(await query('task')).toMatchObject({
    count: 2,
    records: expect.arrayContaining([
      expect.objectContaining({ id: firstTask }),
      expect.objectContaining({ id: parentTask }),
    ]),
  });
  for (const id of [siblingTask, strangerTask]) expect(await get('task', id)).toBeNull();
  expect(await query('conversation')).toMatchObject({ count: 2 });
  for (const id of [groupEvent, otherEvent]) {
    expect(await get('conversation', id)).toBeNull();
    expect(
      await broker.read(lease, {
        operation: 'events.content',
        args: { object: 'conversation', id },
      }),
    ).toBeNull();
  }
  for (const id of [directEvent, parentEvent]) {
    expect(
      await broker.read(lease, {
        operation: 'events.content',
        args: { object: 'conversation', id },
      }),
    ).toBe('Test evidence');
  }
  for (const operation of ['records.context', 'records.timeline'] as const) {
    const result = JSON.stringify(
      await broker.read(lease, { operation, args: { object: 'person', id: focus } }),
    );
    for (const hidden of [sibling, stranger, siblingTask, strangerTask, groupEvent, otherEvent])
      expect(result).not.toContain(hidden);
    expect(
      await broker.read(lease, { operation, args: { object: 'person', id: stranger } }),
    ).toBeNull();
  }
  const write = (
    step: string,
    item: string,
    operation: string,
    object: string,
    values: Record<string, string>,
    id?: string,
  ) =>
    broker.invoke(lease, {
      kind: 'record_write',
      operation,
      intent: { scope: 'batch', step, item },
      input: { object, values, ...(id ? { id } : {}) },
    });
  await expect(
    write('person', 'email', 'records.patch', 'person', { emails: 'outside@example.test' }, focus),
  ).rejects.toMatchObject({ code: 'job_family_fence' });
  await expect(
    write('person', 'parent', 'records.patch', 'person', { parent: stranger }, focus),
  ).rejects.toMatchObject({ code: 'job_family_fence' });
  await expect(
    write('task', 'outside', 'records.patch', 'task', { title: 'Changed' }, strangerTask),
  ).rejects.toMatchObject({ code: 'job_family_fence' });
  await expect(
    write('task', 'owner', 'records.patch', 'task', { person: stranger }, firstTask),
  ).rejects.toMatchObject({ code: 'job_family_fence' });
  await expect(
    write('create', 'outside', 'records.upsert', 'task', { title: 'Outside', person: stranger }),
  ).rejects.toMatchObject({ code: 'job_family_fence' });
  await expect(
    write('create', 'no-owner', 'records.upsert', 'task', { title: 'Outside' }),
  ).rejects.toMatchObject({ code: 'job_family_fence' });
  await expect(
    write('task', 'allowed', 'records.patch', 'task', { title: 'Updated' }, firstTask),
  ).resolves.toMatchObject({ status: 'done' });
  const created = await write('create', 'allowed', 'records.upsert', 'task', {
    title: 'Created',
    person: child,
  });
  expect(created).toMatchObject({ status: 'done' });
  expect(await query('task')).toMatchObject({ count: 3 });
  await expect(
    broker.invoke(lease, {
      kind: 'record_write',
      operation: 'records.remember',
      intent: { scope: 'batch', step: 'fact', item: 'allowed' },
      input: { object: 'person', id: focus, text: 'Prefers mornings' },
    }),
  ).resolves.toMatchObject({ status: 'done' });
  await inWorkspace(sql, workspaceId, async (tx) => {
    const scope = required(await familyScope(tx, lease));
    expect(scope.family.sort()).toEqual([focus, parent, child].sort());
    await restrictFamily(tx, scope);
    expect(await tx`select id from records where id=${stranger}`).toEqual([]);
    expect(await tx`select event_id from event_bodies where event_id=${groupEvent}`).toEqual([]);
    expect(
      await tx`update records set label='Forbidden' where id=${stranger} returning id`,
    ).toEqual([]);
  });
  // A normal transaction on the same connection has no fence.
  expect(
    await inWorkspace(sql, workspaceId, (tx) => tx`select id from records where id=${stranger}`),
  ).toEqual([{ id: stranger }]);
  // An ordinary CRM patch may move a task while a fenced write waits on its row.
  const racingTask = await makeTask(focus);
  const held = await holdLock(
    db,
    (tx) => tx`select id from records where id=${racingTask} for no key update`,
  );
  try {
    const moved = patchRecord(sql, owner, racingTask, { values: { person: stranger } });
    await lockWaiters(db, 1);
    const waiting = write(
      'task',
      'racing',
      'records.patch',
      'task',
      { title: 'Forbidden' },
      racingTask,
    ).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await lockWaiters(db, 2);
    await held.release();
    await moved;
    expect(await waiting).toMatchObject({ error: { code: 'job_family_fence' } });
    expect(await get('task', racingTask)).toBeNull();
  } finally {
    await held.release();
  }
  // Provider rules are exercised against real family and booking records.
  const bookingEntry = async (id: string) => {
    const entry = await createRecord(sql, owner, 'calendarEntry', {
      title: 'Fictional booking',
      startsAt: '2031-01-01T10:00:00Z',
      endsAt: '2031-01-01T11:00:00Z',
    });
    await db.owner`insert into event_links(workspace_id,event_id,position,handle,record_id,link,role)
      values(${workspaceId},${entry.id},0,${id === focus ? 'focus@example.test' : 'stranger@example.test'},${id},'participant','attendee')`;
    return entry.id;
  };
  const guestless = async () =>
    (
      await createRecord(sql, owner, 'calendarEntry', {
        title: 'Guestless booking',
        startsAt: '2031-01-01T10:00:00Z',
        endsAt: '2031-01-01T11:00:00Z',
      })
    ).id;
  const ownGuestless = await guestless();
  const outsideGuestless = await guestless();
  const forgedGuestless = await guestless();
  await patchRecord(sql, owner, firstTask, { values: { calendarEntryId: ownGuestless } });
  await patchRecord(sql, owner, strangerTask, { values: { calendarEntryId: outsideGuestless } });
  await expect(
    write(
      'task',
      'forged-entry',
      'records.patch',
      'task',
      { calendarEntryId: forgedGuestless },
      parentTask,
    ),
  ).resolves.toMatchObject({ status: 'done' });
  const ours = await bookingEntry(focus);
  const theirs = await bookingEntry(stranger);
  const calendarAccount: JobAccountBinding = {
    provider: 'google-calendar',
    registrationId: GOOGLE_CALENDAR_REGISTRATION_ID,
    installationId: randomUUID(),
    connectionId: null,
    ownerId: null,
    generation: null,
  };
  const gmailAccount: JobAccountBinding = {
    ...calendarAccount,
    provider: 'gmail',
    registrationId: GMAIL.registration,
  };
  const check = (
    operation: string,
    resolved_input: JobEffectRequest['input'],
    account_binding: JobAccountBinding,
  ) =>
    inWorkspace(sql, workspaceId, (tx) =>
      checkFamilyTool(tx, lease, { operation, resolved_input, account_binding }),
    );
  await expect(
    check(
      'google_calendar_create_event',
      { guests: [{ person: parent }, { email: 'focus@example.test' }] },
      calendarAccount,
    ),
  ).resolves.toBeUndefined();
  await expect(
    check(
      'google_calendar_create_event',
      { guests: [{ email: 'stranger@example.test' }] },
      calendarAccount,
    ),
  ).rejects.toMatchObject({ code: 'job_family_fence' });
  await expect(
    check('google_calendar_update_event', { entry: ownGuestless }, calendarAccount),
  ).resolves.toBeUndefined();
  await expect(
    check('google_calendar_create_event', { guests: [{ email: imaging.email }] }, calendarAccount),
  ).rejects.toMatchObject({ code: 'job_family_fence' });
  for (const entry of [outsideGuestless, forgedGuestless]) {
    await expect(
      check('google_calendar_update_event', { entry }, calendarAccount),
    ).rejects.toMatchObject({ code: 'job_family_fence' });
  }
  await patchRecord(sql, owner, strangerTask, { values: { calendarEntryId: ownGuestless } });
  await expect(
    check('google_calendar_update_event', { entry: ownGuestless }, calendarAccount),
  ).rejects.toMatchObject({ code: 'job_family_fence' });
  await expect(
    check('google_calendar_update_event', { entry: ours }, calendarAccount),
  ).resolves.toBeUndefined();
  await expect(
    check('google_calendar_update_event', { entry: theirs }, calendarAccount),
  ).rejects.toMatchObject({ code: 'job_family_fence' });
  await db.owner`insert into event_links(workspace_id,event_id,position,handle,link,role)
    values(${workspaceId},${ours},1,'unknown-guest@example.test','participant','attendee')`;
  await expect(
    check('google_calendar_update_event', { entry: ours }, calendarAccount),
  ).rejects.toMatchObject({ code: 'job_family_fence' });
  await expect(
    check(
      'gmail_send_email',
      { to: ['parent@example.test'], cc: ['focus@example.test'], reply: null },
      gmailAccount,
    ),
  ).resolves.toBeUndefined();
  await expect(
    check(
      'gmail_send_email',
      { to: ['parent@example.test'], cc: ['stranger@example.test'], reply: null },
      gmailAccount,
    ),
  ).rejects.toMatchObject({ code: 'job_family_fence' });
  await expect(
    check(
      'gmail_send_email',
      { to: ['focus@example.test'], cc: [], reply: { messageId: 'outside', threadId: 'outside' } },
      gmailAccount,
    ),
  ).rejects.toMatchObject({ code: 'job_family_fence' });

  // The run fails for good. Its writes come back to the next run instead of repeating.
  let failing = lease;
  while ((await engine.fail(failing, 'runner_crashed')).retrying)
    failing = required(await engine.claim(workspaceId, jobId)).lease;
  await jobs.retry(owner, jobId);
  const again = required(await engine.claim(workspaceId, jobId));
  expect(again.run.id).not.toBe(lease.runId);
  const rewrite = (title: string) =>
    broker.invoke(again.lease, {
      kind: 'record_write',
      operation: 'records.upsert',
      intent: { scope: 'batch', step: 'create', item: 'allowed' },
      input: { object: 'task', values: { title, person: child } },
    });
  expect(await rewrite('Created')).toEqual(created);
  await expect(rewrite('Created again')).rejects.toMatchObject({ code: 'intent_conflict' });
  expect(
    await db.owner`select id from records where workspace_id=${workspaceId}
      and label in ('Created','Created again')`,
  ).toHaveLength(1);

  // The relation was valid when the preview was queued. Removing it before
  // execution must settle the refused preview and let the next one run.
  const refused = await jobs.preview(owner, plan.id, version.id, {
    input: {},
    focusRecordId: focus,
  });
  const otherPlan = required(await jobs.createPlan(owner, 'one_off'));
  const otherVersion = required(
    await jobs.createVersion(owner, otherPlan.id, {
      name: 'Another preview',
      goal: 'Done',
      completionCriteria: 'Done',
      source,
      inputSchema,
      grantCeiling: { records: [], model: false, tools: [] },
      limits: { maxRuns: 1, maxDays: 1, maxSends: 0 },
      intentSteps: {},
    }),
  );
  await jobs.recordValidation(workspaceId, otherPlan.id, otherVersion.id, {
    status: 'valid',
    sourceDigest: otherVersion.source_digest,
    sdkVersion: otherVersion.sdk_version,
    artifact: checked,
  });
  const allowed = await jobs.preview(owner, otherPlan.id, otherVersion.id, { input: {} });
  await inWorkspace(sql, workspaceId, async (tx) => {
    const removed = await runSchemaChange(tx, {
      workspaceId,
      actor: owner.actor,
      scopes: ['admin', 'schema:write'],
      operations: [{ op: 'delete_field', object: 'person', field: 'parent' }],
    });
    expect(removed.status).toBe('applied');
  });
  const execute = vi.fn(async () => ({
    evidence: { status: 'complete' as const, ending: 'finish' as const, operations: [] },
  }));
  await processJobPreview(sql, workspaceId, execute);
  expect(execute).not.toHaveBeenCalled();
  expect(await db.owner`select status from job_previews where id=${refused.id}`).toEqual([
    { status: 'failed' },
  ]);
  await processJobPreview(sql, workspaceId, execute);
  expect(execute).toHaveBeenCalledOnce();
  expect(await db.owner`select status from job_previews where id=${allowed.id}`).toEqual([
    { status: 'complete' },
  ]);
}, 30_000);
