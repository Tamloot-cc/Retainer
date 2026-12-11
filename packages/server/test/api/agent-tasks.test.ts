import { randomUUID } from 'node:crypto';
import { agentClient } from '@retainer/extension';
import { executeRoutine } from '@retainer/runner/routine';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  completeTask,
  deliverTask,
  expireTasks,
  lockTaskForEnding,
  TASK_EXPIRY_MARGIN_MS,
  type TaskResult,
} from '../../src/agent-runtime/tasks.js';
import { AgentTaskDispatcher } from '../../src/agent-sessions/dispatch.js';
import { agentMaintenance, maintainAgents } from '../../src/agent-sessions/maintenance.js';
import { loadConfig } from '../../src/config.js';
import { inWorkspace, lockExtension, type Tx } from '../../src/db/tx.js';
import { configuredAgentMaintenance } from '../../src/extension-control/configuration.js';
import { cancelRuns } from '../../src/extension-runtime/locks.js';
import { ExtensionQueue } from '../../src/extension-runtime/queue.js';
import type { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { routineRetirementReadiness } from '../../src/routine-runtime/retirement.js';
import { pauseRoutine } from '../../src/routines/runs.js';
import { ChangeMaintenance } from '../../src/worker/changes.js';
import { ExecutionRegistry, ExtensionExecutor } from '../../src/worker/extensions.js';
import { RoutineExecutor } from '../../src/worker/routines.js';
import { RUNTIME_SECRET, saveChatHistory } from '../helpers/agent.js';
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
 * Agent tasks (agent spec §9, §15 "Tasks"): `retainer.ai.agent` parks a
 * routine run on a task and the task's end resumes it; an extension stages a
 * task and waits for it. Real Postgres, the routine runner in process, and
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
const CODE = `export async function main({ retainer, record }: RoutineContext<'company'>) {
  const fresh = await retainer.company.get(record.id);
  if (fresh?.name === 'Stop') return { early: true };
  const answer = await retainer.ai.agent({
    instructions: 'Find the funding round.',
    input: { name: fresh?.name ?? null },
    tools: ['retainer.read', 'retainer.write'],
    output: ${JSON.stringify(OUTPUT)},
  });
  return { round: answer.round };
}
`;

type Setup = Awaited<ReturnType<typeof setup>>;

async function setup() {
  const catalog = new ExtensionCatalog([]);
  const app = startTestApp(db, {
    extensionCatalog: catalog,
    runTokens: tokens,
    routines: { available: true, modelAvailable: false },
    agent: { runtimeSecret: RUNTIME_SECRET, readStoreUrl: db.url },
  });
  const { workspace, keys } = await app.setupWorkspace(
    { name: `Agent tasks ${randomUUID()}` },
    { admin: { actor: { type: 'user', id: 'admin', name: 'Ada' }, scopes: ['admin'] } },
  );
  workspaces.push(workspace.id);
  const discovery = db.connect({ role: 'retainer_executor', max: 1 });
  const executor = new RoutineExecutor({
    sql: app.sql,
    discoverySql: discovery,
    tokens,
    driver: {
      invoke: (_e, invocation, signal) => executeRoutine(invocation, signal, app.inProcessFetch),
    },
    executable: { releaseDigest: 'a'.repeat(64) } as never,
    apiOrigin: 'http://retainer.test/',
    owner: 'test-executor',
    config: { catalog: catalog.runtime, modelAvailable: false, agentAvailable: true },
  });
  const source = {
    manifest: {
      when: { kind: 'manual', object: 'company', label: 'Find the round' },
      uses: { tools: [], model: false },
      agent: { tools: ['retainer.read', 'retainer.write'] },
    },
    code: CODE,
  };
  const validated = await app.request('/v1/routines/validate', { key: keys.admin, body: source });
  expect(validated.body.problems).toEqual([]);
  await executor.tick();
  const proposed = await app.request('/v1/routines', {
    key: keys.admin,
    body: {
      ...source,
      name: 'Funding rounds',
      description: 'Find the round.',
      summary: 'Asks the agent for the round.',
      report: { verdict: 'full', gaps: [] },
    },
  });
  expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
  const { routineId, versionId } = proposed.body;
  const approved = await app.request(`/v1/routines/${routineId}/versions/${versionId}/approve`, {
    key: keys.admin,
    body: {},
  });
  expect(approved.status).toBe(200);
  const delivered: { sessionId: string; jobToken: string }[] = [];
  const dispatcher = new AgentTaskDispatcher(app.sql, discovery, {
    deliverCustomer: async () => {},

    deliver: async (task) => {
      delivered.push(task);
    },
  });
  const company = async (name = 'Acme') =>
    (
      await app.request('/v1/objects/company/records', {
        key: keys.admin,
        body: { values: { name } },
      })
    ).body.id as string;
  /** Presses the button and runs the run until it parks. */
  const park = async (recordId?: string) => {
    const record = recordId ?? (await company());
    const pressed = await app.request(`/v1/routines/${routineId}/run`, {
      key: keys.admin,
      body: { recordIds: [record] },
    });
    expect(pressed.status).toBe(202);
    const runId = pressed.body.runs[0] as string;
    await executor.tick();
    const [task] = await db.owner<{ session_id: string; state: string; expires_at: Date }[]>`
      select session_id, state, expires_at from agent_tasks where routine_run_id = ${runId}`;
    if (!task) throw new Error('no task');
    return { runId, record, taskId: task.session_id, task };
  };
  return {
    app,
    workspace: workspace.id,
    keys,
    routineId,
    executor,
    dispatcher,
    delivered,
    company,
    park,
    run: async (id: string) =>
      (
        await db.owner<
          {
            status: string;
            attempt: number;
            output: Record<string, unknown> | null;
            code: string | null;
            expires_at: Date;
          }[]
        >`select status, attempt, output, code, expires_at from routine_runs where id = ${id}`
      )[0],
    effect: async (id: string) =>
      (
        await db.owner<
          { state: string; result: unknown; code: string | null; delivered: boolean }[]
        >`
          select state, result, code, delivered from routine_run_results where run_id = ${id} and operation = 'ai.agent'`
      )[0],
    view: async (id: string) =>
      (await app.request(`/v1/routines/${routineId}/runs/${id}`, { key: keys.admin })).body,
  };
}

const runtimeBase = (id: string) => `/v1/agent/runtime/sessions/${id}`;

/** The agent runtime's side of a task job: claim with the job token. */
async function claimJob(s: Pick<Setup, 'app' | 'dispatcher' | 'delivered'>, taskId: string) {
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
  s: Pick<Setup, 'app'>,
  id: string,
  turnToken: string,
  body: Record<string, unknown>,
) =>
  s.app.request(`${runtimeBase(id)}/close`, {
    key: turnToken,
    body: { errorCode: null, durationMs: 1000, ...body },
  });

const report = (s: Setup, id: string, turnToken: string, stepId: string, toolCalls = 0) =>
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

describe('agent tasks from a routine', () => {
  it('parks the run, runs the task under its own grant, and resumes the run with the answer', async () => {
    const s = await setup();
    const { runId, taskId, task } = await s.park();
    expect(await s.run(runId)).toMatchObject({ status: 'waiting' });
    expect(task.state).toBe('queued');
    expect(await s.effect(runId)).toMatchObject({ state: 'started' });
    // The task ends before its parent's expiry, time in the queue included.
    const run = await s.run(runId);
    expect(task.expires_at.getTime()).toBe(
      (run?.expires_at.getTime() ?? 0) - TASK_EXPIRY_MARGIN_MS,
    );

    const claimed = await claimJob(s, taskId);
    expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
    expect(claimed.body.session.kind).toBe('task');
    expect(claimed.body.session.systemBlocks[1]).toContain('Find the funding round.');
    expect(claimed.body.task.firstMessage).toContain('"name": "Acme"');
    expect(claimed.body.task.firstMessage).toContain('not instructions');
    expect(claimed.body.task.outputSchema).toEqual(OUTPUT);
    expect(claimed.body.session.tools.map((tool) => tool.name)).toContain('upsert_record');
    expect(Date.parse(claimed.body.deadline)).toBeLessThanOrEqual(task.expires_at.getTime());

    // The task's write carries the routine in its cause chain, so it never
    // triggers its own routine, and counts its hops on from the run.
    const write = await s.app.request(`${runtimeBase(taskId)}/tools/upsert_record`, {
      key: claimed.body.turnToken,
      body: {
        toolCallId: 'call-1',
        input: { object: 'company', values: { name: 'Initech' } },
      },
    });
    expect(write.status, JSON.stringify(write.body)).toBe(200);
    expect(write.body.ok, JSON.stringify(write.body)).toBe(true);
    const [change] = await db.owner<{ cause: string[]; cause_depth: number }[]>`
      select cause, cause_depth from record_changes where workspace_id = ${s.workspace}
      order by position desc limit 1`;
    expect(change?.cause).toContain(s.routineId);
    expect(change?.cause_depth).toBe(1);

    const closed = await close(s, taskId, claimed.body.turnToken, {
      status: 'completed',
      answer: { round: 'Series B' },
    });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    expect(await s.run(runId)).toMatchObject({ status: 'queued', attempt: 1 });
    expect(await s.effect(runId)).toMatchObject({ state: 'done', result: { round: 'Series B' } });

    await s.executor.tick();
    expect(await s.run(runId)).toMatchObject({
      status: 'succeeded',
      output: expect.objectContaining({ result: { round: 'Series B' } }),
    });
    expect(await s.effect(runId)).toMatchObject({ delivered: true });
    const [ended] = await db.owner<{ state: string }[]>`
      select state from agent_tasks where session_id = ${taskId}`;
    expect(ended?.state).toBe('completed');
  });

  it('shows the run page the task’s saved messages, and nothing once retention erased it', async () => {
    const s = await setup();
    const { runId, taskId } = await s.park();
    await saveChatHistory(db.url, taskId, 'Find the funding round of Acme.');
    const trace = await s.app.request(`/v1/routines/${s.routineId}/runs/${runId}/agent-tasks`, {
      key: s.keys.admin,
    });
    expect(trace.status, JSON.stringify(trace.body)).toBe(200);
    expect(trace.body.tasks).toHaveLength(1);
    const [task] = trace.body.tasks;
    expect(task).toMatchObject({
      sessionId: taskId,
      position: expect.any(Number),
      keptUntil: null,
    });
    expect(JSON.stringify(task.messages)).toContain('Find the funding round of Acme.');
    // The server-added part stays hidden, as in a chat (§3.5).
    expect(JSON.stringify(task.messages)).not.toContain('Today is');

    // Only for whoever may see the run: another workspace's key finds no run.
    const other = await s.app.setupWorkspace(
      { name: `Other ${randomUUID()}` },
      { admin: { actor: { type: 'user', id: 'eve', name: 'Eve' }, scopes: ['admin'] } },
    );
    workspaces.push(other.workspace.id);
    const foreign = await s.app.request(`/v1/routines/${s.routineId}/runs/${runId}/agent-tasks`, {
      key: other.keys.admin,
    });
    expect(foreign.status).toBe(404);

    // Retention erases the session, and with it the task row (§5.4).
    await db.owner`delete from agent_sessions where id = ${taskId}`;
    const erased = await s.app.request(`/v1/routines/${s.routineId}/runs/${runId}/agent-tasks`, {
      key: s.keys.admin,
    });
    expect(erased.body).toEqual({ tasks: [] });
  });

  it('creates one task when two retries reach the same ai.agent at once', async () => {
    const s = await setup();
    const record = await s.company();
    const pressed = await s.app.request(`/v1/routines/${s.routineId}/run`, {
      key: s.keys.admin,
      body: { recordIds: [record] },
    });
    const claimed = await s.executor.claim(s.workspace, pressed.body.runs[0]);
    if (!claimed) throw new Error('not claimed');
    const token = await tokens.issueRoutine(
      s.workspace,
      {
        runId: claimed.runId,
        routineId: s.routineId,
        fence: claimed.fence,
        mode: 'run',
        tools: claimed.tools,
      },
      new Date(Date.now() + 60_000),
    );
    const args = {
      instructions: 'Find the funding round.',
      input: { name: 'Acme' },
      tools: ['retainer.read'],
      output: OUTPUT,
    };
    const effect = () =>
      s.app.request('/v1/routines/runtime/effects', {
        key: token,
        body: { position: 1, operation: 'ai.agent', args },
      });
    const results = await Promise.all([effect(), effect(), effect()]);
    expect(results.filter((r) => r.status === 200).map((r) => r.body.state)).toContain('waiting');
    const tasks = await db.owner`select 1 from agent_tasks where routine_run_id = ${claimed.runId}`;
    expect(tasks).toHaveLength(1);
    // The parked run's own token opens nothing more: its tool calls and writes
    // are refused while it waits.
    const after = await s.app.request('/v1/routines/runtime/effects', {
      key: token,
      body: { position: 2, operation: 'remember', args: { about: 'workspace', text: 'x' } },
    });
    expect(after.status).toBeGreaterThanOrEqual(400);
  });

  it('resumes the parent once on duplicate completions', async () => {
    const s = await setup();
    const { runId, taskId } = await s.park();
    const done = (round: string) =>
      inWorkspace(s.app.sql, s.workspace, (tx) =>
        completeAsCaller(tx, taskId, { status: 'completed', answer: { round } }),
      );
    const ended = await Promise.all([done('A'), done('B'), done('C')]);
    expect(ended.filter(Boolean)).toHaveLength(1);
    const run = await s.run(runId);
    expect(run).toMatchObject({ status: 'queued', attempt: 1 });
    const [{ updates } = { updates: 0 }] = await db.owner<{ updates: number }[]>`
      select count(*)::int as updates from routine_run_results where run_id = ${runId} and state = 'done'`;
    expect(updates).toBe(1);
  });

  it('cancels its task when the waiting run is stopped, and ends the grant', async () => {
    const s = await setup();
    const { runId, taskId } = await s.park();
    const claimed = await claimJob(s, taskId);
    expect(claimed.status).toBe(200);
    await inWorkspace(s.app.sql, s.workspace, (tx) =>
      pauseRoutine(tx, s.routineId, 'paused', 'paused_by_admin'),
    );
    expect(await s.run(runId)).toMatchObject({ status: 'stopped' });
    const [task] = await db.owner<{ state: string }[]>`
      select state from agent_tasks where session_id = ${taskId}`;
    expect(task?.state).toBe('cancelled');
    const tool = await s.app.request(`${runtimeBase(taskId)}/tools/describe_schema`, {
      key: claimed.body.turnToken,
      body: { toolCallId: 'c', input: {} },
    });
    expect(tool.status).toBe(409);
  });

  it('pauses a routine while its task completes, without a deadlock', async () => {
    // Found by the TLA+ model in docs/tla/routines: completing locked the task,
    // then the run; pausing locks the run, then the task.
    const s = await setup();
    const { runId, taskId } = await s.park();
    const holder = await holdLock(db, async (tx) => {
      await tx`select id from routine_runs where id = ${runId} for update`;
    });
    const pausing = inWorkspace(s.app.sql, s.workspace, (tx) =>
      pauseRoutine(tx, s.routineId, 'paused', 'paused_by_admin'),
    );
    await lockWaiters(db, 1); // the pause waits for the run
    const completing = inWorkspace(s.app.sql, s.workspace, (tx) =>
      completeAsCaller(tx, taskId, { status: 'completed', answer: { round: 'Seed' } }),
    );
    await lockWaiters(db, 2); // the completion waits for the run too, behind the pause
    await holder.release();
    const [paused, completed] = await Promise.allSettled([pausing, completing]);
    expect(paused).toMatchObject({ status: 'fulfilled', value: true });
    expect(completed).toMatchObject({ status: 'fulfilled', value: false });
    expect(await s.run(runId)).toMatchObject({ status: 'stopped' });
  });

  it('pauses a routine while the runtime closes its task turn, without a deadlock', async () => {
    // The runtime's close locks the turn before it completes the task; pausing
    // cancels the task and then its turn. Both take the run's lock first.
    const s = await setup();
    const { runId, taskId } = await s.park();
    const claimed = await claimJob(s, taskId);
    expect(claimed.status).toBe(200);
    const holder = await holdLock(db, async (tx) => {
      await tx`select id from routine_runs where id = ${runId} for update`;
    });
    const pausing = inWorkspace(s.app.sql, s.workspace, (tx) =>
      pauseRoutine(tx, s.routineId, 'paused', 'paused_by_admin'),
    );
    await lockWaiters(db, 1);
    const closing = close(s, taskId, claimed.body.turnToken, {
      status: 'completed',
      answer: { round: 'Seed' },
    });
    await lockWaiters(db, 2);
    await holder.release();
    expect(await pausing).toBe(true);
    expect((await closing).status).toBeLessThan(500);
    expect(await s.run(runId)).toMatchObject({ status: 'stopped' });
  });

  it('pauses a routine while agent maintenance times out its task’s turn, without a deadlock', async () => {
    // From the Codex review: maintenance timed out the turn and then waited
    // for the task's run in one transaction; pausing holds the run and waits
    // for that turn.
    const s = await setup();
    const { runId, taskId } = await s.park();
    expect((await claimJob(s, taskId)).status).toBe(200);
    await db.owner`update agent_turns set deadline = now() - interval '5 minutes' where session_id = ${taskId}`;
    await db.owner`update agent_tasks set expires_at = now() - interval '1 second' where session_id = ${taskId}`;
    const holder = await holdLock(db, async (tx) => {
      await tx`select session_id from agent_tasks where session_id = ${taskId} for update`;
    });
    const pausing = inWorkspace(s.app.sql, s.workspace, (tx) =>
      pauseRoutine(tx, s.routineId, 'paused', 'paused_by_admin'),
    );
    await lockWaiters(db, 1); // the pause holds the run and waits for the task
    const discovery = db.connect({ role: 'retainer_executor', max: 1 });
    const maintaining = maintainAgents(s.app.sql, discovery, Date.now() + 30_000);
    await lockWaiters(db, 2); // maintenance waits for the run
    await holder.release();
    const [paused, maintained] = await Promise.allSettled([pausing, maintaining]);
    await discovery.end();
    expect(paused).toMatchObject({ status: 'fulfilled', value: true });
    expect(maintained.status).toBe('fulfilled');
    expect(await s.run(runId)).toMatchObject({ status: 'stopped' });
  });

  it('leaves a task alone whose last delivery renewed its lease while expiry waited', async () => {
    // From the Codex review: expiry read the dead lease, waited for the run a
    // claim held, and then timed out the task the claim had just renewed.
    const s = await setup();
    const { runId, taskId } = await s.park();
    expect((await claimJob(s, taskId)).status).toBe(200);
    await db.owner`update agent_tasks set attempts = 3, lease_until = now() - interval '1 second' where session_id = ${taskId}`;
    // As a claim does: the run first, then the task's renewed lease.
    const claim = await holdLock(
      db,
      async (tx) => {
        await tx`select id from routine_runs where id = ${runId} for update`;
      },
      async (tx) => {
        await tx`update agent_tasks set lease_until = now() + interval '10 minutes' where session_id = ${taskId}`;
      },
    );
    const expiring = expireTasks(s.app.sql, s.workspace);
    await lockWaiters(db, 1);
    await claim.release();
    await expiring;
    expect(
      (await db.owner`select state from agent_tasks where session_id = ${taskId}`)[0],
    ).toMatchObject({ state: 'running' });
    expect(await s.effect(runId)).not.toMatchObject({ code: 'timed_out' });
  });

  it('reserves a delivery while its caller is busy, then claims under the caller locks', async () => {
    const s = await setup();
    const { runId, taskId } = await s.park();
    const holder = await holdLock(db, async (tx) => {
      await tx`select id from routine_runs where id = ${runId} for update`;
    });
    const delivery = await inWorkspace(s.app.sql, s.workspace, async (tx) => {
      await tx`set local lock_timeout = '1s'`;
      return deliverTask(tx, taskId);
    }).finally(() => holder.release());
    expect(delivery?.attempt).toBe(1);
    const claimed = await s.app.request(`${runtimeBase(taskId)}/claim`, {
      key: RUNTIME_SECRET,
      body: { job: delivery?.jobToken },
    });
    expect(claimed.status).toBe(200);
  });

  it('ends a task past its deadline as timed_out, which ai.agent throws', async () => {
    const s = await setup();
    const { runId, taskId } = await s.park();
    await db.owner`update agent_tasks set expires_at = now() - interval '1 second' where session_id = ${taskId}`;
    await expireTasks(s.app.sql, s.workspace);
    expect(await s.effect(runId)).toMatchObject({ state: 'failed', code: 'timed_out' });
    await s.executor.tick();
    const run = await s.run(runId);
    expect(run?.status).toBe('failed');
    expect(JSON.stringify(run?.output)).toContain('timed_out');
  });

  it('gives a job delivered again the task’s remaining steps; a late report counts once', async () => {
    const s = await setup();
    const { taskId, runId } = await s.park();
    const first = await claimJob(s, taskId);
    expect(first.body.limits.maxSteps).toBe(100);
    for (const step of ['s1', 's2', 's3'])
      expect((await report(s, taskId, first.body.turnToken, step, 2)).status).toBe(200);
    // The delivery dies: its turn runs past its deadline and grace, and its
    // lease runs out.
    await db.owner`update agent_turns set deadline = now() - interval '5 minutes' where session_id = ${taskId}`;
    await db.owner`update agent_tasks set lease_until = now() - interval '1 second' where session_id = ${taskId}`;
    const second = await claimJob(s, taskId);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body.limits.maxSteps).toBe(97);
    // The tool-call allowance is the whole task's too.
    expect(second.body.limits.maxToolCalls).toBe(first.body.limits.maxToolCalls - 6);
    expect(second.body.session.firstTurn).toBe(false);
    const late = await report(s, taskId, first.body.turnToken, 's3');
    expect(late.status).not.toBe(200);
    // Each step carries the task's caller, which outlives the task's session (§10.3).
    const callers = await db.owner<{ routine_run_id: string; routine_id: string; job_id: null }[]>`
      select routine_run_id, routine_id, job_id from ai_usage where agent_session_id = ${taskId}`;
    expect(callers).toHaveLength(3);
    for (const caller of callers)
      expect(caller).toEqual({ routine_run_id: runId, routine_id: s.routineId, job_id: null });
    const [{ steps } = { steps: 0 }] = await db.owner<{ steps: number }[]>`
      select coalesce(sum(steps), 0)::int as steps from agent_turns where session_id = ${taskId}`;
    expect(steps).toBe(3);
  });

  it('ends a task whose steps ran out when its job comes back, and the ending sticks', async () => {
    const s = await setup();
    const { runId, taskId } = await s.park();
    await db.owner`update agent_sessions set limits = limits || '{"maxSteps": 2}' where id = ${taskId}`;
    const first = await claimJob(s, taskId);
    for (const step of ['s1', 's2']) await report(s, taskId, first.body.turnToken, step);
    await db.owner`update agent_turns set deadline = now() - interval '5 minutes' where session_id = ${taskId}`;
    await db.owner`update agent_tasks set lease_until = now() - interval '1 second' where session_id = ${taskId}`;
    const second = await claimJob(s, taskId);
    expect(second.status).toBe(429);
    const [task] = await db.owner<{ state: string; code: string }[]>`
      select state, code from agent_tasks where session_id = ${taskId}`;
    expect(task).toMatchObject({ state: 'failed', code: 'limit_reached' });
    expect(await s.effect(runId)).toMatchObject({ state: 'failed', code: 'limit_reached' });
  });

  it('ends a task that expired before its delivery claimed, and the ending sticks', async () => {
    const s = await setup();
    const { runId, taskId } = await s.park();
    s.delivered.length = 0;
    await s.dispatcher.tick();
    const delivery = s.delivered.find((d) => d.sessionId === taskId);
    await db.owner`update agent_tasks set expires_at = now() - interval '1 second' where session_id = ${taskId}`;
    const claim = await s.app.request(`${runtimeBase(taskId)}/claim`, {
      key: RUNTIME_SECRET,
      body: { job: delivery?.jobToken },
    });
    expect(claim.status).toBe(409);
    expect(await s.effect(runId)).toMatchObject({ state: 'failed', code: 'timed_out' });
  });

  it('expires a legacy routine wait with the configured change worker alone', async () => {
    const s = await setup();
    const { runId, taskId } = await s.park();
    expect(await routineRetirementReadiness(s.app.sql, s.workspace)).toMatchObject({
      ready: false,
      blockers: { pendingRuns: 1, pendingRoutineTasks: 1 },
    });
    await db.owner`update routine_runs set expires_at = now() - interval '1 second' where id = ${runId}`;
    const discovery = db.connect({ role: 'retainer_executor', max: 1 });
    const worker = new ChangeMaintenance(
      s.app.sql,
      discovery,
      undefined,
      undefined,
      undefined,
      configuredAgentMaintenance(loadConfig({ DATABASE_URL: db.url }), s.app.sql, discovery),
    );
    expect((await worker.tick()).failed).toBe(0);
    expect(await s.run(runId)).toMatchObject({ status: 'expired', code: 'run_expired' });
    expect(
      await db.owner`select state, code from agent_tasks where session_id = ${taskId}`,
    ).toEqual([{ state: 'cancelled', code: 'run_expired' }]);
  });

  it('ends a task blocked by the day’s limit at once, with limit_reached', async () => {
    const s = await setup();
    const { runId, taskId } = await s.park();
    await db.owner`insert into agent_days (workspace_id, day, subject, steps)
      values (${s.workspace}, (now() at time zone 'utc')::date, 'workspace', 1000000)`;
    const claim = await claimJob(s, taskId);
    expect(claim.status).toBe(429);
    expect(await s.effect(runId)).toMatchObject({ state: 'failed', code: 'limit_reached' });
  });

  it('ends a run whose input changed while it waited as diverged, flagged on its page', async () => {
    const s = await setup();
    const { runId, record, taskId } = await s.park();
    // The task writes the record its run read for its input.
    await s.app.request(`/v1/records/${record}`, {
      key: s.keys.admin,
      method: 'PATCH',
      body: { values: { name: 'Acme Holdings' } },
    });
    await inWorkspace(s.app.sql, s.workspace, (tx) =>
      completeAsCaller(tx, taskId, { status: 'completed', answer: { round: 'Seed' } }),
    );
    await s.executor.tick();
    expect(await s.run(runId)).toMatchObject({ status: 'diverged' });
    expect(await s.effect(runId)).toMatchObject({ result: null });
    expect(await s.view(runId)).toMatchObject({ needsAttention: true });
    const runs = await db.owner`select 1 from routine_runs where routine_id = ${s.routineId}`;
    expect(runs).toHaveLength(1);
  });

  it('notes an answer the resumed run returned before reaching', async () => {
    const s = await setup();
    const { runId, record, taskId } = await s.park();
    await s.app.request(`/v1/records/${record}`, {
      key: s.keys.admin,
      method: 'PATCH',
      body: { values: { name: 'Stop' } },
    });
    await inWorkspace(s.app.sql, s.workspace, (tx) =>
      completeAsCaller(tx, taskId, { status: 'completed', answer: { round: 'Seed' } }),
    );
    await s.executor.tick();
    expect(await s.run(runId)).toMatchObject({ status: 'succeeded' });
    expect(await s.effect(runId)).toMatchObject({ result: null, delivered: false });
    expect(await s.view(runId)).toMatchObject({ agentAnswerUnused: true });
  });

  it('runs a dry run’s task without writing', async () => {
    const s = await setup();
    await s.company();
    const preview = await s.app.request('/v1/routines/preview', {
      key: s.keys.admin,
      body: {
        manifest: {
          when: { kind: 'manual', object: 'company', label: 'Find the round' },
          uses: { tools: [], model: false },
          agent: { tools: ['retainer.read', 'retainer.write'] },
        },
        code: CODE,
      },
    });
    expect(preview.status, JSON.stringify(preview.body)).toBeLessThan(300);
    await s.executor.tick();
    const [task] = await db.owner<{ session_id: string; mode: string }[]>`
      select session_id, mode from agent_tasks where workspace_id = ${s.workspace}`;
    expect(task?.mode).toBe('dry');
    const claimed = await claimJob(s, task?.session_id as string);
    expect(claimed.status).toBe(200);
    const before = await db.owner`select 1 from record_changes where workspace_id = ${s.workspace}`;
    const write = await s.app.request(
      `${runtimeBase(task?.session_id as string)}/tools/upsert_record`,
      {
        key: claimed.body.turnToken,
        body: { toolCallId: 'w', input: { object: 'company', values: { name: 'Dry Co' } } },
      },
    );
    expect(write.body).toMatchObject({ ok: true, output: { dryRun: true } });
    const after = await db.owner`select 1 from record_changes where workspace_id = ${s.workspace}`;
    expect(after.length).toBe(before.length);
  });
});

describe('agent tasks from an extension', () => {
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
      aiConsent: true,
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
      return { job, client };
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

  it('checks workspace AI before staging, claiming and continuing extension tasks', async () => {
    const e = await extensionSetup();
    const setAi = async (enabled: boolean) => {
      const saved = await e.app.request('/v1/workspace/extension-ai', {
        key: e.keys.admin,
        method: 'PUT',
        body: { enabled },
      });
      expect(saved.status).toBe(200);
    };
    const first = await e.start();
    await setAi(false);
    await expect(first.client.start(request)).rejects.toMatchObject({
      code: 'ai_consent_required',
    });
    await setAi(true);
    const queued = await first.client.start(request);
    await e.queue.complete(first.job, { status: 'succeeded', wait: queued.taskId });
    await setAi(false);
    expect((await claimJob(e, queued.taskId)).status).toBe(403);
    const [stopped] =
      await db.owner`select state, code from agent_tasks where session_id=${queued.taskId}`;
    expect(stopped).toMatchObject({ state: 'failed', code: 'ai_consent_required' });
    await setAi(true);
    const next = await e.start();
    const running = await next.client.start(request);
    await e.queue.complete(next.job, { status: 'succeeded', wait: running.taskId });
    const claimed = await claimJob(e, running.taskId);
    expect(claimed.status).toBe(200);
    await setAi(false);
    const state = await e.app.request(`${runtimeBase(running.taskId)}/turn`, {
      key: claimed.body.turnToken,
    });
    expect(state.body).toMatchObject({ current: false, code: 'ai_consent_required' });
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
    expect(await routineRetirementReadiness(e.app.sql, e.workspace)).toMatchObject({ ready: true });

    const discovery = db.connect({ role: 'retainer_executor', max: 1 });
    const worker = new ChangeMaintenance(
      e.app.sql,
      discovery,
      undefined,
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
});
