import { randomUUID } from 'node:crypto';
import { RETAINER_READ_TOOL_NAMES } from '@retainer/agent';
import { agentClient } from '@retainer/extension';
import { afterEach, beforeAll, expect, it } from 'vitest';
import {
  completeTask,
  deliverTask,
  expireTasks,
  lockTaskForEnding,
  type TaskResult,
} from '../../src/agent-runtime/tasks.js';
import { AgentTaskDispatcher } from '../../src/agent-sessions/dispatch.js';
import { agentMaintenance } from '../../src/agent-sessions/maintenance.js';
import { inWorkspace, lockExtension, type Tx } from '../../src/db/tx.js';
import { createExtensionControlApp } from '../../src/extension-control/app.js';
import { cancelRuns } from '../../src/extension-runtime/locks.js';
import { ExtensionQueue } from '../../src/extension-runtime/queue.js';
import type { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { ChangeMaintenance } from '../../src/worker/changes.js';
import { ExecutionRegistry, ExtensionExecutor } from '../../src/worker/extensions.js';
import { RUNTIME_SECRET } from '../helpers/agent.js';
import { startTestApp } from '../helpers/app.js';
import { holdLock, lockWaiters, useTestDatabase } from '../helpers/db.js';
import { extensionFixture } from '../helpers/extensions.js';
import { testRunTokens } from '../helpers/model.js';

/** As every production path does: the caller's locks, then the task. */
const completeAsCaller = async (tx: Tx, sessionId: string, result: TaskResult) => {
  await lockTaskForEnding(tx, sessionId);
  return completeTask(tx, sessionId, result);
};

/**
 * An extension waits for a task. These tests exercise Postgres and
 * the agent runtime played through its own routes.
 */
const db = useTestDatabase(),
  workspaces: string[] = [];
let tokens: RunTokens;
beforeAll(async () => {
  ({ tokens } = await testRunTokens());
});
afterEach(async () => {
  if (workspaces.length)
    await db.owner`delete from workspaces where id=any(${workspaces.splice(0)}::uuid[])`;
});

const OUTPUT = {
  type: 'object',
  properties: { round: { type: 'string' } },
  required: ['round'],
} as const;

/** Reads the record live, returns early on "Stop", then asks the agent. */

const runtimeBase = (id: string) => `/v1/agent/runtime/sessions/${id}`;

/** The agent runtime's side of a task job: claim with the job token. */
async function claimJob(
  s: Pick<Awaited<ReturnType<typeof extensionSetup>>, 'app' | 'dispatcher' | 'delivered'>,
  taskId: string,
) {
  s.delivered.length = 0;
  await s.dispatcher.tick();
  const delivery = s.delivered.find((d) => d.sessionId === taskId);
  if (!delivery) throw new Error('not delivered');
  const res = await s.app.request(`${runtimeBase(taskId)}/claim`, {
    key: RUNTIME_SECRET,
    body: { job: delivery.jobToken },
  });
  return res as {
    status: number;
    body: {
      turnToken: string;
      deadline: string;
      session: {
        kind: string;
        firstTurn: boolean;
        systemBlocks: string[];
        tools: { name: string }[];
      };
      task: { firstMessage: string; outputSchema: unknown; repaired: boolean };
      limits: { maxSteps: number; maxToolCalls: number };
    };
  };
}

const close = (
  s: Pick<Awaited<ReturnType<typeof extensionSetup>>, 'app'>,
  id: string,
  turnToken: string,
  body: Record<string, unknown>,
) =>
  s.app.request(`${runtimeBase(id)}/close`, {
    key: turnToken,
    body: { errorCode: null, durationMs: 1000, ...body },
  });

const report = (
  s: Pick<Awaited<ReturnType<typeof extensionSetup>>, 'app'>,
  id: string,
  turnToken: string,
  stepId: string,
  toolCalls = 0,
) =>
  s.app.request(`${runtimeBase(id)}/report`, {
    key: turnToken,
    body: {
      stepId,
      usage: { input: 40, cacheRead: 0, cacheWrite: 0, output: 7 },
      webSearches: 0,
      toolCalls,
      finishReason: 'tool-calls',
    },
  });

async function extensionSetup() {
  const fnId = randomUUID(),
    installId = randomUUID();
  const manifest = extensionFixture({
    functions: [
      {
        universalId: installId,
        name: 'setup',
        description: 'Agent fixture setup',
        handlerDigest: 'b'.repeat(64),
        timeoutSeconds: 60,
        trigger: { kind: 'install' },
        inputSchema: { type: 'object', additionalProperties: false },
      },
      {
        universalId: fnId,
        name: 'enrich',
        description: 'Asks the agent',
        handlerDigest: 'b'.repeat(64),
        timeoutSeconds: 60,
        trigger: { kind: 'job' } as never,
        inputSchema: {
          type: 'object',
          properties: { company: { type: 'string' } },
          additionalProperties: false,
        },
        uses: ['agent'],
        agent: { tools: ['retainer.read'] },
      },
    ],
  });
  const catalog = new ExtensionCatalog([
      { manifest, actorCeiling: 'integration', runtimeEnabled: true },
    ]),
    release = catalog.get(manifest.universalId, manifest.version);
  const app = startTestApp(db, {
    extensionCatalog: catalog,
    extensionActivation: new Set([release.digest]),
    runTokens: tokens,
    agent: { runtimeSecret: RUNTIME_SECRET, readStoreUrl: db.url },
  });
  const { workspace, keys } = await app.setupWorkspace(
    { name: `Agent ext ${randomUUID()}` },
    { admin: { actor: { type: 'user', id: 'admin', name: 'Ada' }, scopes: ['admin'] } },
  );
  workspaces.push(workspace.id);
  const input = {
    registrationId: manifest.universalId,
    version: manifest.version,
    settings: {},
  };
  const plan = await app.request('/v1/extensions/preview', { key: keys.admin, body: input });
  const installed = await app.request('/v1/extensions', {
    key: keys.admin,
    body: { ...input, planDigest: plan.body.planDigest },
    headers: { 'Idempotency-Key': randomUUID() },
  });
  expect(installed.status, JSON.stringify(installed.body)).toBe(201);
  const installationId = installed.body.id as string;
  const queue = new ExtensionQueue(app.sql, catalog.runtime);
  const [pending] = await db.owner<{ id: string }[]>`
      select id from extension_jobs where installation_id=${installationId} and trigger_kind='install'`;
  const setupRun = await queue.claim(workspace.id, pending?.id as string, 'setup');
  if (!setupRun) throw new Error('setup missing');
  await queue.complete(setupRun, { status: 'succeeded' });
  const start = async () => {
    const { id } = await queue.enqueue(workspace.id, installationId, {
      functionId: fnId,
      input: { company: 'Acme' },
      dedupeKey: randomUUID(),
    });
    const job = await queue.claim(workspace.id, id, 'worker');
    if (!job) throw new Error('job not claimed');
    const runToken = await tokens.issue(app.sql, job, manifest.universalId, job.scopes);
    const client = agentClient(
      { apiOrigin: 'http://retainer.test', runToken, installationId },
      app.inProcessFetch as typeof fetch,
    );
    return { job, client, runToken };
  };
  const park = async () => {
    const { job, client } = await start();
    const { taskId } = await client.start(request);
    await queue.complete(job, { status: 'succeeded', wait: taskId });
    return { job, taskId };
  };
  const delivered: { sessionId: string; jobToken: string }[] = [];
  const dispatcher = new AgentTaskDispatcher(
    app.sql,
    db.connect({ role: 'retainer_executor', max: 1 }),
    {
      deliverCustomer: async () => {},

      deliver: async (task) => {
        delivered.push(task);
      },
    },
  );
  return {
    app,
    catalog,
    manifest,
    workspace: workspace.id,
    keys,
    installationId,
    queue,
    start,
    park,
    dispatcher,
    delivered,
  };
}
const request = {
  instructions: 'Find the funding round.',
  input: { company: 'Acme' },
  tools: ['retainer.read' as const],
  output: OUTPUT,
};

it('stages a task through the extension control app when agent tasks are enabled', async () => {
  const e = await extensionSetup();
  const { job, runToken } = await e.start();
  const stage = (agent?: { runtimeSecret?: string; tasks?: boolean }) =>
    createExtensionControlApp({
      sql: e.app.sql,
      extensionCatalog: e.catalog,
      runTokens: tokens,
      ...(agent && { agent }),
    }).request(`/v1/extensions/${e.installationId}/runtime/agent-tasks`, {
      method: 'POST',
      headers: { authorization: `Bearer ${runToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(request),
    });

  for (const agent of [
    undefined,
    { tasks: true },
    { runtimeSecret: RUNTIME_SECRET, tasks: false },
  ]) {
    const unavailable = await stage(agent);
    expect(unavailable.status).toBe(409);
    expect(await unavailable.json()).toMatchObject({ error: { code: 'agent_unavailable' } });
  }
  expect(await db.owner`select 1 from agent_tasks where extension_job_id = ${job.jobId}`).toEqual(
    [],
  );

  const staged = await stage({ runtimeSecret: RUNTIME_SECRET, tasks: true });
  expect(staged.status).toBe(201);
  const { taskId } = (await staged.json()) as { taskId: string };
  expect(await db.owner`select state from agent_tasks where session_id = ${taskId}`).toEqual([
    { state: 'staged' },
  ]);
  await e.queue.complete(job, { status: 'succeeded', wait: taskId });
  const claimed = await claimJob(e, taskId);
  expect(claimed.status).toBe(200);
  expect(claimed.body.session.tools.map(({ name }) => name)).toEqual(RETAINER_READ_TOOL_NAMES);
});

it('stages a task until the invocation waits, then resumes it once with the answer', async () => {
  const e = await extensionSetup();
  const { job, client } = await e.start();
  const { taskId } = await client.start(request);
  const [staged] = await db.owner<
    { state: string }[]
  >`select state from agent_tasks where session_id = ${taskId}`;
  expect(staged?.state).toBe('staged');
  const due = await db.connect({ role: 'retainer_executor', max: 1 })<{ session_id: string }[]>`
      select session_id from retainer_agent_tasks_due(100)`;
  expect(due.map((row) => row.session_id)).not.toContain(taskId);

  const waited = await e.queue.complete(job, { status: 'succeeded', wait: taskId });
  expect(waited.status).toBe('waiting');
  const [parked] = await db.owner<{ status: string; agent_task_id: string }[]>`
      select status, agent_task_id from extension_jobs where id = ${job.jobId}`;
  expect(parked).toMatchObject({ status: 'waiting', agent_task_id: taskId });

  // A change-triggered invocation's pinned change reaches the answer's call too.
  await db.owner`update extension_jobs set change_snapshot = '{"position": "7"}' where id = ${job.jobId}`;
  const done = () =>
    inWorkspace(e.app.sql, e.workspace, (tx) =>
      completeAsCaller(tx, taskId, { status: 'completed', answer: { round: 'Series A' } }),
    );
  await Promise.all([done(), done()]);
  const children = await db.owner<{ status: string; input: unknown; change_snapshot: unknown }[]>`
      select status, input, change_snapshot from extension_jobs where agent_task_id = ${taskId} and id <> ${job.jobId}`;
  expect(children).toHaveLength(1);
  expect(children[0]).toMatchObject({
    status: 'queued',
    input: { company: 'Acme' },
    change_snapshot: { position: '7' },
  });
  const [parent] = await db.owner<{ status: string }[]>`
      select status from extension_jobs where id = ${job.jobId}`;
  expect(parent?.status).toBe('succeeded');
});

it('delivers an extension task and resumes the invocation without a routine worker', async () => {
  const e = await extensionSetup();
  const { job, client } = await e.start();
  const { taskId } = await client.start(request);
  await e.queue.complete(job, { status: 'succeeded', wait: taskId });

  const discovery = db.connect({ role: 'retainer_executor', max: 1 });
  const worker = new ChangeMaintenance(
    e.app.sql,
    discovery,
    undefined,
    undefined,
    agentMaintenance(e.app.sql, discovery, e.dispatcher),
  );
  expect((await worker.tick()).failed).toBe(0);
  const delivery = e.delivered.find(({ sessionId }) => sessionId === taskId);
  if (!delivery) throw new Error('the extension task was not delivered');

  const claimed = await e.app.request(`${runtimeBase(taskId)}/claim`, {
    key: RUNTIME_SECRET,
    body: { job: delivery.jobToken },
  });
  expect(claimed.status).toBe(200);
  const answer = { round: 'Series A' };
  expect(
    (await close(e, taskId, claimed.body.turnToken, { status: 'completed', answer })).status,
  ).toBe(200);
  expect(
    await db.owner`select state, answer from agent_tasks where session_id = ${taskId}`,
  ).toEqual([{ state: 'completed', answer }]);

  const children = await db.owner<{ id: string; status: string }[]>`
      select id, status from extension_jobs where agent_task_id = ${taskId} and id <> ${job.jobId}`;
  expect(children).toHaveLength(1);
  const [child] = children;
  expect(child?.status).toBe('queued');
  if (!child) throw new Error('the extension invocation was not resumed');
  const fn = e.manifest.functions.find(({ universalId }) => universalId === job.functionId);
  if (!fn) throw new Error('the fixture function is missing');
  const resumed = await e.queue.claim(e.workspace, child.id, 'test-extension-worker');
  if (!resumed) throw new Error('the resumed invocation was not claimable');
  const answers: unknown[] = [];
  const executor = new ExtensionExecutor({
    sql: e.app.sql,
    discoverySql: discovery,
    catalog: e.catalog,
    registry: new ExecutionRegistry([
      {
        registrationId: job.registrationId,
        releaseDigest: job.releaseDigest,
        functionId: job.functionId,
        handlerDigest: fn.handlerDigest,
        packageDigest: e.manifest.packageDigest,
        runtimeVersion: 'node24',
        driverTarget: 'test-extension-worker',
      },
    ]),
    tokens,
    driver: {
      invoke: async (_executable, invocation) => {
        answers.push(invocation.agentResult);
        return { status: 'succeeded' };
      },
    },
    apiOrigin: 'http://retainer.test',
    owner: 'test-extension-worker',
  });
  expect(await executor.execute(resumed)).toBe('succeeded');
  expect(answers).toEqual([{ taskId, status: 'completed', answer }]);
});

it('expires overdue extension tasks before attempting more deliveries', async () => {
  const e = await extensionSetup();
  const { job, client } = await e.start();
  const { taskId } = await client.start(request);
  await e.queue.complete(job, { status: 'succeeded', wait: taskId });
  await db.owner`update agent_tasks set expires_at = now() - interval '1 second' where session_id = ${taskId}`;

  const discovery = db.connect({ role: 'retainer_executor', max: 1 });
  let stateAtDispatch: { state: string; code: string } | undefined;
  const maintenance = agentMaintenance(e.app.sql, discovery, {
    tick: async () => {
      [stateAtDispatch] = await db.owner<{ state: string; code: string }[]>`
          select state, code from agent_tasks where session_id = ${taskId}`;
      return { delivered: 0 };
    },
  });
  expect(await maintenance(Date.now() + 10_000)).toBe(0);
  expect(stateAtDispatch).toEqual({ state: 'failed', code: 'timed_out' });
});

it('keeps a running extension task whose last delivery renewed its lease while expiry waited', async () => {
  const e = await extensionSetup();
  const { taskId } = await e.park();
  expect((await claimJob(e, taskId)).status).toBe(200);
  await db.owner`update agent_tasks set attempts = 3, lease_until = now() - interval '1 second' where session_id = ${taskId}`;
  const holder = await holdLock(
    db,
    (tx) => lockExtension(tx, e.workspace, e.manifest.universalId),
    async (tx) => {
      await tx`update agent_tasks set lease_until = now() + interval '10 minutes' where session_id = ${taskId}`;
    },
  );
  const expiring = expireTasks(e.app.sql, e.workspace);
  await lockWaiters(db, 1).finally(() => holder.release());
  await expiring;
  expect(await db.owner`select state, code from agent_tasks where session_id = ${taskId}`).toEqual([
    { state: 'running', code: null },
  ]);
});

it('reserves an extension task delivery while its caller is locked', async () => {
  const e = await extensionSetup();
  const { taskId } = await e.park();
  const holder = await holdLock(db, (tx) => lockExtension(tx, e.workspace, e.manifest.universalId));
  const delivery = await inWorkspace(e.app.sql, e.workspace, async (tx) => {
    await tx`set local lock_timeout = '1s'`;
    return deliverTask(tx, taskId);
  }).finally(() => holder.release());
  expect(delivery?.attempt).toBe(1);
  expect(
    (
      await e.app.request(`${runtimeBase(taskId)}/claim`, {
        key: RUNTIME_SECRET,
        body: { job: delivery?.jobToken },
      })
    ).status,
  ).toBe(200);
});

async function expireDeliveryLease(taskId: string) {
  await db.owner`update agent_turns set deadline = now() - interval '5 minutes' where session_id = ${taskId}`;
  await db.owner`update agent_tasks set lease_until = now() - interval '1 second' where session_id = ${taskId}`;
}

it('gives a redelivered extension task its remaining budget and fences late step reports', async () => {
  const e = await extensionSetup();
  const { job, taskId } = await e.park();
  const first = await claimJob(e, taskId);
  expect(first.status).toBe(200);
  for (const step of ['s1', 's2', 's3'])
    expect((await report(e, taskId, first.body.turnToken, step, 2)).status).toBe(200);
  await expireDeliveryLease(taskId);

  const second = await claimJob(e, taskId);
  expect(second.status, JSON.stringify(second.body)).toBe(200);
  expect(second.body.limits.maxSteps).toBe(first.body.limits.maxSteps - 3);
  expect(second.body.limits.maxToolCalls).toBe(first.body.limits.maxToolCalls - 6);
  expect(second.body.session.firstTurn).toBe(false);
  expect((await report(e, taskId, first.body.turnToken, 's3')).status).not.toBe(200);
  expect(
    await db.owner`select job_id, installation_id from ai_usage where agent_session_id = ${taskId}`,
  ).toEqual(
    Array.from({ length: 3 }, () => ({ job_id: job.jobId, installation_id: e.installationId })),
  );
  expect(
    await db.owner`select coalesce(sum(steps), 0)::int as steps from agent_turns where session_id = ${taskId}`,
  ).toEqual([{ steps: 3 }]);
});

it('ends an extension task that exhausted its steps before redelivery', async () => {
  const e = await extensionSetup();
  const { taskId } = await e.park();
  await db.owner`update agent_sessions set limits = limits || '{"maxSteps": 2}' where id = ${taskId}`;
  const first = await claimJob(e, taskId);
  expect(first.status).toBe(200);
  for (const step of ['s1', 's2'])
    expect((await report(e, taskId, first.body.turnToken, step)).status).toBe(200);
  await expireDeliveryLease(taskId);
  expect((await claimJob(e, taskId)).status).toBe(429);
  expect(await db.owner`select state, code from agent_tasks where session_id = ${taskId}`).toEqual([
    { state: 'failed', code: 'limit_reached' },
  ]);
});

it('ends an extension task that expires between delivery and claim', async () => {
  const e = await extensionSetup();
  const { taskId } = await e.park();
  await e.dispatcher.tick();
  const delivery = e.delivered.find((d) => d.sessionId === taskId);
  if (!delivery) throw new Error('the extension task was not delivered');
  await db.owner`update agent_tasks set expires_at = now() - interval '1 second' where session_id = ${taskId}`;
  expect(
    (
      await e.app.request(`${runtimeBase(taskId)}/claim`, {
        key: RUNTIME_SECRET,
        body: { job: delivery.jobToken },
      })
    ).status,
  ).toBe(409);
  expect(await db.owner`select state, code from agent_tasks where session_id = ${taskId}`).toEqual([
    { state: 'failed', code: 'timed_out' },
  ]);
});

it('drops a staged task its invocation ends without waiting for', async () => {
  const e = await extensionSetup();
  const { job, client } = await e.start();
  const { taskId } = await client.start(request);
  await e.queue.complete(job, { status: 'succeeded' });
  const rows = await db.owner`select 1 from agent_tasks where session_id = ${taskId}`;
  expect(rows).toHaveLength(0);
});

it('drops the answer for an invocation that stopped waiting', async () => {
  const e = await extensionSetup();
  const { job, client } = await e.start();
  const { taskId } = await client.start(request);
  await e.queue.complete(job, { status: 'succeeded', wait: taskId });
  await db.owner`update extension_jobs set status = 'cancelled' where id = ${job.jobId}`;
  await inWorkspace(e.app.sql, e.workspace, (tx) =>
    completeAsCaller(tx, taskId, { status: 'completed', answer: { round: 'Series A' } }),
  );
  const [task] = await db.owner<{ state: string; answer: unknown }[]>`
      select state, answer from agent_tasks where session_id = ${taskId}`;
  expect(task).toMatchObject({ state: 'completed', answer: null });
  const children = await db.owner`
      select 1 from extension_jobs where agent_task_id = ${taskId} and id <> ${job.jobId}`;
  expect(children).toHaveLength(0);
});

it('orders an answer with a control transition cancelling its invocation, without a deadlock', async () => {
  // Found by the TLA+ model in docs/tla/extension-jobs: the answer locked the
  // task, then the job; a control transition cancels the job, then the task.
  const e = await extensionSetup();
  const { job, client } = await e.start();
  const { taskId } = await client.start(request);
  await e.queue.complete(job, { status: 'succeeded', wait: taskId });
  const [{ registration_id: registration } = { registration_id: '' }] = await db.owner<
    { registration_id: string }[]
  >`select registration_id from extension_installations where id = ${e.installationId}`;
  const holder = await holdLock(db, async (tx) => {
    await tx`select id from extension_jobs where id = ${job.jobId} for update`;
  });
  const disabling = inWorkspace(e.app.sql, e.workspace, async (tx) => {
    await lockExtension(tx, e.workspace, registration);
    await cancelRuns(tx, e.installationId);
  });
  await lockWaiters(db, 1); // the transition waits for the job
  const answering = inWorkspace(e.app.sql, e.workspace, (tx) =>
    completeAsCaller(tx, taskId, { status: 'completed', answer: { round: 'Series A' } }),
  );
  await lockWaiters(db, 2);
  await holder.release();
  const [disabled, answered] = await Promise.allSettled([disabling, answering]);
  expect(disabled.status).toBe('fulfilled');
  expect(answered).toMatchObject({ status: 'fulfilled', value: false });
  const live = await db.owner`
      select 1 from extension_jobs where installation_id = ${e.installationId}
        and status in ('queued', 'running', 'waiting')`;
  expect(live).toHaveLength(0);
});

it('disables an extension while the runtime closes its waiting invocation’s task, without a deadlock', async () => {
  // The production paths: the runtime's close locks the turn before it
  // completes the task; disabling cancels the job, then its task and turn.
  const e = await extensionSetup();
  const { job, client } = await e.start();
  const { taskId } = await client.start(request);
  await e.queue.complete(job, { status: 'succeeded', wait: taskId });
  const claimed = await claimJob(e, taskId);
  expect(claimed.status).toBe(200);
  const holder = await holdLock(db, async (tx) => {
    await tx`select id from extension_jobs where id = ${job.jobId} for update`;
  });
  const disabling = e.app.request(`/v1/extensions/${e.installationId}/disable`, {
    key: e.keys.admin,
    method: 'POST',
  });
  await lockWaiters(db, 1); // the disable holds the extension lock and waits for the job
  const closing = close(e, taskId, claimed.body.turnToken, {
    status: 'completed',
    answer: { round: 'Series A' },
  });
  await lockWaiters(db, 2);
  await holder.release();
  expect((await disabling).status).toBe(200);
  expect((await closing).status).toBeLessThan(500);
  const live = await db.owner`
      select 1 from extension_jobs where installation_id = ${e.installationId}
        and status in ('queued', 'running', 'waiting')`;
  expect(live).toHaveLength(0);
});

it('expires an extension’s task while the runtime closes its turn, without a deadlock', async () => {
  // From the Claude review: an extension's caller lock is shared, so the
  // close (turn, then task) and the expiry passed it together; expiry then
  // locked the task before the turn.
  const e = await extensionSetup();
  const { job, client } = await e.start();
  const { taskId } = await client.start(request);
  await e.queue.complete(job, { status: 'succeeded', wait: taskId });
  const claimed = await claimJob(e, taskId);
  expect(claimed.status).toBe(200);
  await db.owner`update agent_tasks set expires_at = now() - interval '1 second' where session_id = ${taskId}`;
  const holder = await holdLock(db, async (tx) => {
    await tx`select session_id from agent_tasks where session_id = ${taskId} for update`;
  });
  const expiring = expireTasks(e.app.sql, e.workspace);
  await lockWaiters(db, 1); // expiry waits for the task
  const closing = close(e, taskId, claimed.body.turnToken, {
    status: 'completed',
    answer: { round: 'Series A' },
  });
  await lockWaiters(db, 2);
  await holder.release();
  const [expired, closed] = await Promise.allSettled([expiring, closing]);
  expect(expired.status).toBe('fulfilled');
  expect(closed.status).toBe('fulfilled');
  if (closed.status === 'fulfilled') expect(closed.value.status).toBeLessThan(500);
  expect(
    (await db.owner`select state from agent_tasks where session_id = ${taskId}`)[0]?.state,
  ).not.toBe('running');
});

it('refuses agent tasks from configure and cleanup runs', async () => {
  // Found by the case matrix in docs/tla/extension-jobs: their answer could
  // not be delivered, and a waiting cleanup escaped every cancel rule.
  const e = await extensionSetup();
  const { job, client } = await e.start();
  await db.owner`update extension_jobs set trigger_kind = 'configure' where id = ${job.jobId}`;
  // A configure run, as the admission sees it; disconnect and uninstall
  // runs take the same refusal.
  await expect(client.start(request)).rejects.toMatchObject({ status: 403 });
  const staged = await db.owner`select 1 from agent_tasks where extension_job_id = ${job.jobId}`;
  expect(staged).toHaveLength(0);
});

it('cancels the task of a waiting invocation that is cancelled', async () => {
  const e = await extensionSetup();
  const { job, client } = await e.start();
  const { taskId } = await client.start(request);
  await e.queue.complete(job, { status: 'succeeded', wait: taskId });
  await inWorkspace(e.app.sql, e.workspace, (tx) => cancelRuns(tx, e.installationId));
  const [task] = await db.owner<
    { state: string }[]
  >`select state from agent_tasks where session_id = ${taskId}`;
  expect(task?.state).toBe('cancelled');
  const [parent] = await db.owner<{ status: string }[]>`
      select status from extension_jobs where id = ${job.jobId}`;
  expect(parent?.status).toBe('cancelled');
});
