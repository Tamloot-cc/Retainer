import { randomUUID } from 'node:crypto';
import { executeRoutine } from '@retainer/runner/routine';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { lockMemberExclusive } from '../../src/db/tx.js';
import { ExtensionQueue } from '../../src/extension-runtime/queue.js';
import type { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { createOpsHandler } from '../../src/lambda/ops.js';
import { RoutineExecutor, RoutineMaintenance } from '../../src/worker/routines.js';
import { endLostMemberships } from '../../src/workspaces/leaving.js';
import {
  createOrganization,
  moveWorkspace,
  setOrganizationMember,
  setWorkspaceMember,
} from '../../src/workspaces/organizations.js';
import { AUTH_SECRET, ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { startTestApp } from '../helpers/app.js';
import { holdLock, lockWaiters, useTestDatabase } from '../helpers/db.js';
import { extensionFixture } from '../helpers/extensions.js';
import { testRunTokens } from '../helpers/model.js';

/**
 * A routine calling an extension's tool (routines spec §8, extension tools
 * spec 4), against real Postgres: the call is the extension's own job in its
 * own lane, keyed by the run and position, and only the calling run polls it.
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

async function setup(
  connection: 'workspace' | 'member' = 'workspace',
  writerBuild?: string,
  enrollmentLimits?: { max: number; gapHours: number },
) {
  const installId = randomUUID(),
    toolId = randomUUID();
  const manifest = extensionFixture({
    connection,
    scopes: ['read'],
    functions: [
      ...(connection === 'member'
        ? [
            {
              universalId: randomUUID(),
              name: 'connect',
              description: 'Connects the member tool fixture',
              handlerDigest: 'b'.repeat(64),
              timeoutSeconds: 60,
              trigger: { kind: 'connect' as const },
              inputSchema: { type: 'object', additionalProperties: false } as const,
            },
          ]
        : []),
      {
        universalId: installId,
        name: 'setup',
        description: 'Tool fixture setup',
        handlerDigest: 'b'.repeat(64),
        timeoutSeconds: 60,
        trigger: { kind: 'install' },
        inputSchema: { type: 'object', additionalProperties: false },
      },
      {
        universalId: toolId,
        name: 'check_address',
        description: 'Checks whether an address is deliverable.',
        handlerDigest: 'b'.repeat(64),
        timeoutSeconds: 60,
        trigger: {
          kind: 'tool',
          title: 'Check an address',
          effect: enrollmentLimits ? 'send' : 'read',
          connection,
          outputSchema: {
            type: 'object',
            properties: { deliverable: { type: 'boolean' } },
            required: ['deliverable'],
            additionalProperties: false,
          },
        },
        inputSchema: {
          type: 'object',
          properties: { address: { type: 'string' } },
          required: ['address'],
          additionalProperties: false,
        },
      },
    ],
  });
  const catalog = new ExtensionCatalog([
      { manifest, actorCeiling: 'integration', runtimeEnabled: true },
    ]),
    release = catalog.get(manifest.universalId, manifest.version);
  const app = startTestApp(
    {
      ...db,
      connect: (options) => db.connect({ ...options, writerBuild }),
    },
    {
      extensionCatalog: catalog,
      extensionActivation: new Set([release.digest]),
      runTokens: tokens,
      routines: { available: true, modelAvailable: false },
    },
  );
  const { workspace, keys } = await app.setupWorkspace(
    { name: `Routine tools ${randomUUID()}` },
    { admin: { actor: { type: 'user', id: 'admin', name: 'Ada' }, scopes: ['admin'] } },
  );
  workspaces.push(workspace.id);
  const input = { registrationId: manifest.universalId, version: manifest.version, settings: {} };
  const plan = await app.request('/v1/extensions/preview', { key: keys.admin, body: input });
  const installed = await app.request('/v1/extensions', {
    key: keys.admin,
    body: { ...input, planDigest: plan.body.planDigest },
    headers: { 'Idempotency-Key': randomUUID() },
  });
  expect(installed.status).toBe(201);
  const queue = new ExtensionQueue(app.sql, catalog.runtime);
  const [pending] = await db.owner`
    select id from extension_jobs where installation_id=${installed.body.id} and trigger_kind='install'`;
  const setupRun = await queue.claim(workspace.id, pending?.id, 'setup');
  if (!setupRun) throw new Error('setup missing');
  await queue.complete(setupRun, { status: 'succeeded' });
  const executor = new RoutineExecutor({
    sql: app.sql,
    discoverySql: db.connect({ role: 'retainer_executor', max: 1 }),
    tokens,
    driver: {
      invoke: (_e, invocation, signal) => executeRoutine(invocation, signal, app.inProcessFetch),
    },
    executable: { releaseDigest: 'a'.repeat(64) } as never,
    apiOrigin: 'http://retainer.test/',
    owner: 'test-executor',
    config: { catalog: catalog.runtime, modelAvailable: false },
  });
  // The same tool contract is checked for manual and enrollment runs.
  const source = {
    manifest: {
      when: { kind: enrollmentLimits ? 'enrollment' : 'manual', object: 'company', label: 'Check' },
      ...(enrollmentLimits
        ? { limits: { days: 90, tools: { check_address: enrollmentLimits } } }
        : {}),
      uses: { tools: ['check_address'], model: false },
    },
    code: enrollmentLimits
      ? `export async function main({ enrollment }: EnrollmentContext<'company'>) {
  return enrollment.wake({ at: new Date().toISOString(), reason: 'Check again' });
}
`
      : `export async function main({ retainer }: RoutineContext<'company'>) {
  const { deliverable } = await retainer.tools.check_address({ address: 'ada@example.com' });
  return { deliverable };
}
`,
  };
  const validated = await app.request('/v1/routines/validate', { key: keys.admin, body: source });
  expect(validated.body.problems).toEqual([]);
  await executor.tick();
  const proposed = await app.request('/v1/routines', {
    key: keys.admin,
    body: {
      ...source,
      name: 'Check addresses',
      description: 'Check the address.',
      summary: 'Checks an address.',
      report: { verdict: 'full', gaps: [] },
    },
  });
  expect(proposed.status).toBe(201);
  const { routineId, versionId } = proposed.body;
  expect(
    (
      await app.request(`/v1/routines/${routineId}/versions/${versionId}/approve`, {
        key: keys.admin,
        body: {},
      })
    ).status,
  ).toBe(200);
  const company = await app.request('/v1/objects/company/records', {
    key: keys.admin,
    body: { values: { name: 'Acme' } },
  });
  const claim = async (runId: string) => {
    const claimed = await executor.claim(workspace.id, runId);
    if (!claimed) throw new Error('run not claimed');
    const token = await tokens.issueRoutine(
      workspace.id,
      { runId: claimed.runId, routineId, fence: claimed.fence, mode: 'run', tools: claimed.tools },
      new Date(Date.now() + 60000),
    );
    return { runId: claimed.runId, token, claimed };
  };
  const press = async (recordId: string = company.body.id) => {
    const pressed = await app.request(`/v1/routines/${routineId}/run`, {
      key: keys.admin,
      body: { recordIds: [recordId] },
    });
    expect(pressed.status).toBe(202);
    return claim(pressed.body.runs[0]);
  };
  const another = async () =>
    (
      await app.request('/v1/objects/company/records', {
        key: keys.admin,
        body: { values: { name: 'Globex' } },
      })
    ).body.id as string;
  return {
    app,
    workspace: workspace.id,
    keys,
    queue,
    routineId,
    versionId,
    press,
    claim,
    another,
    catalog,
    executor,
    installationId: installed.body.id as string,
  };
}

describe('routine tool calls', () => {
  it('serializes a reviewed member-tool run against membership removal', async () => {
    const s = await setup('member');
    const email = `reviewer-${randomUUID()}@example.com`;
    const { userId, cookie } = await startAccountsApp(db).signIn({ email });
    const organization = await createOrganization(db.owner, { name: 'Member tool review' });
    await setOrganizationMember(db.owner, { organization: organization.id, role: 'member', email });
    await moveWorkspace(db.owner, { workspace: s.workspace, organization: organization.id });
    await setWorkspaceMember(db.owner, { workspace: s.workspace, email, role: 'editor' });
    await db.owner`
      insert into extension_connections(workspace_id,installation_id,owner,owner_id,state)
      values(${s.workspace},${s.installationId},${db.owner.json({ type: 'user', id: userId })},${userId},'active')`;
    const app = startTestApp(db, {
      accountsSecret: AUTH_SECRET,
      publicOrigin: ORIGIN,
      extensionCatalog: s.catalog,
      runTokens: tokens,
      routines: { available: true },
    });
    const headers = {
      cookie,
      origin: ORIGIN,
      'X-Retainer-Client': 'web',
      'X-Retainer-Workspace': s.workspace,
    };
    const prepared = await app.request('/v1/routine-actions', {
      headers,
      body: { kind: 'run', routineId: s.routineId, recordIds: [await s.another()] },
    });
    expect(prepared.status).toBe(200);

    const membership = { workspaceId: s.workspace, userId };
    const removal = await holdLock(
      db,
      (tx) => lockMemberExclusive(tx, s.workspace, userId),
      async (tx) => {
        await tx`delete from workspace_members where workspace_id=${s.workspace} and user_id=${userId}`;
        await endLostMemberships(tx, [membership]);
      },
    );
    const confirmation = app.request(`/v1/routine-actions/${prepared.body.actionId}/confirm`, {
      headers,
      body: {},
    });
    try {
      await lockWaiters(db, 1);
    } finally {
      await removal.release();
    }
    expect((await confirmation).status).toBe(403);
    expect(
      await db.owner`select id from routine_runs where routine_id=${s.routineId} and mode='run'`,
    ).toHaveLength(0);
  });

  it('tests a manual member tool with the initiating admin’s own connection', async () => {
    const s = await setup('member');
    const email = `admin-${randomUUID()}@example.com`;
    const { userId, cookie } = await startAccountsApp(db).signIn({ email, name: 'Routine Admin' });
    const organization = await createOrganization(db.owner, { name: 'Member tools' });
    await setOrganizationMember(db.owner, { organization: organization.id, role: 'owner', email });
    await moveWorkspace(db.owner, { workspace: s.workspace, organization: organization.id });
    const [connection] = await db.owner<{ id: string }[]>`
      insert into extension_connections(workspace_id,installation_id,owner,owner_id,state)
      values(${s.workspace},${s.installationId},
        ${db.owner.json({ type: 'user', id: userId })},${userId},'active') returning id`;
    const accountsApp = startTestApp(db, {
      accountsSecret: AUTH_SECRET,
      publicOrigin: ORIGIN,
      extensionCatalog: s.catalog,
      runTokens: tokens,
      routines: { available: true },
    });
    const tested = await accountsApp.request(
      `/v1/routines/${s.routineId}/versions/${s.versionId}/test`,
      {
        headers: {
          cookie,
          origin: ORIGIN,
          'X-Retainer-Client': 'web',
          'X-Retainer-Workspace': s.workspace,
        },
        body: { recordId: await s.another() },
      },
    );
    expect(tested.status).toBe(202);
    const claimed = await s.executor.claim(s.workspace, tested.body.runId);
    if (!claimed) throw new Error('test run not claimed');
    const key = await tokens.issueRoutine(
      s.workspace,
      {
        runId: claimed.runId,
        routineId: s.routineId,
        fence: claimed.fence,
        mode: 'test',
        tools: claimed.tools,
      },
      new Date(Date.now() + 60_000),
    );
    const result = await accountsApp.request('/v1/routines/runtime/effects', {
      key,
      body: {
        position: 1,
        operation: 'tool',
        args: { name: 'check_address', input: { address: 'test@example.com' } },
      },
    });
    expect(result.body).toMatchObject({ state: 'pending' });
    const [job] = await db.owner`select connection_id,caller_user_id from extension_jobs
      where id=${result.body.tool.callId}`;
    expect(job).toEqual({ connection_id: connection?.id, caller_user_id: userId });
  });

  it('counts an enrollment send once across retries and retains limits after old runs are pruned', async () => {
    const s = await setup('workspace', undefined, { max: 6, gapHours: 24 });
    const started = await s.app.request(`/v1/routines/${s.routineId}/enrollments`, {
      key: s.keys.admin,
      body: { recordIds: [await s.another()], input: {} },
    });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const id = started.body.enrollments[0] as string;
    const maintenance = new RoutineMaintenance(
      s.app.sql,
      db.connect({ role: 'retainer_executor', max: 1 }),
    );
    async function queued() {
      const [row] = await db.owner<
        { id: string }[]
      >`select id from routine_runs where enrollment_id=${id} and status='queued'`;
      if (!row) throw new Error('No queued run');
      return s.claim(row.id);
    }
    const effect = (
      token: string,
      position: number,
      operation = 'tool',
      args: object = {
        name: 'check_address',
        input: { address: 'test@example.com' },
      },
    ) =>
      s.app.request('/v1/routines/runtime/effects', {
        key: token,
        body: { position, operation, args },
      });
    const count = async () =>
      (
        await db.owner`select tool_counts->'check_address'->>'count' as count
      from routine_enrollments where id=${id}`
      )[0]?.count;
    const first = await queued();
    const [one, two] = await Promise.all([effect(first.token, 1), effect(first.token, 1)]);
    expect(one.body).toMatchObject({ state: 'pending' });
    expect(two.body).toEqual(one.body);
    const job = await s.queue.claim(s.workspace, one.body.tool.callId, 'enrollment-send');
    if (!job) throw new Error('send was not admitted');
    await s.queue.complete(job, { status: 'succeeded', output: { deliverable: true } });
    await db.owner`update routine_runs set lease_until=now()-interval '1 second' where id=${first.runId}`;
    const retry = await s.claim(first.runId);
    expect((await effect(retry.token, 1)).body).toEqual(one.body);
    expect(await count()).toBe('1');
    expect((await effect(retry.token, 2)).body.error.code).toBe('too_soon');
    for (let position = 3; position <= 7; position++) {
      await db.owner`update routine_enrollments set tool_counts=jsonb_set(tool_counts,
        '{check_address,lastAt}',to_jsonb(now()-interval '25 hours')) where id=${id}`;
      expect((await effect(retry.token, position)).body.state).toBe('pending');
    }
    expect(await count()).toBe('6');
    const over = await Promise.all([effect(retry.token, 8), effect(retry.token, 8)]);
    expect(over.map((result) => result.body.error.code)).toEqual([
      'limit_reached',
      'limit_reached',
    ]);
    expect(await count()).toBe('6');
    expect(
      (
        await effect(retry.token, 9, 'enrollment.wake', {
          at: new Date().toISOString(),
          reason: 'Later',
        })
      ).status,
    ).toBe(200);
    await s.executor.complete(retry.claimed, { status: 'succeeded' });
    await db.owner`update routine_runs set finished_at=now()-interval '31 days' where id=${retry.runId}`;
    await db.owner`update routine_enrollments set wake_at=now()-interval '1 second' where id=${id}`;
    expect((await maintenance.maintain()).failed).toBe(0);
    expect(await db.owner`select 1 from routine_runs where id=${retry.runId}`).toEqual([]);
    const next = await queued();
    expect((await effect(next.token, 1)).body.error.code).toBe('limit_reached');
    const detail = await s.app.request(`/v1/enrollments/${id}`, { key: s.keys.admin });
    expect(detail.body.log).toMatchObject([{ runId: null, reason: 'start' }]);
  });

  it('binds member sends to the enrollment starter and refuses a disabled member', async () => {
    const s = await setup('member', undefined, { max: 6, gapHours: 24 });
    const email = `starter-${randomUUID()}@example.com`;
    const { userId, cookie } = await startAccountsApp(db).signIn({
      email,
      name: 'Enrollment Starter',
    });
    const organization = await createOrganization(db.owner, { name: 'Enrollment member tools' });
    await setOrganizationMember(db.owner, { organization: organization.id, role: 'owner', email });
    await moveWorkspace(db.owner, { workspace: s.workspace, organization: organization.id });
    const [connection] = await db.owner<{ id: string }[]>`
      insert into extension_connections(workspace_id,installation_id,owner,owner_id,state)
      values(${s.workspace},${s.installationId},
        ${db.owner.json({ type: 'user', id: userId })},${userId},'active') returning id`;
    const accountsApp = startTestApp(db, {
      accountsSecret: AUTH_SECRET,
      publicOrigin: ORIGIN,
      extensionCatalog: s.catalog,
      runTokens: tokens,
      routines: { available: true },
    });
    const started = await accountsApp.request(`/v1/routines/${s.routineId}/enrollments`, {
      headers: {
        cookie,
        origin: ORIGIN,
        'X-Retainer-Client': 'web',
        'X-Retainer-Workspace': s.workspace,
      },
      body: { recordIds: [await s.another()], input: {} },
    });
    expect(started.status).toBe(202);
    const [run] = await db.owner<
      { id: string }[]
    >`select id from routine_runs where enrollment_id=${started.body.enrollments[0]}`;
    if (!run) throw new Error('No enrollment run');
    const { token } = await s.claim(run.id);
    const effect = (position: number) =>
      accountsApp.request('/v1/routines/runtime/effects', {
        key: token,
        body: {
          position,
          operation: 'tool',
          args: { name: 'check_address', input: { address: 'test@example.com' } },
        },
      });
    const queued = await effect(1);
    expect(queued.body).toMatchObject({ state: 'pending' });
    const [job] =
      await db.owner`select connection_id,caller_user_id from extension_jobs where id=${queued.body.tool.callId}`;
    expect(job).toEqual({ connection_id: connection?.id, caller_user_id: userId });
    await db.owner`update users set disabled_at=now() where id=${userId}`;
    expect((await effect(2)).body.error.code).toBe('member_account');
    expect(
      await s.queue.claim(s.workspace, queued.body.tool.callId, 'disabled-starter'),
    ).toBeNull();
  });

  it('queues the tool as its own job, and only the calling run polls its output', async () => {
    const s = await setup();
    const { runId, token } = await s.press();
    const effect = (body: unknown, key = token) =>
      s.app.request('/v1/routines/runtime/effects', { key, body });
    const notListed = await effect({
      position: 1,
      operation: 'tool',
      args: { name: 'send_email', input: {} },
    });
    expect(notListed.body.error.code).toBe('tool_not_listed');
    // The refusal keeps position 1, so the call is the second.
    const call = {
      position: 2,
      operation: 'tool',
      args: { name: 'check_address', input: { address: 'ada@example.com' } },
    };
    const started = await effect(call);
    expect(started.body).toMatchObject({ state: 'pending', tool: { callId: expect.any(String) } });
    // Asked again (a retried run), the same call comes back: nothing is queued twice.
    expect((await effect(call)).body.tool.callId).toBe(started.body.tool.callId);
    const jobs = await db.owner<
      { id: string; trigger_kind: string; caller_run_id: string; dedupe_key: string }[]
    >`
      select id,trigger_kind,caller_run_id,dedupe_key from extension_jobs where trigger_kind='tool'`;
    expect(jobs).toEqual([
      {
        id: started.body.tool.callId,
        trigger_kind: 'tool',
        caller_run_id: runId,
        dedupe_key: `routine:${runId}:2`,
      },
    ]);
    expect((await s.app.request('/v1/routines/runtime/effects/2', { key: token })).body.state).toBe(
      'pending',
    );
    // The extension runs it and answers within its output schema.
    const lease = await s.queue.claim(s.workspace, started.body.tool.callId, 'tool-runner');
    if (!lease) throw new Error('tool job not claimed');
    await s.queue.complete(lease, { status: 'succeeded', output: { deliverable: true } });
    const polled = await s.app.request('/v1/routines/runtime/effects/2', { key: token });
    expect(polled.body).toEqual({ state: 'done', result: { deliverable: true }, replayed: false });
    // Another run cannot read this call's output.
    const other = await s.press(await s.another());
    expect(
      (await s.app.request('/v1/routines/runtime/effects/2', { key: other.token })).status,
    ).toBe(404);
    // The run's view names the tool and its effect, so a read-only call is not a change (#151).
    const view = await s.app.request(`/v1/routines/${s.routineId}/runs/${runId}`, {
      key: s.keys.admin,
    });
    expect(view.body.calls.find((c: { position: number }) => c.position === 2)).toMatchObject({
      operation: 'tool',
      state: 'done',
      tool: { name: 'check_address', effect: 'read' },
    });
  });

  it('output outside the schema fails the call', async () => {
    const s = await setup();
    const { token } = await s.press();
    const started = await s.app.request('/v1/routines/runtime/effects', {
      key: token,
      body: {
        position: 1,
        operation: 'tool',
        args: { name: 'check_address', input: { address: 'x@y.z' } },
      },
    });
    const lease = await s.queue.claim(s.workspace, started.body.tool.callId, 'tool-runner');
    if (!lease) throw new Error('tool job not claimed');
    await s.queue.complete(lease, { status: 'succeeded', output: { deliverable: 'yes' } });
    const polled = await s.app.request('/v1/routines/runtime/effects/1', { key: token });
    expect(polled.body.error.code).toBe('invalid_output');
    // The failure is recorded, so a retry gets it without reading the job again.
    const [result] = await db.owner<{ state: string; code: string }[]>`
      select state,code from routine_run_results where tool_job_id=${started.body.tool.callId}`;
    expect(result).toEqual({ state: 'failed', code: 'invalid_output' });
  });

  it("a tool called near the end of an attempt ends by the attempt's deadline", async () => {
    const s = await setup();
    const { runId, token } = await s.press();
    // Five seconds of this attempt are left (the lease runs 15 s past its deadline,
    // and the runner stops 2 s before it).
    await db.owner`update routine_runs set lease_until=clock_timestamp()+interval '20 seconds' where id=${runId}`;
    const started = await s.app.request('/v1/routines/runtime/effects', {
      key: token,
      body: {
        position: 1,
        operation: 'tool',
        args: { name: 'check_address', input: { address: 'x@y.z' } },
      },
    });
    const [bounds] = await db.owner<{ expires_at: Date; deadline: Date; run_expires_at: Date }[]>`
      select j.expires_at,r.lease_until-interval '17 seconds' as deadline,r.expires_at as run_expires_at
      from extension_jobs j join routine_runs r on r.id=j.caller_run_id where j.id=${started.body.tool.callId}`;
    // Not the run's 24-hour expiry: this attempt's deadline.
    expect(bounds?.expires_at.getTime()).toBe(bounds?.deadline.getTime());
    expect(bounds?.expires_at.getTime()).toBeLessThan(bounds?.run_expires_at.getTime() ?? 0);
    // Claimed now, the handler gets the time left, not its full timeout.
    const lease = await s.queue.claim(s.workspace, started.body.tool.callId, 'tool-runner');
    if (!lease) throw new Error('tool job not claimed');
    expect(lease.deadline.getTime()).toBeLessThanOrEqual(bounds?.expires_at.getTime() ?? 0);
    expect(lease.deadline.getTime() - Date.now()).toBeLessThan(6000);
  });

  it('a tool changed after the run started is refused, and the routine pauses', async () => {
    const s = await setup();
    const { runId, token } = await s.press();
    // The extension was upgraded mid-run: the installed tool no longer matches the pin.
    await db.owner`update routine_versions v set tool_contracts=jsonb_set(v.tool_contracts,'{check_address,effect}','"send"')
      from routine_runs r where r.id=${runId} and v.id=r.version_id`;
    const refused = await s.app.request('/v1/routines/runtime/effects', {
      key: token,
      body: {
        position: 1,
        operation: 'tool',
        args: { name: 'check_address', input: { address: 'x@y.z' } },
      },
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('tool_changed');
    const jobs = await db.owner`select 1 from extension_jobs where caller_run_id=${runId}`;
    expect(jobs).toHaveLength(0);
    const routine = await s.app.request(`/v1/routines/${s.routineId}`, { key: s.keys.admin });
    expect(routine.body).toMatchObject({ status: 'needs_attention', pausedReason: 'tool_changed' });
  });

  it('an approver who stops being an admin leaves the run going: its next effect and tool job run (#229)', async () => {
    const s = await setup();
    const { token } = await s.press();
    const effect = (position: number) =>
      s.app.request('/v1/routines/runtime/effects', {
        key: token,
        body: {
          position,
          operation: 'tool',
          args: { name: 'check_address', input: { address: `p${position}@x.y` } },
        },
      });
    const started = await effect(1);
    expect(started.body.state).toBe('pending');
    // The approver (the admin key's person) loses admin while the run is going.
    await db.owner`update api_keys set revoked_at=now() where workspace_id=${s.workspace} and 'admin'=any(scopes)`;
    const next = await effect(2);
    expect(next.status).toBe(200);
    expect(next.body.state).toBe('pending');
    expect(await s.queue.claim(s.workspace, started.body.tool.callId, 'tool-runner')).not.toBe(
      null,
    );
    const routine =
      await db.owner`select status,paused_reason from routines where id=${s.routineId}`;
    expect(routine).toEqual([{ status: 'active', paused_reason: null }]);
  });

  it("a tool job does not start once its caller's routine is paused", async () => {
    const s = await setup();
    const { token } = await s.press();
    const started = await s.app.request('/v1/routines/runtime/effects', {
      key: token,
      body: {
        position: 1,
        operation: 'tool',
        args: { name: 'check_address', input: { address: 'x@y.z' } },
      },
    });
    await s.app.request(`/v1/routines/${s.routineId}/pause`, { key: s.keys.admin, body: {} });
    expect(await s.queue.claim(s.workspace, started.body.tool.callId, 'tool-runner')).toBe(null);
    const [job] = await db.owner<{ status: string; code: string }[]>`
      select status,code from extension_jobs where id=${started.body.tool.callId}`;
    expect(job).toEqual({ status: 'cancelled', code: 'caller_stopped' });
  });

  it('closes the attempt of a tool job whose caller stopped after its lease expired', async () => {
    // Found by the TLA+ model in docs/tla/extension-jobs: the caller_stopped
    // cancel left the dead attempt open, so the run page showed it running.
    const s = await setup();
    const { token } = await s.press();
    const started = await s.app.request('/v1/routines/runtime/effects', {
      key: token,
      body: {
        position: 1,
        operation: 'tool',
        args: { name: 'check_address', input: { address: 'x@y.z' } },
      },
    });
    const callId = started.body.tool.callId as string;
    expect(await s.queue.claim(s.workspace, callId, 'tool-runner')).not.toBe(null);
    await db.owner`update extension_jobs set lease_until=clock_timestamp()-interval '1 second' where id=${callId}`;
    await s.app.request(`/v1/routines/${s.routineId}/pause`, { key: s.keys.admin, body: {} });
    expect(await s.queue.claim(s.workspace, callId, 'tool-runner-2')).toBe(null);
    const open = await db.owner`
      select 1 from extension_attempts where job_id=${callId} and finished_at is null`;
    expect(open).toHaveLength(0);
  });

  it("retention clears a routine's tool jobs after 7 days", async () => {
    const s = await setup();
    const second = await s.press(await s.another());
    const kept = await s.app.request('/v1/routines/runtime/effects', {
      key: second.token,
      body: {
        position: 1,
        operation: 'tool',
        args: { name: 'check_address', input: { address: 'k@x.y' } },
      },
    });
    const keptLease = await s.queue.claim(s.workspace, kept.body.tool.callId, 'tool-runner');
    if (!keptLease) throw new Error('tool job not claimed');
    await s.queue.complete(keptLease, { status: 'succeeded', output: { deliverable: false } });
    // A third run timed out with its tool job never run (no extension executor).
    const third = await s.press(await s.another());
    const stranded = await s.app.request('/v1/routines/runtime/effects', {
      key: third.token,
      body: {
        position: 1,
        operation: 'tool',
        args: { name: 'check_address', input: { address: 's@x.y' } },
      },
    });
    await db.owner`update routine_runs set status='succeeded',lease_owner=null,lease_until=null,
      finished_at=now()-interval '8 days' where id=${second.runId}`;
    await db.owner`update routine_runs set status='failed',code='run_timeout',lease_owner=null,lease_until=null,
      finished_at=now()-interval '8 days' where id=${third.runId}`;
    await new RoutineMaintenance(
      s.app.sql,
      db.connect({ role: 'retainer_executor', max: 1 }),
    ).maintain();
    const [cleared] = await db.owner<{ input: unknown; output: unknown }[]>`
      select input,output from extension_jobs where id=${kept.body.tool.callId}`;
    expect(cleared).toEqual({ input: {}, output: null });
    const [cancelled] = await db.owner<{ status: string; input: unknown }[]>`
      select status,input from extension_jobs where id=${stranded.body.tool.callId}`;
    expect(cancelled).toEqual({ status: 'cancelled', input: {} });
  });

  it('drains a routine waiting on a tool and preserves the single durable effect', async () => {
    const oldBuild = 'a'.repeat(40);
    const candidate = 'b'.repeat(40);
    const s = await setup('workspace', oldBuild);
    const config = loadConfig({ DATABASE_URL: db.url, LOG_LEVEL: 'error' });
    const nextOps = createOpsHandler(config, candidate);
    const state = await createOpsHandler(
      config,
      oldBuild,
    )({
      command: 'writer-admission-open',
      protocol: 1,
      candidate: oldBuild,
    });
    if (!('generation' in state) || !state.generation) throw new Error('missing generation');
    const deployment = randomUUID();
    const close = () =>
      nextOps({
        command: 'writer-admission-close',
        protocol: 1,
        timed: false,
        expectedBuilds: [oldBuild],
        ownership: { generation: state.generation, deployment, candidate },
      });
    try {
      const { runId, token, claimed } = await s.press();
      const call = () =>
        s.app.request('/v1/routines/runtime/effects', {
          key: token,
          body: {
            position: 1,
            operation: 'tool',
            args: { name: 'check_address', input: { address: 'ada@example.com' } },
          },
        });
      const first = await call();
      expect(first.body).toMatchObject({ state: 'pending' });
      expect((await call()).body.tool.callId).toBe(first.body.tool.callId);
      await expect(close()).resolves.toMatchObject({ phase: 'busy' });
      await expect(
        nextOps({ command: 'writer-admission-status', protocol: 1, probe: true }),
      ).resolves.toMatchObject({ phase: 'open', quiescent: false });

      const job = await s.queue.claim(s.workspace, first.body.tool.callId, 'tool-runner');
      if (!job) throw new Error('expected a claimed tool job');
      await expect(close()).resolves.toMatchObject({ phase: 'busy' });
      await s.queue.complete(job, { status: 'succeeded', output: { deliverable: true } });
      const poll = await s.app.request('/v1/routines/runtime/effects/1', { key: token });
      expect(poll.body).toMatchObject({ state: 'done', result: { deliverable: true } });
      await s.executor.complete(claimed, {
        status: 'succeeded',
        output: { outcome: 'succeeded', result: { deliverable: true } },
      });

      await expect(
        nextOps({ command: 'writer-admission-status', protocol: 1, probe: true }),
      ).resolves.toMatchObject({ phase: 'open', quiescent: true });
      await expect(close()).resolves.toMatchObject({ phase: 'closed' });
      expect(await db.owner`select id from extension_jobs where caller_run_id = ${runId}`).toEqual([
        { id: job.jobId },
      ]);
      expect(
        await db.owner`select state from routine_run_results where run_id = ${runId} and position = 1`,
      ).toEqual([{ state: 'done' }]);
    } finally {
      // Restore unmanaged state for this file's workspace cleanup.
      await db.owner`update retainer_deploy.admission set generation = null, deployment = null,
        candidate = null, closed_at = null, builds = '{}' where singleton`;
    }
  });
});
