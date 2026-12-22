import { createHash, randomUUID } from 'node:crypto';
import { checkJobPlan, executeJobPlan } from '@retainer/runner/job';
import {
  JOB_SDK_VERSION,
  type JobInvocation,
  jobGrantCeiling,
  jobReportSchema,
} from '@retainer/shared';
import { generateKeyPair } from 'jose';
import { expect, it } from 'vitest';
import { createJobsApi } from '../../src/api/routes/jobs-service.js';
import type { Caller } from '../../src/caller.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { inWorkspace } from '../../src/db/tx.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { JobEngine } from '../../src/job-runtime/engine.js';
import type { ClaimedJobRun, JobVersion } from '../../src/job-runtime/types.js';
import { JobActionBroker } from '../../src/jobs/action-broker.js';
import { enqueueJobAgent, jobAgentTool, jobAgentWorker } from '../../src/jobs/agent-bridge.js';
import { jobCapabilities } from '../../src/jobs/capabilities.js';
import { jobSdkDescription } from '../../src/jobs/check.js';
import { jobRecordActions } from '../../src/jobs/record-actions.js';
import { Jobs } from '../../src/jobs/service.js';
import { authorityFor } from '../../src/jobs/sources.js';
import { createRecord } from '../../src/records/service.js';
import { getSchema } from '../../src/schema/compiled.js';
import { applyTemplate, seedWorkspace } from '../../src/templates/apply.js';
import { findCustomerTimes } from '../../src/voice-agents/slots.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();
const origin = 'https://retainer.invalid';
const inputSchema = { type: 'object', additionalProperties: false, properties: {} } as const;
const day = { from: '2031-03-03T00:00:00Z', to: '2031-03-04T00:00:00Z' };

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('fixture row missing');
  return value;
}

async function person(workspaceId: string, organizationId: string, role: 'admin' | 'editor') {
  const userId = randomUUID();
  const sessionToken = randomUUID();
  await db.owner`insert into users(id,name,email) values(${userId},${role},${`${userId}@example.test`})`;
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
    person: { id: userId, name: role, check: { kind: 'session', token: sessionToken } },
  } satisfies Caller;
}

/** A workspace with a calendar installation, its starter types, an admin and an editor. */
async function workspace() {
  const workspaceId = randomUUID();
  const organizationId = randomUUID();
  await db.owner`insert into organizations(id,name) values(${organizationId},'Job calendars')`;
  await db.owner`insert into workspaces(id,organization_id,slug,name)
    values(${workspaceId},${organizationId},${workspaceId},'Job calendars')`;
  const owner = await person(workspaceId, organizationId, 'admin');
  const teammate = await person(workspaceId, organizationId, 'editor');
  const sql = db.connect({ role: RUNTIME_ROLE });
  await inWorkspace(sql, workspaceId, async (tx) => {
    await seedWorkspace(tx, workspaceId);
    await applyTemplate(tx, {
      workspaceId,
      actor: owner.actor,
      scopes: ['admin', 'schema:write'],
      name: 'starter',
      trusted: true,
    });
  });
  const installationId = randomUUID();
  await db.owner`insert into extension_installations(id,workspace_id,registration_id,version,
    release_digest,state,connection_health,granted_actor,granted_scopes,granted_uses,created_by)
    values(${installationId},${workspaceId},${randomUUID()},'1.0.0',${'c'.repeat(64)},'active','ok',
      'integration','["read","write"]','[]',${db.owner.json(owner.actor)})`;
  return { workspaceId, owner, teammate, installationId, sql };
}
type World = Awaited<ReturnType<typeof workspace>>;

/** A member's synced calendar covering the first days of March 2031. */
async function memberCalendar(
  world: Pick<World, 'workspaceId' | 'installationId'>,
  userId: string,
  options: { stale?: boolean } = {},
) {
  const { workspaceId, installationId } = world;
  const calendarId = randomUUID();
  const accountId = randomUUID();
  const connectionId = randomUUID();
  const email = `${userId}@example.test`;
  await db.owner`insert into source_accounts(id,workspace_id,registration_id,provider,namespace,identity)
    values(${accountId},${workspaceId},${randomUUID()},'fixture',${accountId},${email})`;
  await db.owner`insert into extension_connections(id,workspace_id,installation_id,owner,owner_id,state,health,source_account_id)
    values(${connectionId},${workspaceId},${installationId},${db.owner.json({ type: 'user', id: userId })},${userId},'active','ok',${accountId})`;
  await db.owner`insert into calendars(id,workspace_id,kind,owner_id,owner_email,name,installation_id,
    connection_id,source_account_id,sync_interval,state,synced_at,covered_from,covered_to)
    values(${calendarId},${workspaceId},'member',${userId},${email},${email},${installationId},${connectionId},
      ${accountId},300,'active',${options.stale ? db.owner`now()-interval '2 days'` : db.owner`now()`},
      '2031-03-01T00:00:00Z','2031-03-10T00:00:00Z')`;
  return calendarId;
}

const busy = (workspaceId: string, calendarId: string, item: string, start: string, end: string) =>
  db.owner`insert into calendar_busy(workspace_id,calendar_id,source_item_id,starts_at,ends_at)
    values(${workspaceId},${calendarId},${item},${start},${end})`;

/** One plan, one started job and its claimed run, with or without the calendar grant. */
async function calendarJob(
  options: {
    calendar?: boolean;
    agent?: boolean;
    source?: string;
    world?: World;
    focus?: string;
  } = {},
) {
  const world = options.world ?? (await workspace());
  const { workspaceId, owner, sql } = world;
  const agent = options.agent ?? false;
  const jobs = new Jobs(sql, { approvalSecret: 'job-calendar-test-approval-secret' });
  const api = createJobsApi(sql, jobs, {
    catalog: new ExtensionCatalog().runtime,
    agent,
    model: false,
  });
  const engine = new JobEngine(sql, 'job-calendar-test-ending-secret');
  const broker = new JobActionBroker({
    sql,
    engine,
    tool: {
      async enqueue() {
        throw new Error('this job has no tools');
      },
      async retry() {
        throw new Error('this job has no tools');
      },
    },
    agent: { enqueue: enqueueJobAgent },
    recordWrite: jobRecordActions(sql),
  });
  const source =
    options.source ??
    "export async function main() { return { ending: { kind: 'finish', outcome: 'Done' }, notes: {}, log: '', changed: false }; }";
  const plan = await jobs.createPlan(owner, 'one_off');
  const version = await jobs.createVersion(owner, plan.id, {
    name: 'Find a free hour',
    goal: 'Find a free hour',
    completionCriteria: 'A time is found',
    source,
    inputSchema,
    grantCeiling: {
      records: [],
      ...(options.focus ? { fence: { family: [] } } : {}),
      model: agent,
      ...(options.calendar ? { calendar: true as const } : {}),
      tools: [],
    },
    limits: { maxRuns: 2, maxDays: 1, maxSends: 0, runSeconds: 60 },
    intentSteps: agent ? { visit: { scope: 'batch', operation: 'agent.turn' } } : {},
  });
  const description = await jobSdkDescription(
    sql,
    workspaceId,
    version,
    new ExtensionCatalog().runtime,
    { agent, model: false },
  );
  const checked = await checkJobPlan(source, description, AbortSignal.timeout(20_000));
  const artifact = checked.artifact ?? {
    sdkVersion: JOB_SDK_VERSION,
    sourceDigest: version.source_digest,
    sdkDigest: 'a'.repeat(64),
    compiledDigest: createHash('sha256').update(source).digest('hex'),
    javascript: source,
  };
  await jobs.recordValidation(workspaceId, plan.id, version.id, {
    status: 'valid',
    sourceDigest: version.source_digest,
    sdkVersion: version.sdk_version,
    artifact,
  });
  const input = {
    expectedVersionId: version.id,
    input: {},
    ...(options.focus ? { focusRecordId: options.focus } : {}),
  };
  const approval = await api.prepare(owner, plan.id, input);
  const jobId = required(
    (await jobs.start(owner, plan.id, { ...input, approvalProof: approval.approvalProof }, 'start'))
      .jobId,
  );
  const run = required(await engine.claim(workspaceId, jobId));
  return {
    ...world,
    jobs,
    broker,
    engine,
    jobId,
    run,
    lease: run.lease,
    approval,
    artifact,
    checked,
    version,
    plan,
  };
}

const read = (job: Awaited<ReturnType<typeof calendarJob>>, args: Record<string, unknown>) =>
  job.broker.read(job.lease, { operation: 'calendar.get', args: { ...day, ...args } });

type Result = {
  availability: { kind: string; id: string; coverage: string; reason?: string }[];
  calendars: {
    id: string;
    owner?: string;
    busy: { start: string; end: string }[];
    busyBlocks?: { start: string; end: string }[];
    entries?: { title: string }[];
  }[];
};

/** A shared meeting with its title, and a private block with only its time, on the owner's calendar. */
async function meetings(world: World, ownerCalendar: string) {
  const entry = await createRecord(world.sql, world.owner, 'calendarEntry', {
    title: 'Planning with Dana',
    startsAt: '2031-03-03T09:00:00Z',
    endsAt: '2031-03-03T09:30:00Z',
  });
  await db.owner`insert into calendar_entry_calendars(workspace_id,calendar_id,record_id)
    values(${world.workspaceId},${ownerCalendar},${entry.id})`;
  await busy(
    world.workspaceId,
    ownerCalendar,
    'private-1',
    '2031-03-03T10:00:00Z',
    '2031-03-03T11:00:00Z',
  );
}

it('reads the acting member’s calendar by default, and a teammate’s when named, with private meetings as busy time only', async () => {
  const world = await workspace();
  const own = await memberCalendar(world, world.owner.userId);
  const theirs = await memberCalendar(world, world.teammate.userId);
  await meetings(world, own);
  await busy(
    world.workspaceId,
    theirs,
    'private-2',
    '2031-03-03T14:00:00Z',
    '2031-03-03T15:00:00Z',
  );
  const job = await calendarJob({ world, calendar: true });

  expect(job.approval.permissions).toContain('Read calendar availability and meetings');
  await expect(read(job, { objectTimeZone: 'UTC' })).rejects.toThrow();
  const mine = (await read(job, {})) as Result;
  expect(mine).not.toHaveProperty('objectItems');
  expect(mine.availability).toEqual([
    { kind: 'member', id: world.owner.userId, coverage: 'complete' },
  ]);
  expect(mine.calendars.map(({ id }) => id)).toEqual([own]);
  expect(mine.calendars[0]?.busy).toEqual([
    { start: '2031-03-03T09:00:00.000Z', end: '2031-03-03T09:30:00.000Z' },
    { start: '2031-03-03T10:00:00.000Z', end: '2031-03-03T11:00:00.000Z' },
  ]);
  expect(mine.calendars[0]?.entries?.map(({ title }) => title)).toEqual(['Planning with Dana']);
  // The private block has no title or other detail anywhere in the answer.
  expect(mine.calendars[0]?.busyBlocks).toEqual([
    { start: '2031-03-03T10:00:00.000Z', end: '2031-03-03T11:00:00.000Z' },
  ]);

  const both = (await read(job, {
    members: [world.owner.userId, world.teammate.userId],
  })) as Result;
  expect(both.availability.map(({ coverage }) => coverage)).toEqual(['complete', 'complete']);
  expect(both.calendars.find(({ id }) => id === theirs)?.busy).toEqual([
    { start: '2031-03-03T14:00:00.000Z', end: '2031-03-03T15:00:00.000Z' },
  ]);
  expect(both.calendars.find(({ id }) => id === theirs)?.entries).toEqual([]);

  // busyOnly leaves meetings out, as it does for the tool.
  const plain = (await read(job, { busyOnly: true })) as Result;
  expect(plain.calendars[0]?.entries).toBeUndefined();
  expect(plain.calendars[0]?.busy).toHaveLength(2);
});

it('reads the default calendar of the member the job acts for, not the member who approved it', async () => {
  const world = await workspace();
  await memberCalendar(world, world.owner.userId);
  const theirs = await memberCalendar(world, world.teammate.userId);
  const job = await calendarJob({ world, calendar: true });
  await db.owner`update jobs set authority=jsonb_set(authority,'{principalUserId}',to_jsonb(${world.teammate.userId}::text))
    where id=${job.jobId}`;
  const result = (await read(job, {})) as Result;
  expect(result.availability).toEqual([
    { kind: 'member', id: world.teammate.userId, coverage: 'complete' },
  ]);
  expect(result.calendars.map(({ id }) => id)).toEqual([theirs]);
});

it('carries the calendar grant into the authority of every job a version starts', () => {
  const version = (grant: object) =>
    ({
      grant_ceiling: { records: [], model: false, tools: [], ...grant },
    }) as unknown as JobVersion;
  const member = randomUUID();
  expect(authorityFor(version({ calendar: true }), member, true, []).calendar).toBe(true);
  expect(authorityFor(version({}), member, true, [])).not.toHaveProperty('calendar');
});

it('reports unknown coverage for a stale, missing or out-of-window calendar, so no time counts as free', async () => {
  const world = await workspace();
  await memberCalendar(world, world.owner.userId);
  await memberCalendar(world, world.teammate.userId, { stale: true });
  const absent = randomUUID();
  const job = await calendarJob({ world, calendar: true });
  const result = (await read(job, {
    members: [world.owner.userId, world.teammate.userId, absent],
  })) as Result;
  expect(result.availability).toEqual([
    { kind: 'member', id: world.owner.userId, coverage: 'complete' },
    { kind: 'member', id: world.teammate.userId, coverage: 'unknown', reason: 'stale' },
    { kind: 'member', id: absent, coverage: 'unknown', reason: 'missing' },
  ]);
  const late = (await read(job, {
    from: '2031-03-09T00:00:00Z',
    to: '2031-03-12T00:00:00Z',
  })) as Result;
  expect(late.availability).toEqual([
    { kind: 'member', id: world.owner.userId, coverage: 'unknown', reason: 'outside_window' },
  ]);
});

it('never reads another workspace’s calendars', async () => {
  const world = await workspace();
  await memberCalendar(world, world.owner.userId);
  const other = await workspace();
  const foreign = await memberCalendar(other, other.owner.userId);
  await busy(other.workspaceId, foreign, 'foreign', '2031-03-03T12:00:00Z', '2031-03-03T13:00:00Z');
  const job = await calendarJob({ world, calendar: true });
  const result = (await read(job, {
    members: [other.owner.userId],
    calendars: [foreign],
  })) as Result;
  expect(result.calendars).toEqual([]);
  expect(result.availability.map(({ coverage }) => coverage)).toEqual(['unknown', 'unknown']);
});

it('refuses the read to a plan that did not ask for it, and to a job started before the grant existed', async () => {
  const world = await workspace();
  await memberCalendar(world, world.owner.userId);
  const job = await calendarJob({ world, calendar: false });
  await expect(read(job, {})).rejects.toMatchObject({ code: 'job_operation_forbidden' });
  // The same job, with its saved grant exactly as an older version stored it, still runs.
  const [saved] = await db.owner<{ grant_ceiling: unknown; authority: Record<string, unknown> }[]>`
    select v.grant_ceiling,j.authority from jobs j join job_plan_versions v on v.id=j.version_id
    where j.id=${job.jobId}`;
  expect(saved?.grant_ceiling).toEqual({ records: [], model: false, tools: [] });
  expect(saved?.authority).not.toHaveProperty('calendar');
  expect(jobGrantCeiling.parse(saved?.grant_ceiling)).toEqual({
    records: [],
    model: false,
    tools: [],
  });
  await expect(
    job.engine.settle(job.lease, {
      ending: { kind: 'finish', outcome: 'Done' },
      notes: {},
      log: '',
      changed: false,
    }),
  ).resolves.toMatchObject({ state: 'done' });
});

it('stops reading when the member the job acts for loses access', async () => {
  const world = await workspace();
  await memberCalendar(world, world.owner.userId);
  const job = await calendarJob({ world, calendar: true });
  expect(((await read(job, {})) as Result).calendars).toHaveLength(1);
  await db.owner`delete from workspace_members where workspace_id=${world.workspaceId}
    and user_id=${world.owner.userId}`;
  await expect(read(job, {})).rejects.toMatchObject({ code: 'job_authority_lost' });
  const [row] = await db.owner`select state from jobs where id=${job.jobId}`;
  expect(row).toEqual({ state: 'stuck' });
});

it('refuses a malformed or oversized query without reading', async () => {
  const world = await workspace();
  const job = await calendarJob({ world, calendar: true });
  await expect(read(job, { details: true })).rejects.toMatchObject({ code: 'invalid_job_request' });
  await expect(
    read(job, { from: '2031-01-01T00:00:00Z', to: '2031-06-01T00:00:00Z' }),
  ).rejects.toMatchObject({ code: 'invalid_range' });
});

it('gives fixed code a typed retainer.calendar.get only when the plan has the grant', async () => {
  const source = `
    export async function main({ retainer }: JobContext): Promise<JobReport> {
      const answer = await retainer.calendar.get({ from: '${day.from}', to: '${day.to}' });
      const free = answer.availability.every((entry) => entry.coverage === 'complete') && answer.calendars.every((calendar) => calendar.busy.length === 0);
      return { ending: { kind: 'finish', outcome: 'Free: ' + free }, notes: { busy: answer.calendars.map((calendar) => calendar.busy.length) }, log: '', changed: false };
    }
  `;
  const world = await workspace();
  const own = await memberCalendar(world, world.owner.userId);
  await busy(world.workspaceId, own, 'b-1', '2031-03-03T10:00:00Z', '2031-03-03T11:00:00Z');
  const without = await calendarJob({ world, source });
  expect(without.checked.artifact).toBeUndefined();
  expect(JSON.stringify(without.checked)).toContain('calendar');

  const job = await calendarJob({ world, source, calendar: true });
  expect(job.checked.artifact).toBeDefined();
  const { privateKey, publicKey } = await generateKeyPair('EdDSA');
  const tokens = new RunTokens({
    issuer: origin,
    keyId: 'test',
    signingKey: privateKey,
    verificationKey: publicKey,
  });
  const app = startTestApp(db, { runTokens: tokens, jobRuntime: job.broker });
  const effectsUntil = required(job.run.run.effects_until);
  const invocation: JobInvocation = {
    kind: 'job_plan',
    protocolVersion: 1,
    releaseDigest: 'a'.repeat(64),
    jobId: job.jobId,
    runId: job.lease.runId,
    attempt: job.run.run.attempt,
    apiOrigin: origin,
    deadline: effectsUntil.toISOString(),
    artifact: required(job.checked.artifact),
    runToken: await tokens.issueJob(job.lease, effectsUntil),
  };
  const result = await executeJobPlan(invocation, AbortSignal.timeout(15_000), app.inProcessFetch);
  expect(result).toMatchObject({ status: 'succeeded' });
  const report = jobReportSchema.parse((result.output as { report: unknown }).report);
  expect(report.ending).toEqual({ kind: 'finish', outcome: 'Free: false' });
  expect(report.notes).toEqual({ busy: [1] });
});

it('lists the grant in what a job plan can ask for', async () => {
  const world = await workspace();
  const caps = await jobCapabilities(world.sql, world.owner, {
    catalog: new ExtensionCatalog().runtime,
    model: false,
    agent: false,
  });
  expect(caps.calendar).toBe(true);
});

async function agentTools(calendar: boolean) {
  const world = await workspace();
  const own = await memberCalendar(world, world.owner.userId);
  await busy(world.workspaceId, own, 'b-1', '2031-03-03T10:00:00Z', '2031-03-03T11:00:00Z');
  const job = await calendarJob({ world, calendar, agent: true });
  const runtimeSecret = 'job-calendar-agent-runtime-secret';
  const app = startTestApp(db, {
    jobRuntime: Object.assign(job.broker, { agentTool: jobAgentTool(world.sql, job.broker) }),
    agent: { runtimeSecret },
  });
  await job.broker.invoke(job.lease, {
    kind: 'agent_call',
    operation: 'agent.turn',
    intent: { scope: 'batch', step: 'visit', item: 'one' },
    input: { instructions: 'Find a free hour on March 3.' },
  });
  type Delivery = { sessionId: string; jobToken: string };
  let deliver!: (task: Delivery) => void;
  const delivery = new Promise<Delivery>((resolve) => {
    deliver = resolve;
  });
  const stop = new AbortController();
  const run = (claim: ClaimedJobRun) => ({
    lease: claim.lease,
    attempt: claim.run.attempt,
    effectsUntil: required(claim.run.effects_until),
  });
  const drive = jobAgentWorker({
    sql: world.sql,
    catalog: new ExtensionCatalog().runtime,
    context: (lease) => job.broker.context(lease),
    driver: {
      async deliver(task) {
        deliver(task);
      },
      async deliverCustomer() {
        throw new Error('unexpected voice agent');
      },
    },
  })(run(job.run), stop.signal);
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
    expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
    const key = claimed.body.turnToken;
    const call = (input: unknown) =>
      app.request(`${url}/tools/get_calendar`, { key, body: { toolCallId: 'calendar', input } });
    return {
      tools: claimed.body.session.tools as { name: string; inputSchema: unknown }[],
      call,
    };
  } finally {
    stop.abort();
    await drive;
  }
}

it('offers the job’s agent get_calendar with the same inputs as the tool, when the plan has the grant', async () => {
  const { tools, call } = await agentTools(true);
  expect(tools.map(({ name }) => name)).toEqual(['job_history', 'get_calendar']);
  const calendarTool = required(tools.find(({ name }) => name === 'get_calendar'));
  expect(calendarTool.inputSchema).toMatchObject({
    type: 'object',
    required: ['from', 'to'],
    properties: {
      from: { type: 'string' },
      to: { type: 'string' },
      members: { type: 'array' },
      calendars: { type: 'array' },
      busyOnly: { type: 'boolean' },
    },
  });
  const answer = await call(day);
  expect(answer.body).toMatchObject({
    ok: true,
    output: {
      availability: [{ kind: 'member', coverage: 'complete' }],
      calendars: [
        { busy: [{ start: '2031-03-03T10:00:00.000Z', end: '2031-03-03T11:00:00.000Z' }] },
      ],
    },
  });
});

it('does not offer the job’s agent get_calendar when the plan lacks the grant', async () => {
  const { tools, call } = await agentTools(false);
  expect(tools.map(({ name }) => name)).toEqual(['job_history']);
  expect((await call(day)).body).toMatchObject({
    ok: false,
    error: { code: 'tool_not_available' },
  });
});

it('forces calendar availability to busy-only when a focused job has a family fence', async () => {
  const world = await workspace();
  const own = await memberCalendar(world, world.owner.userId);
  await meetings(world, own);
  const focus = await createRecord(world.sql, world.owner, 'person', { name: 'Fictional patient' });
  const job = await calendarJob({ world, calendar: true, focus: focus.id });
  const result = (await read(job, { busyOnly: false })) as Result;
  expect(result.calendars[0]?.entries).toBeUndefined();
  expect(result.calendars[0]?.busy).toHaveLength(2);
  expect(result.availability[0]?.coverage).toBe('complete');
  expect(JSON.stringify(result)).not.toContain('Planning with Dana');
});

it('searches real calendar coverage for preferred customer times', async () => {
  const world = await workspace();
  const calendar = await memberCalendar(world, world.owner.userId);
  await db.owner`update calendars set covered_from=now()-interval '1 day',
    covered_to=now()+interval '8 days' where id=${calendar}`;
  const date = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
  await busy(world.workspaceId, calendar, 'busy', `${date}T12:00:00Z`, `${date}T13:00:00Z`);
  const settings = {
    kind: 'find_times' as const,
    name: 'times',
    description: 'Available times',
    channels: ['voice' as const],
    accountOwner: world.owner.userId,
    timeZone: 'UTC',
    hours: [{ days: [0, 1, 2, 3, 4, 5, 6], start: 540, end: 1020 }],
    durationMinutes: 30,
    stepMinutes: 30,
    noticeMinutes: 0,
    daysAhead: 7,
  };
  const search = () =>
    inWorkspace(world.sql, world.workspaceId, async (tx) =>
      findCustomerTimes(
        tx,
        await getSchema(tx, world.workspaceId),
        world.owner,
        settings,
        { fromDate: date, toDate: date, timeOfDay: 'afternoon' },
        'UTC',
      ),
    );
  const result = required(await search());
  expect(result.status).toBe('available');
  expect(Object.values(result.slots).map(({ start }) => start)).toEqual(
    ['13:00', '13:30', '14:00', '14:30', '15:00'].map((time) => `${date}T${time}:00.000Z`),
  );
  await db.owner`update calendars set covered_to=now() where id=${calendar}`;
  expect(await search()).toBeNull();
});
