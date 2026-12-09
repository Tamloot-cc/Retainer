import { randomUUID } from 'node:crypto';
import { executeRoutine } from '@retainer/runner/routine';
import type { EnrollmentDetail, ReviewQueue, RoutineRunContext } from '@retainer/shared';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { completeTask, lockTaskForEnding } from '../../src/agent-runtime/tasks.js';
import { createJobsApi } from '../../src/api/routes/jobs-service.js';
import { loadConfig } from '../../src/config.js';
import { inWorkspace } from '../../src/db/tx.js';
import { configuredAgentMaintenance } from '../../src/extension-control/configuration.js';
import type { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { Jobs } from '../../src/jobs/service.js';
import { dispatchRoutines } from '../../src/routines/matcher.js';
import { ChangeMaintenance } from '../../src/worker/changes.js';
import { RoutineExecutor, RoutineMaintenance } from '../../src/worker/routines.js';
import { RUNTIME_SECRET } from '../helpers/agent.js';
import { startTestApp } from '../helpers/app.js';
import { holdLock, lockWaiters, useTestDatabase } from '../helpers/db.js';
import { testRunTokens } from '../helpers/model.js';

const db = useTestDatabase();
const workspaces: string[] = [];
let tokens: RunTokens;
beforeAll(async () => {
  ({ tokens } = await testRunTokens());
});
afterEach(async () => {
  await db.owner`delete from workspaces where id=any(${workspaces.splice(0)}::uuid[])`;
});

const manifest = {
  when: {
    kind: 'enrollment',
    object: 'company',
    events: ['conversation'],
    input: {
      type: 'object',
      properties: { goal: { type: 'string', description: 'The goal' } },
      required: ['goal'],
      additionalProperties: false,
    },
  },
  uses: { tools: [], model: false },
};

const code = `
export async function main({ enrollment, trigger, record, run }: EnrollmentContext<'company'>) {
  if (trigger.reason === 'answer') {
    return enrollment.finish({ outcome: trigger.answer?.text ?? 'missing' });
  }
  if (trigger.reason === 'event') return enrollment.ask({ question: 'What next?', options: ['Finish'] });
  if (trigger.reason === 'timer' && enrollment.question) {
    await enrollment.note(enrollment.question.text);
  } else {
    await enrollment.note('Checked ' + record.name);
  }
  await enrollment.save({ goal: enrollment.input.goal ?? null, reason: trigger.reason });
  await enrollment.wake({ at: new Date(Date.parse(run.at) + 86_400_000).toISOString(), reason: 'Check back' });
}
`;
const parkCode = `
export async function main({ enrollment, trigger, retainer }: EnrollmentContext<'company'>) {
  const answer = await retainer.ai.agent({
    instructions: 'Check the account.',
    input: { state: enrollment.state, trigger },
    tools: ['retainer.read'],
    output: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] },
  });
  await enrollment.note(answer.note);
  return enrollment.wake({ at: new Date().toISOString(), reason: 'Wait for a reply' });
}
`;

async function setup() {
  const catalog = new ExtensionCatalog([]);
  const app = startTestApp(db, {
    runTokens: tokens,
    extensionCatalog: catalog,
    routines: { available: true },
    agent: { runtimeSecret: RUNTIME_SECRET, readStoreUrl: db.url },
  });
  const {
    workspace: { id: workspace },
    keys,
  } = await app.setupWorkspace(
    { name: 'Enrollment tests' },
    {
      admin: { actor: { type: 'user', id: 'admin', name: 'Ada' }, scopes: ['admin'] },
      agent: { actor: { type: 'agent', id: 'builder' }, scopes: ['read', 'write'] },
      other: { actor: { type: 'user', id: 'other', name: 'Grace' }, scopes: ['admin'] },
    },
  );
  workspaces.push(workspace);
  const discovery = db.connect({ role: 'retainer_executor', max: 1 });
  const executorFor = (fetch: typeof app.inProcessFetch) =>
    new RoutineExecutor({
      sql: app.sql,
      discoverySql: discovery,
      tokens,
      driver: {
        invoke: (_exe, invocation, signal) => executeRoutine(invocation, signal, fetch),
      },
      executable: { releaseDigest: 'a'.repeat(64) } as never,
      apiOrigin: 'http://retainer.test/',
      owner: 'enrollment-test',
      config: { modelAvailable: false, agentAvailable: true, catalog: catalog.runtime },
    });
  const executor = executorFor(app.inProcessFetch);
  const maintenance = new RoutineMaintenance(app.sql, discovery);
  const post = (path: string, body: unknown) => app.request(path, { key: keys.admin, body });
  const record = async (name: string) => {
    const result = await post('/v1/objects/company/records', { values: { name } });
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    return result.body.id as string;
  };
  const event = async (recordId: string, link: 'about' | 'participant' = 'about') => {
    const result = await post('/v1/events', {
      type: 'conversation',
      channel: 'gmail',
      occurredAt: new Date().toISOString(),
      title: 'Reply',
      ...(link === 'about' ? { about: [recordId] } : { participants: [{ recordId }] }),
    });
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    return result.body.id as string;
  };
  const propose = async (
    source: { manifest: unknown; code: string } = { manifest, code },
    routineId?: string,
  ) => {
    const checked = await post('/v1/routines/validate', source);
    expect(checked.body.problems).toEqual([]);
    if (checked.body.valid === null) {
      const pending = await executor.claim(workspace, checked.body.jobId);
      if (!pending) throw new Error('validation run was not claimed');
      await executor.execute(pending);
    }
    const job = await app.request(`/v1/routines/jobs/${checked.body.jobId}`, { key: keys.admin });
    expect(job.body, JSON.stringify(job.body)).toMatchObject({ valid: true });
    const result = await post('/v1/routines', {
      ...source,
      ...(routineId ? { routineId } : {}),
      name: 'Ongoing check',
      description: 'Follow up on a goal.',
      summary: 'Checks a company.',
      report: { verdict: 'full', gaps: [] },
    });
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    return result.body as { routineId: string; versionId: string };
  };
  const approve = ({ routineId, versionId }: { routineId: string; versionId: string }) =>
    post(`/v1/routines/${routineId}/versions/${versionId}/approve`, {});
  const activate = async (source?: Parameters<typeof propose>[0]) => {
    const version = await propose(source);
    const approved = await approve(version);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    return version;
  };
  const start = (
    routineId: string,
    recordIds: string[],
    options: { key?: string; version?: string } = {},
  ) =>
    app.request(`/v1/routines/${routineId}/enrollments`, {
      key: keys.admin,
      body: { recordIds, input: { goal: 'Follow up' }, expectedVersionId: options.version },
      headers: options.key ? { 'Idempotency-Key': options.key } : {},
    });
  const startOne = async (routineId: string, id: string) => {
    const response = await start(routineId, [id]);
    expect(response.status, JSON.stringify(response.body)).toBe(202);
    return response.body.enrollments[0] as string;
  };
  const enrollment = async (id: string) =>
    (await app.request<EnrollmentDetail>(`/v1/enrollments/${id}`, { key: keys.admin })).body;
  const review = async () =>
    (await app.request<ReviewQueue>('/v1/review', { key: keys.admin })).body;
  const runs = (id: string) =>
    db.owner<
      { id: string; status: string; version_id: string; record_id: string }[]
    >`select id,status,version_id,record_id from routine_runs where enrollment_id=${id} order by created_at,id`;
  const queued = async (id: string) => {
    const run = (await runs(id)).find((row) => row.status === 'queued');
    if (!run) throw new Error(`No queued run for ${id}`);
    return run;
  };
  const claim = async (id: string) => {
    const run = await executor.claim(workspace, (await queued(id)).id);
    if (!run) throw new Error('Run was not claimed');
    const key = await tokens.issueRoutine(
      workspace,
      {
        runId: run.runId,
        routineId: run.routineId,
        fence: run.fence,
        mode: run.mode,
        tools: run.tools,
      },
      new Date(Date.now() + 60_000),
    );
    const effect = (position: number, operation: string, args: object) =>
      app.request('/v1/routines/runtime/effects', { key, body: { position, operation, args } });
    const context = async () =>
      (await app.request<RoutineRunContext>('/v1/routines/runtime/run', { key })).body;
    const poll = (position: number) =>
      app.request(`/v1/routines/runtime/effects/${position}`, { key });
    return { run, effect, context, poll };
  };
  const due = async (id: string) => {
    await db.owner`update routine_enrollments set wake_at=now()-interval '1 second' where id=${id}`;
    expect((await maintenance.maintain()).failed).toBe(0);
  };
  return {
    app,
    keys,
    workspace,
    post,
    record,
    event,
    propose,
    approve,
    activate,
    start,
    startOne,
    enrollment,
    review,
    runs,
    queued,
    claim,
    due,
    executor,
    executorFor,
    maintenance,
  };
}

it('keeps an approved legacy receipt, pending Review question, and worker callback after manual cutover', async () => {
  const s = await setup();
  const { routineId, versionId } = await s.activate({
    manifest,
    code: code.replace("trigger.reason === 'event'", "trigger.reason === 'start'"),
  });
  const firstRecord = await s.record('Already enrolled');
  const nextRecord = await s.record('New work');
  const draft = (recordId: string) => ({
    kind: 'enrollment',
    routineId,
    recordIds: [recordId],
    input: { goal: 'Review' },
  });
  const prepare = (recordId: string) =>
    s.app.request('/v1/routine-actions', { key: s.keys.agent, body: draft(recordId) });
  const [prepared, pending] = await Promise.all([prepare(firstRecord), prepare(nextRecord)]);
  expect(prepared.status).toBe(200);
  expect(pending.status).toBe(200);
  const login = await s.app.request('/auth/session', {
    headers: { 'X-Retainer-Client': 'web' },
    body: { key: s.keys.admin },
  });
  expect(login.status).toBe(200);
  const headers = {
    'X-Retainer-Client': 'web',
    cookie: login.headers.get('set-cookie')?.split(';')[0] ?? '',
  };
  const acceptedPath = `/v1/routine-actions/${prepared.body.actionId}`;
  const pendingPath = `/v1/routine-actions/${pending.body.actionId}`;
  const accepted = await s.app.request(`${acceptedPath}/confirm`, { headers, body: {} });
  expect(accepted.status).toBe(202);
  const [id] = accepted.body.enrollments as string[];
  if (!id) throw new Error('enrollment was not admitted');
  const start = await s.claim(id);

  const catalog = new ExtensionCatalog([]);
  const cutover = startTestApp(db, {
    runTokens: tokens,
    extensionCatalog: catalog,
    jobs: createJobsApi(s.app.sql, new Jobs(s.app.sql, { catalog: catalog.runtime }), {
      catalog: catalog.runtime,
      model: false,
      agent: false,
    }),
    routines: { available: true, manualCutoverWorkspaces: [s.workspace] },
  });
  const executor = s.executorFor(cutover.inProcessFetch);
  const get = (path: string) => cutover.request(path, { headers });
  const post = (path: string, body: unknown) => cutover.request(path, { headers, body });
  expect((await get(acceptedPath)).body).toMatchObject({
    status: 'confirmed',
    receipt: accepted.body,
  });
  const historyOnly = startTestApp(db);
  expect(await historyOnly.request(acceptedPath, { headers })).toMatchObject({
    status: 200,
    body: { status: 'confirmed', receipt: accepted.body },
  });
  expect(await historyOnly.request(pendingPath, { headers })).toMatchObject({
    status: 200,
    body: { status: 'pending', runtimeUnavailable: true, canConfirm: false },
  });
  expect(await historyOnly.request(`${pendingPath}/confirm`, { headers, body: {} })).toMatchObject({
    status: 404,
  });
  expect(await post(`${acceptedPath}/confirm`, {})).toMatchObject({
    status: 202,
    body: accepted.body,
  });
  expect((await get(pendingPath)).body).toMatchObject({
    status: 'pending',
    canConfirm: false,
    manualWorkMovedToJobs: true,
  });
  const blocked = { status: 409, body: { error: { code: 'routine_manual_cutover' } } };
  expect(await post(`${pendingPath}/confirm`, {})).toMatchObject(blocked);
  expect(
    await post(`/v1/routines/${routineId}/enrollments`, {
      recordIds: [nextRecord],
      input: { goal: 'Review' },
    }),
  ).toMatchObject(blocked);
  expect(
    await cutover.request('/v1/routine-actions', { key: s.keys.agent, body: draft(nextRecord) }),
  ).toMatchObject(blocked);

  await executor.execute(start.run);
  const review = await get('/v1/review');
  expect(review.status).toBe(200);
  expect(review.body.agentQuestions).toMatchObject([{ question: 'What next?' }]);
  const [question] = review.body.agentQuestions;
  expect(
    (await post(`/v1/review/requests/${question.id}/answer`, { option: 'Finish' })).status,
  ).toBe(200);
  await s.maintenance.maintain();
  await executor.tick();

  expect(await get(`/v1/routines/${routineId}`)).toMatchObject({
    status: 200,
    body: { manualWorkMovedToJobs: true },
  });
  expect(await get(`/v1/routines/${routineId}/runs/${start.run.runId}`)).toMatchObject({
    status: 200,
    body: { versionId },
  });
  expect(await get(`/v1/enrollments/${id}`)).toMatchObject({
    status: 200,
    body: { status: 'finished', outcome: 'Finish' },
  });
  expect(await db.owner`select id from routine_enrollments where routine_id=${routineId}`).toEqual([
    { id },
  ]);
  const keyedStart = {
    key: s.keys.admin,
    headers: { 'Idempotency-Key': randomUUID() },
    body: { recordIds: [nextRecord], input: { goal: 'Replay' } },
  };
  const startPath = `/v1/routines/${routineId}/enrollments`;
  const started = await s.app.request(startPath, keyedStart);
  expect(started).toMatchObject({ status: 202, body: { enrollments: [expect.any(String)] } });
  expect(await cutover.request(startPath, keyedStart)).toMatchObject({
    status: 202,
    body: started.body,
  });
  expect(
    await db.owner`select id from routine_enrollments where routine_id=${routineId} and record_id=${nextRecord}`,
  ).toEqual([{ id: started.body.enrollments[0] }]);
});

it('serializes browser confirmations across key actors and replays the reviewed enrollment batch', async () => {
  const s = await setup();
  const { routineId, versionId } = await s.activate();
  const alice = await s.record('Alice');
  const bob = await s.record('Bob');
  const prepare = (recordIds: string[]) =>
    s.app.request('/v1/routine-actions', {
      key: s.keys.agent,
      body: { kind: 'enrollment', routineId, recordIds, input: { goal: 'Check progress' } },
    });
  const prepared = await prepare([alice, bob]);
  expect(prepared.status, JSON.stringify(prepared.body)).toBe(200);
  expect(prepared.body).toMatchObject({ versionId, input: { goal: 'Check progress' } });
  const path = `/v1/routine-actions/${prepared.body.actionId}`;
  expect(prepared.body.previewPath).toBe(
    `/app/routine-actions/${s.workspace}/${prepared.body.actionId}`,
  );
  const browser = async (key: string) => {
    const login = await s.app.request('/auth/session', {
      headers: { 'X-Retainer-Client': 'web' },
      body: { key },
    });
    expect(login.status).toBe(200);
    return {
      'X-Retainer-Client': 'web',
      cookie: login.headers.get('set-cookie')?.split(';')[0] ?? '',
    };
  };
  const [admin, other, agent] = await Promise.all([
    browser(s.keys.admin),
    browser(s.keys.other),
    browser(s.keys.agent),
  ]);
  const confirm = (headers: Record<string, string>) =>
    s.app.request(`${path}/confirm`, { headers, body: {} });
  expect((await s.app.request(path, { key: s.keys.admin })).status).toBe(404);
  expect((await s.app.request(path, { headers: agent })).status).toBe(404);
  expect((await s.app.request(path, { headers: admin })).body).toMatchObject({ status: 'pending' });
  expect(
    (await s.app.request(`/v1/routines/${routineId}/enrollments`, { key: s.keys.admin })).body,
  ).toEqual({ enrollments: [] });
  expect(
    (await s.app.request(`${path}/confirm`, { headers: admin, body: { recordIds: [alice] } }))
      .status,
  ).toBe(400);
  const [result, replay] = await Promise.all([confirm(admin), confirm(other)]);
  expect(result.status, JSON.stringify(result.body)).toBe(202);
  expect(replay).toMatchObject({ status: 202, body: result.body });
  const ids = result.body.enrollments as string[];
  expect(ids).toHaveLength(2);
  const started =
    await db.owner`select record_id,version_id,initiated_by from routine_runs where enrollment_id=any(${ids}::uuid[]) order by record_id`;
  expect(started.map((row) => row.record_id)).toEqual([alice, bob].sort());
  expect(
    started.every((row) => row.version_id === versionId && row.initiated_by.type === 'user'),
  ).toBe(true);
  await db.owner`update routine_actions set expires_at=now()-interval '1 minute' where id=${prepared.body.actionId}`;
  expect((await confirm(other)).body).toEqual(result.body);

  const deleted = await s.record('Removed after preparation');
  const stale = await prepare([deleted]);
  expect(stale.status).toBe(200);
  await s.app.request(`/v1/records/${deleted}`, { method: 'DELETE', key: s.keys.admin });
  const rejected = await s.app.request(`/v1/routine-actions/${stale.body.actionId}/confirm`, {
    headers: admin,
    body: {},
  });
  expect(rejected.body).toMatchObject({ error: { code: 'record_ineligible' } });

  const merged = await s.post(`/v1/records/${alice}/merge`, { recordId: bob });
  expect(merged.status).toBe(200);
  const bobEnrollment =
    (
      await db.owner<{ id: string }[]>`
    select id from routine_enrollments where id=any(${ids}::uuid[]) and record_id=${bob}`
    )[0]?.id ?? '';
  expect(await s.enrollment(bobEnrollment)).toMatchObject({
    status: 'stopped',
    code: 'reviewed_target_changed',
  });
  expect(await s.runs(bobEnrollment)).toMatchObject([
    { status: 'discarded', record_id: bob, version_id: versionId },
  ]);

  const next = await s.propose({ manifest, code }, routineId);
  expect((await s.approve(next)).status).toBe(200);
  await s.maintenance.maintain();
  const aliceEnrollment = ids.find((id) => id !== bobEnrollment) ?? '';
  expect(await s.enrollment(aliceEnrollment)).toMatchObject({
    status: 'stopped',
    code: 'reviewed_version_changed',
  });
  expect(await s.runs(aliceEnrollment)).toMatchObject([
    { status: 'discarded', record_id: alice, version_id: versionId },
  ]);
});

it('prepares without writing, validates the reviewed input, and starts an atomic idempotent batch', async () => {
  const s = await setup();
  const { routineId, versionId } = await s.activate();
  const dana = await s.record('Dana');
  const omer = await s.record('Omer');
  const mcp = await s.app.mcpClient(s.keys.agent);
  try {
    const prepared = await mcp.call('prepare_enrollment', {
      routineId,
      recordIds: [dana, omer],
      input: { goal: 'Follow up' },
    });
    expect(prepared.isError, JSON.stringify(prepared.body)).toBe(false);
    expect(prepared.body).toMatchObject({
      versionId,
      records: [
        { id: dana, label: 'Dana' },
        { id: omer, label: 'Omer' },
      ],
      limits: { runs: 50, days: 30 },
      inputFields: [{ key: 'goal', description: 'The goal' }],
    });
    expect((await mcp.call('list_enrollments', { routineId })).body).toEqual({ enrollments: [] });
    const denied = await s.app.request(`/v1/routines/${routineId}/enrollments`, {
      key: s.keys.agent,
      body: { recordIds: [dana], input: { goal: 'Follow up' } },
    });
    expect(denied.status).toBe(403);
    const invalid = await s.post(`/v1/routines/${routineId}/enrollments`, {
      recordIds: [dana],
      input: { goal: 3 },
    });
    expect(invalid.body.error.code).toBe('invalid_input');
    const key = randomUUID();
    const receipt = `/v1/enrollments/starts/${key}`;
    expect(await s.app.request(receipt, { key: s.keys.admin })).toMatchObject({
      status: 200,
      body: { started: false },
    });
    const [first, second] = await Promise.all([
      s.start(routineId, [omer], { key, version: versionId }),
      s.start(routineId, [omer], { key, version: versionId }),
    ]);
    expect(first.status, JSON.stringify(first.body)).toBe(202);
    expect(second).toMatchObject({ status: 202, body: first.body });
    expect(await s.app.request(receipt, { key: s.keys.admin })).toMatchObject({
      status: 200,
      body: { started: true },
    });
    expect(await s.app.request(receipt, { key: s.keys.other })).toMatchObject({
      status: 200,
      body: { started: false },
    });
    await db.owner`update idempotency_keys set expires_at=now()-interval '1 hour' where key=${key}`;
    expect(await s.app.request(receipt, { key: s.keys.admin })).toMatchObject({
      status: 200,
      body: { started: true },
    });
    const duplicate = await s.start(routineId, [dana, omer]);
    expect(duplicate.body).toMatchObject({
      error: { code: 'already_enrolled', details: { recordId: omer } },
    });
    expect((await mcp.call('list_enrollments', { recordId: dana })).body).toEqual({
      enrollments: [],
    });
    const holder = await holdLock(
      db,
      (tx) => tx`select id from records where id=${dana} for update`,
    );
    const starts = [s.start(routineId, [dana]), s.start(routineId, [dana])];
    try {
      await lockWaiters(db, 2);
    } finally {
      await holder.release();
    }
    const results = await Promise.all(starts);
    expect(results.map((r) => r.status).sort()).toEqual([202, 409]);
    expect((await s.maintenance.maintain()).failed).toBe(0);
    expect(await s.executor.tick()).toEqual({ executed: 2 });
    for (const result of [first, ...results.filter((r) => r.status === 202)]) {
      const id = result.body.enrollments[0];
      expect(await s.enrollment(id)).toMatchObject({
        status: 'active',
        state: { goal: 'Follow up', reason: 'start' },
        nextWake: { reason: 'timer' },
        log: [{ reason: 'start', ended: 'wake' }],
      });
      expect(await s.runs(id)).toHaveLength(1);
    }
  } finally {
    await mcp.close();
  }
});

it('coalesces an event before claim, parks later events, and accepts an answer while paused', async () => {
  const s = await setup();
  const { routineId } = await s.activate();
  const record = await s.record('Dana');
  await s.event(record); // This older change has not yet reached the matcher.
  const id = await s.startOne(routineId, record);
  await s.executor.tick();
  expect(await s.maintenance.maintain()).toMatchObject({ queued: 0, failed: 0 });
  await s.due(id);
  const event = await s.event(record, 'participant');
  const holder = await holdLock(
    db,
    (tx) => tx`select id from routine_enrollments where id=${id} for no key update`,
  );
  const matching = s.maintenance.maintain();
  let claiming: ReturnType<typeof s.claim> | undefined;
  try {
    await lockWaiters(db, 1);
    claiming = s.claim(id);
    await lockWaiters(db, 2);
  } finally {
    await holder.release();
  }
  expect(await matching).toMatchObject({ failed: 0 });
  if (!claiming) throw new Error('claim was not started');
  const first = await claiming;
  expect((await first.context()).trigger).toMatchObject({ reason: 'event', event });
  const later = await s.event(record);
  expect(await s.maintenance.maintain()).toMatchObject({ queued: 0, failed: 0 });
  await s.executor.execute(first.run);
  expect((await s.review()).agentQuestions).toMatchObject([
    { question: 'What next?', record: { id: record } },
  ]);
  expect(await s.enrollment(id)).toMatchObject({ status: 'asking', nextWake: { reason: 'event' } });
  await s.maintenance.maintain();
  const next = await s.claim(id);
  expect((await next.context()).trigger).toMatchObject({ reason: 'event', event: later });
  await s.executor.execute(next.run);
  const [question] = (await s.review()).agentQuestions;
  if (!question) throw new Error('question missing');
  await s.post(`/v1/routines/${routineId}/pause`, {});
  expect(
    (await s.post(`/v1/review/requests/${question.id}/answer`, { option: 'Finish' })).status,
  ).toBe(200);
  expect(
    (await s.post(`/v1/review/requests/${question.id}/answer`, { text: 'again' })).body.error.code,
  ).toBe('not_open');
  await s.event(record);
  expect(await s.maintenance.maintain()).toMatchObject({ queued: 0, failed: 0 });
  expect((await s.review()).agentQuestions).toEqual([]);
  await s.post(`/v1/routines/${routineId}/resume`, {});
  await s.maintenance.maintain();
  const answered = await s.claim(id);
  expect((await answered.context()).trigger).toMatchObject({
    reason: 'answer',
    answer: { question: 'What next?', text: 'Finish', option: 'Finish', by: 'admin' },
  });
  await s.executor.execute(answered.run);
  expect(await s.enrollment(id)).toMatchObject({
    status: 'finished',
    outcome: 'Finish',
    nextWake: null,
  });
});

it('runs the fallback with its open question, then settles a concurrent answer and timer claim', async () => {
  const s = await setup();
  const { routineId } = await s.activate({
    manifest,
    code: `
    export async function main({ enrollment, trigger }: EnrollmentContext<'company'>) {
      if (trigger.reason === 'start') return enrollment.ask({ question: 'Can we proceed?' });
      await enrollment.note(enrollment.question?.text ?? trigger.answer?.text ?? 'missing');
      return enrollment.wake({ at: new Date().toISOString(), reason: 'Check later' });
    }`,
  });
  const id = await s.startOne(routineId, await s.record('Dana'));
  await s.executor.tick();
  await s.due(id);
  await s.executor.tick();
  expect((await s.enrollment(id)).lastLog).toMatchObject({
    reason: 'timer',
    note: 'Can we proceed?',
  });
  await s.due(id);
  const [question] = (await s.review()).agentQuestions;
  if (!question) throw new Error('question missing');
  const holder = await holdLock(
    db,
    (tx) => tx`select id from routine_enrollments where id=${id} for no key update`,
  );
  const answering = s.post(`/v1/review/requests/${question.id}/answer`, { text: 'Yes' });
  let claiming: ReturnType<typeof s.claim> | undefined;
  try {
    await lockWaiters(db, 1);
    claiming = s.claim(id);
    await lockWaiters(db, 2);
  } finally {
    await holder.release();
  }
  expect((await answering).status).toBe(200);
  if (!claiming) throw new Error('claim was not started');
  const step = await claiming;
  expect((await step.context()).trigger).toMatchObject({ reason: 'answer' });
  await s.executor.execute(step.run);
  expect(await s.runs(id)).toHaveLength(3);
  expect((await s.enrollment(id)).lastLog).toMatchObject({ reason: 'answer', note: 'Yes' });
});

it('keeps accepted starts and queued wake-ups across approval, and pins reviewed limits', async () => {
  const s = await setup();
  const v1 = await s.activate({ manifest: { ...manifest, limits: { runs: 2 } }, code });
  const record = await s.record('Dana');
  const v2 = await s.propose({ manifest, code }, v1.routineId);
  const hold = await holdLock(
    db,
    (tx) => tx`select id from routines where id=${v1.routineId} for no key update`,
  );
  const starting = s.start(v1.routineId, [record], { version: v1.versionId });
  let approving: ReturnType<typeof s.approve> | undefined;
  try {
    await lockWaiters(db, 1);
    approving = s.approve(v2);
    await lockWaiters(db, 2);
  } finally {
    await hold.release();
  }
  const started = await starting;
  expect(started.status).toBe(202);
  expect((await approving)?.status).toBe(200);
  const id = started.body.enrollments[0];
  expect(
    (await s.start(v1.routineId, [await s.record('Omer')], { version: v1.versionId })).body.error
      .code,
  ).toBe('routine_version_changed');
  const manual = await s.propose(
    {
      manifest: { ...manifest, when: { kind: 'manual', object: 'company' } },
      code: 'export async function main() {}',
    },
    v1.routineId,
  );
  expect((await s.approve(manual)).body.error.code).toBe('live_enrollments');
  await s.maintenance.maintain();
  const queued = await s.queued(id);
  expect(queued.version_id).toBe(v2.versionId);
  const v3 = await s.propose({ manifest, code }, v1.routineId);
  // Approval discards the queued start and leaves its wake-up for the new version.
  const old = await s.queued(id);
  expect((await s.approve(v3)).status).toBe(200);
  expect((await s.runs(id)).find(({ id }) => id === old.id)?.status).toBe('discarded');
  await s.maintenance.maintain();
  expect((await s.queued(id)).version_id).toBe(v3.versionId);
  await s.executor.tick();
  await s.due(id);
  await s.executor.tick();
  expect(await s.enrollment(id)).toMatchObject({
    status: 'expired',
    code: 'run_limit',
    runCount: 2,
    limits: { runs: 2 },
  });
});

it('records misses once, clamps the fallback, and expires a stuck enrollment while paused', async () => {
  const s = await setup();
  const { routineId } = await s.activate({ manifest, code: 'export async function main() {}' });
  const id = await s.startOne(routineId, await s.record('Dana'));
  await s.executor.tick();
  const first = await s.enrollment(id);
  expect(first).toMatchObject({
    log: [{ ended: 'none' }],
    status: 'active',
    nextWake: { reason: 'timer' },
  });
  expect(Date.parse(first.nextWake?.at ?? '') - Date.now()).toBeGreaterThan(86_390_000);
  await s.due(id);
  const second = await s.claim(id);
  await db.owner`update routine_runs set attempt=99,lease_until=now()-interval '1 second' where id=${second.run.runId}`;
  expect(await s.executor.claim(s.workspace, second.run.runId)).toBeNull();
  expect(await s.enrollment(id)).toMatchObject({
    status: 'stuck',
    nextWake: null,
    log: [{ ended: 'none' }, { ended: 'none' }],
  });
  await s.post(`/v1/routines/${routineId}/pause`, {});
  await db.owner`update routine_enrollments set expires_at=now()-interval '1 second' where id=${id}`;
  await s.maintenance.maintain();
  expect(await s.enrollment(id)).toMatchObject({ status: 'expired', code: 'time_limit' });
});

it('replays state effects and keeps a committed ending after a lost lease, with later effects refused', async () => {
  const s = await setup();
  const { routineId } = await s.activate();
  const id = await s.startOne(routineId, await s.record('Dana'));
  const first = await s.claim(id);
  expect((await first.effect(1, 'enrollment.save', { state: { first: true } })).body).toMatchObject(
    { replayed: false },
  );
  expect((await first.effect(1, 'enrollment.save', { state: { first: true } })).body).toMatchObject(
    { replayed: true },
  );
  expect((await first.context()).enrollment?.state).toBeNull();
  expect((await first.effect(2, 'enrollment.finish', { outcome: 'Done' })).status).toBe(200);
  expect((await first.effect(3, 'enrollment.note', { text: 'too late' })).body.error.code).toBe(
    'run_ended',
  );
  expect((await first.poll(1)).body.error.code).toBe('run_ended');
  await db.owner`update routines set failures=2 where id=${routineId}`;
  await db.owner`update routine_runs set lease_until=now()-interval '1 second' where id=${first.run.runId}`;
  expect(await s.executor.claim(s.workspace, first.run.runId)).toBeNull();
  expect((await db.owner`select failures from routines where id=${routineId}`)[0]?.failures).toBe(
    0,
  );
  expect(await s.enrollment(id)).toMatchObject({
    status: 'finished',
    state: { first: true },
    outcome: 'Done',
    log: [{ ended: 'finish', note: null }],
  });
});

it('serializes finish against pause and fences a stopped run', async () => {
  const s = await setup();
  const { routineId } = await s.activate({ manifest: { ...manifest, limits: { runs: 1 } }, code });
  const id = await s.startOne(routineId, await s.record('Dana'));
  const first = await s.claim(id);
  const holder = await holdLock(
    db,
    (tx) => tx`select id from routine_runs where id=${first.run.runId} for update`,
  );
  const pausing = s.post(`/v1/routines/${routineId}/pause`, {});
  let finishing: ReturnType<typeof first.effect> | undefined;
  try {
    await lockWaiters(db, 1);
    finishing = first.effect(1, 'enrollment.finish', { outcome: 'Done' });
    await lockWaiters(db, 2);
  } finally {
    await holder.release();
  }
  expect((await pausing).status).toBe(200);
  expect((await finishing)?.status).toBe(409);
  expect(await s.enrollment(id)).toMatchObject({
    status: 'active',
    nextWake: { reason: 'start' },
    log: [],
    runCount: 0,
  });
  await s.post(`/v1/routines/${routineId}/resume`, {});
  await s.maintenance.maintain();
  const second = await s.claim(id);
  const heldRun = await holdLock(
    db,
    (tx) => tx`select id from routine_runs where id=${second.run.runId} for update`,
  );
  const stopping = s.post(`/v1/enrollments/${id}/stop`, {});
  let saving: ReturnType<typeof second.effect> | undefined;
  try {
    await lockWaiters(db, 1);
    saving = second.effect(1, 'enrollment.save', { state: true });
    await lockWaiters(db, 2);
  } finally {
    await heldRun.release();
  }
  expect((await stopping).status).toBe(200);
  expect((await saving)?.status).toBe(409);
  expect(await s.enrollment(id)).toMatchObject({ status: 'stopped', nextWake: null, state: null });
});

it('starts and merges in both orders, moves a queued run, and fences the duplicate on conflict', async () => {
  const s = await setup();
  const { routineId } = await s.activate();
  const survivor = await s.record('Survivor');
  const incoming = await s.record('Incoming');
  const other = await s.record('Other');
  const merge = (from: string) => s.post(`/v1/records/${survivor}/merge`, { recordId: from });
  const first = await holdLock(
    db,
    (tx) => tx`select id from records where id=${incoming} for update`,
  );
  const starting = s.start(routineId, [incoming]);
  let merging: ReturnType<typeof merge> | undefined;
  try {
    await lockWaiters(db, 1);
    merging = merge(incoming);
    await lockWaiters(db, 2);
  } finally {
    await first.release();
  }
  const started = await starting;
  expect(started.status).toBe(202);
  expect((await merging)?.status).toBe(200);
  const id = started.body.enrollments[0];
  expect(await s.enrollment(id)).toMatchObject({ record: { id: survivor }, status: 'active' });
  await s.maintenance.maintain();
  expect((await s.queued(id)).record_id).toBe(survivor);

  const second = await holdLock(
    db,
    (tx) => tx`select id from records where id=${other} for update`,
  );
  const mergeFirst = merge(other);
  let startSecond: ReturnType<typeof s.start> | undefined;
  try {
    await lockWaiters(db, 1);
    startSecond = s.start(routineId, [other]);
    await lockWaiters(db, 2);
  } finally {
    await second.release();
  }
  expect((await mergeFirst).status).toBe(200);
  expect((await startSecond)?.body.error.code).toBe('record_ineligible');

  const duplicate = await s.record('Duplicate');
  const duplicateId = await s.startOne(routineId, duplicate);
  const running = await s.claim(duplicateId);
  expect((await merge(duplicate)).status).toBe(200);
  expect((await running.effect(1, 'enrollment.save', { state: true })).status).toBe(409);
  expect(await s.enrollment(duplicateId)).toMatchObject({ status: 'stopped', code: 'merged' });
  expect(await s.enrollment(id)).toMatchObject({ status: 'active' });
  await s.app.request(`/v1/records/${survivor}`, { key: s.keys.admin, method: 'DELETE' });
  expect(await s.enrollment(id)).toMatchObject({ status: 'stopped', code: 'record_gone' });
});

it('preserves a parked snapshot and a new event during replay, and settles an expired waiting run', async () => {
  const s = await setup();
  const { routineId } = await s.activate({
    manifest: { ...manifest, agent: { tools: ['retainer.read'] } },
    code: parkCode,
  });
  const record = await s.record('Dana');
  const id = await s.startOne(routineId, record);
  const start = await s.claim(id);
  const snapshot = await start.context();
  await s.executor.execute(start.run);
  const [task] = await db.owner<
    { session_id: string }[]
  >`select session_id from agent_tasks where routine_run_id=${start.run.runId}`;
  if (!task) throw new Error('No task was parked');
  await s.event(record);
  expect(await s.maintenance.maintain()).toMatchObject({ queued: 0, failed: 0 });
  await inWorkspace(s.app.sql, s.workspace, async (tx) => {
    await lockTaskForEnding(tx, task.session_id);
    await completeTask(tx, task.session_id, {
      status: 'completed',
      answer: { note: 'Agent checked' },
    });
  });
  expect(await s.maintenance.maintain()).toMatchObject({ queued: 0, failed: 0 });
  const replay = await s.claim(id);
  expect(replay.run.runId).toBe(start.run.runId);
  const context = await replay.context();
  expect(context.trigger).toEqual(snapshot.trigger);
  expect(context.enrollment).toEqual(snapshot.enrollment);
  await s.executor.execute(replay.run);
  expect(await s.enrollment(id)).toMatchObject({
    lastLog: { note: 'Agent checked' },
    nextWake: { reason: 'event' },
  });
  await s.maintenance.maintain();
  const event = await s.claim(id);
  await s.executor.execute(event.run);
  await db.owner`update routine_runs set expires_at=now()-interval '1 second' where id=${event.run.runId}`;
  const discovery = db.connect({ role: 'retainer_executor', max: 1 });
  const maintenance = new ChangeMaintenance(
    s.app.sql,
    discovery,
    undefined,
    undefined,
    undefined,
    configuredAgentMaintenance(loadConfig({ DATABASE_URL: db.url }), s.app.sql, discovery),
  );
  expect((await maintenance.tick()).failed).toBe(0);
  expect(
    await db.owner`select status, code from routine_runs where id = ${event.run.runId}`,
  ).toEqual([{ status: 'expired', code: 'run_expired' }]);
  expect(await s.enrollment(id)).toMatchObject({
    status: 'active',
    lastLog: { reason: 'event', ended: 'none' },
    nextWake: { reason: 'timer' },
  });
});

it('does not deadlock when pausing against a waiting task completing', async () => {
  const s = await setup();
  const { routineId } = await s.activate({
    manifest: { ...manifest, agent: { tools: ['retainer.read'] } },
    code: parkCode,
  });
  const id = await s.startOne(routineId, await s.record('Dana'));
  const start = await s.claim(id);
  await s.executor.execute(start.run);
  const [task] = await db.owner<
    { session_id: string }[]
  >`select session_id from agent_tasks where routine_run_id=${start.run.runId}`;
  if (!task) throw new Error('No task was parked');
  const holder = await holdLock(
    db,
    (tx) => tx`select id from routine_runs where id=${start.run.runId} for update`,
  );
  const pausing = s.post(`/v1/routines/${routineId}/pause`, {});
  let completing: Promise<boolean> | undefined;
  try {
    await lockWaiters(db, 1);
    completing = inWorkspace(s.app.sql, s.workspace, async (tx) => {
      await lockTaskForEnding(tx, task.session_id);
      return completeTask(tx, task.session_id, {
        status: 'completed',
        answer: { note: 'Late answer' },
      });
    });
    await lockWaiters(db, 2);
  } finally {
    await holder.release();
  }
  expect((await pausing).status).toBe(200);
  expect(await completing).toBe(false);
  expect(await s.enrollment(id)).toMatchObject({ status: 'active', nextWake: { reason: 'start' } });
  expect((await s.runs(id))[0]?.status).toBe('stopped');
  await s.post(`/v1/routines/${routineId}/resume`, {});
  await s.maintenance.maintain();
  expect((await s.claim(id)).run.runId).not.toBe(start.run.runId);
});

it('previews the first turn with sample input and never stores an enrollment', async () => {
  const s = await setup();
  await s.record('Dana');
  const preview = await s.post('/v1/routines/preview', {
    manifest,
    code,
    sampleInput: { goal: 'Sample' },
  });
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  await s.executor.tick();
  const result = await s.app.request(`/v1/routines/previews/${preview.body.previewId}`, {
    key: s.keys.admin,
  });
  expect(result.body.runs).toMatchObject([
    {
      status: 'succeeded',
      calls: [
        { operation: 'enrollment.note', state: 'reported' },
        {
          operation: 'enrollment.save',
          state: 'reported',
          result: { state: { goal: 'Sample', reason: 'start' } },
        },
        { operation: 'enrollment.wake', state: 'reported' },
      ],
    },
  ]);
  expect(
    await db.owner`select id from routine_enrollments where workspace_id=${s.workspace}`,
  ).toEqual([]);
});

it('rejects effects after an enrollment ending in a preview', async () => {
  const s = await setup();
  await s.record('Dana');
  const preview = await s.post('/v1/routines/preview', {
    manifest,
    code: `
export async function main({ enrollment }: EnrollmentContext<'company'>) {
  await enrollment.finish({ outcome: 'Done' });
  await enrollment.note('Too late');
}
`,
    sampleInput: { goal: 'Sample' },
  });
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  await s.executor.tick();
  const result = await s.app.request(`/v1/routines/previews/${preview.body.previewId}`, {
    key: s.keys.admin,
  });
  expect(result.body.runs).toMatchObject([
    {
      status: 'failed',
      code: 'routine_error',
      output: { error: 'the enrollment run already ended' },
      calls: [{ operation: 'enrollment.finish', state: 'reported' }],
    },
  ]);
});

it('checks the filter at start and lets a later timer run after the record changes', async () => {
  const s = await setup();
  const { routineId } = await s.activate({
    manifest: { ...manifest, if: { name: { eq: 'Eligible' } } },
    code,
  });
  const ineligible = await s.record('Ineligible');
  expect((await s.start(routineId, [ineligible])).body.error.code).toBe('record_ineligible');
  const eligible = await s.record('Eligible');
  const id = await s.startOne(routineId, eligible);
  await s.executor.tick();
  const edited = await s.app.request(`/v1/records/${eligible}`, {
    method: 'PATCH',
    key: s.keys.admin,
    body: { values: { name: 'Renamed' } },
  });
  expect(edited.status).toBe(200);
  await s.due(id);
  await s.executor.tick();
  expect(await s.enrollment(id)).toMatchObject({
    status: 'active',
    lastLog: { reason: 'timer', note: 'Checked Renamed', ended: 'wake' },
  });
});

it('rejects new starts with a stale condition and keeps existing enrollments running', async () => {
  const s = await setup();
  const field = {
    name: 'qualification',
    label: 'Qualification',
    type: 'text',
    isFilterable: true,
  };
  const created = await s.post('/v1/schema/changes', {
    operations: [{ op: 'create_field', object: 'company', field }],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const { routineId } = await s.activate({
    manifest: { ...manifest, if: { qualification: { eq: 'Ready' } } },
    code,
  });
  const company = await s.post('/v1/objects/company/records', {
    values: { name: 'Existing', qualification: 'Ready' },
  });
  expect(company.status).toBe(201);
  const id = await s.startOne(routineId, company.body.id);
  await s.executor.tick();

  const removed = await s.post('/v1/schema/changes', {
    operations: [{ op: 'delete_field', object: 'company', field: field.name }],
  });
  expect(removed.status, JSON.stringify(removed.body)).toBe(200);
  const rejected = await s.start(routineId, [await s.record('New')]);
  expect(rejected.status).toBe(409);
  expect(rejected.body.error).toMatchObject({
    code: 'check_failed',
    message: expect.stringContaining('Update and approve'),
  });

  await s.due(id);
  await s.executor.tick();
  expect(await s.enrollment(id)).toMatchObject({
    status: 'active',
    lastLog: { reason: 'timer', note: 'Checked Existing', ended: 'wake' },
  });
  const routine = await s.app.request(`/v1/routines/${routineId}`, { key: s.keys.admin });
  expect(routine.body).toMatchObject({ status: 'active' });
});

it('defers wakes when the hourly allowance is full and admits new starts', async () => {
  const s = await setup();
  const { routineId, versionId } = await s.activate();
  const id = await s.startOne(routineId, await s.record('Dana'));
  await s.executor.tick();
  await db.owner`
    insert into routine_runs(workspace_id,routine_id,version_id,source_id,mode,trigger_kind,status,finished_at)
    select v.workspace_id,v.routine_id,v.id,v.source_id,'run','record','succeeded',now()
    from routine_versions v cross join generate_series(1,200) where v.id=${versionId}`;
  await s.due(id);
  expect(await s.runs(id)).toHaveLength(1);
  expect(await s.enrollment(id)).toMatchObject({ nextWake: { reason: 'timer' } });
  const other = await s.startOne(routineId, await s.record('Omer'));
  expect(await s.executor.tick()).toEqual({ executed: 1 });
  expect(await s.enrollment(other)).toMatchObject({ lastLog: { reason: 'start' } });
  expect(await s.runs(id)).toHaveLength(1);
  await db.owner`update routine_runs set created_at=now()-interval '2 hours'
    where routine_id=${routineId} and trigger_kind='record'`;
  expect(await s.maintenance.maintain()).toMatchObject({ queued: 1, failed: 0 });
  expect(await s.executor.tick()).toEqual({ executed: 1 });
  expect(await s.enrollment(id)).toMatchObject({ lastLog: { reason: 'timer' } });
});

it('lets deletion fence a run while its write waits for the record', async () => {
  const s = await setup();
  const { routineId } = await s.activate();
  const recordId = await s.record('Before');
  const id = await s.startOne(routineId, recordId);
  const run = await s.claim(id);
  // Delete gets the record, then waits for the routine before fencing the
  // run. The concurrent write must wait without taking the run's lock.
  const holder = await holdLock(
    db,
    (tx) => tx`select id from routines where id=${routineId} for no key update`,
  );
  const deleting = s.app.request(`/v1/records/${recordId}`, {
    method: 'DELETE',
    key: s.keys.admin,
  });
  let writing: ReturnType<typeof run.effect> | undefined;
  try {
    await lockWaiters(db, 1);
    writing = run.effect(1, 'record.update', {
      object: 'company',
      id: recordId,
      values: { name: 'After' },
    });
    await lockWaiters(db, 2);
    const locked =
      await db.owner`select id from routine_runs where id=${run.run.runId} for update nowait`;
    expect(locked).toHaveLength(1);
  } finally {
    await holder.release();
  }
  expect((await deleting).status).toBe(200);
  expect((await writing)?.status).toBe(409);
  expect(await s.enrollment(id)).toMatchObject({ status: 'stopped', code: 'record_gone' });
  expect(
    await db.owner`select 1 from routine_run_results where run_id=${run.run.runId} and state='done'`,
  ).toEqual([]);
});

it('commits one CRM write when two copies of an enrollment effect arrive together', async () => {
  const s = await setup();
  const { routineId } = await s.activate();
  const id = await s.startOne(routineId, await s.record('Enrolled'));
  const run = await s.claim(id);
  const args = { object: 'company', values: { name: 'Created once' } };
  const results = await Promise.all([
    run.effect(1, 'record.create', args),
    run.effect(1, 'record.create', args),
  ]);
  expect(results.map((result) => result.status)).toEqual([200, 200]);
  expect(results.map((result) => result.body.replayed).sort()).toEqual([false, true]);
  expect(results[0]?.body.result).toEqual(results[1]?.body.result);
  expect(
    await db.owner`select id from records where workspace_id=${s.workspace} and label='Created once'`,
  ).toEqual([{ id: results[0]?.body.result.id }]);
  expect(
    await db.owner`select 1 from record_changes where record_id=${results[0]?.body.result.id}`,
  ).toHaveLength(1);
});

it('coalesces event pages into the newest matching event without enqueueing extra runs', async () => {
  const s = await setup();
  const { routineId } = await s.activate();
  const record = await s.record('Dana');
  const id = await s.startOne(routineId, record);
  await s.executor.tick();
  await s.event(record);
  await s.event(record, 'participant');
  const newest = await s.event(record);
  expect(await dispatchRoutines(s.app.sql, s.workspace, 1)).toMatchObject({ failed: 0 });
  expect(await s.maintenance.maintain()).toMatchObject({ queued: 1, failed: 0 });
  expect((await (await s.claim(id)).context()).trigger).toMatchObject({
    reason: 'event',
    event: newest,
  });
  expect(await s.runs(id)).toHaveLength(2);
});

it('schedules recovery when completion reports a stop without a control transition', async () => {
  const s = await setup();
  const { routineId } = await s.activate();
  const id = await s.startOne(routineId, await s.record('Dana'));
  const run = await s.claim(id);
  await s.executor.complete(run.run, {
    status: 'succeeded',
    output: { outcome: 'stopped', code: 'routine_paused' },
  });
  expect(await s.enrollment(id)).toMatchObject({
    status: 'active',
    nextWake: { reason: 'timer' },
    lastLog: { ended: 'none' },
  });
});

it('rolls back a tentative CRM write if Stop wins before it is fenced', async () => {
  const s = await setup();
  const { routineId } = await s.activate();
  const id = await s.startOne(routineId, await s.record('Enrolled'));
  const target = await s.record('Before');
  const run = await s.claim(id);
  const holder = await holdLock(
    db,
    (tx) => tx`select id from routines where id=${routineId} for no key update`,
  );
  const stopping = s.post(`/v1/enrollments/${id}/stop`, {});
  let writing: ReturnType<typeof run.effect> | undefined;
  try {
    await lockWaiters(db, 1);
    writing = run.effect(1, 'record.update', {
      object: 'company',
      id: target,
      values: { name: 'After' },
    });
    await lockWaiters(db, 2);
  } finally {
    await holder.release();
  }
  expect((await stopping).status).toBe(200);
  expect((await writing)?.status).toBe(409);
  expect((await s.app.request(`/v1/records/${target}`, { key: s.keys.admin })).body.label).toBe(
    'Before',
  );
  expect(
    await db.owner`select 1 from field_assertions where record_id=${target} and value=to_jsonb('After'::text)`,
  ).toEqual([]);
  expect(await db.owner`select 1 from routine_run_results where run_id=${run.run.runId}`).toEqual(
    [],
  );
});
