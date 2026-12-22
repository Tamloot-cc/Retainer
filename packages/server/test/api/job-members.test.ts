import { randomUUID } from 'node:crypto';
import { checkJobPlan, executeJobPlan } from '@retainer/runner/job';
import {
  type JobInvocation,
  type JobMember,
  type JobPlanVersionInput,
  jobReportSchema,
} from '@retainer/shared';
import { generateKeyPair } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { previewJobPlan } from '../../../runner/src/job-preview.js';
import { createJobsApi } from '../../src/api/routes/jobs-service.js';
import type { Caller } from '../../src/caller.js';
import { RUNTIME_ROLE, type Sql } from '../../src/db/client.js';
import { inWorkspace } from '../../src/db/tx.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { JobEngine } from '../../src/job-runtime/engine.js';
import { JobActionBroker } from '../../src/jobs/action-broker.js';
import { enqueueJobAgent, jobAgentTool, jobAgentWorker } from '../../src/jobs/agent-bridge.js';
import { jobSdkDescription } from '../../src/jobs/check.js';
import { processJobPreview } from '../../src/jobs/previews.js';
import { jobRecordActions } from '../../src/jobs/record-actions.js';
import { recordMatches } from '../../src/jobs/rules.js';
import { Jobs } from '../../src/jobs/service.js';
import { createRecord, readRecord } from '../../src/records/service.js';
import { getSchema } from '../../src/schema/compiled.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { addMember, type TestMember, workspaceWithMembers } from '../helpers/members.js';

const db = useTestDatabase();
const origin = 'https://retainer.invalid';
const catalog = new ExtensionCatalog().runtime;
let sql: Sql;
let ws: string;
let owner: Caller & { userId: string };
let dana: TestMember;
let omer: TestMember;
let taskType: string;
let jobs: Jobs;

const required = <T>(value: T | null | undefined): T => {
  if (value == null) throw new Error('fixture row missing');
  return value;
};

beforeAll(async () => {
  sql = db.connect({ role: RUNTIME_ROLE });
  const made = await workspaceWithMembers(db.owner, { name: 'Job members' });
  ws = made.workspaceId;
  dana = await addMember(db.owner, ws, 'Dana Levi');
  omer = await addMember(db.owner, ws, 'Omer Katz');
  const token = randomUUID();
  await db.owner`insert into sessions(token,user_id,expires_at)
    values(${token},${made.boss.id},now()+interval '1 hour')`;
  // A signed-in person: nobody's me may slip into a plan through whoever saves it.
  owner = {
    workspaceId: ws,
    userId: made.boss.id,
    actor: { type: 'user', id: made.boss.id },
    scopes: ['read', 'write', 'admin'],
    person: { id: made.boss.id, name: made.boss.name, check: { kind: 'session', token } },
  };
  taskType = await inWorkspace(sql, ws, async (tx) =>
    required((await getSchema(tx, ws)).objectsByName.get('task')?.id),
  );
  jobs = new Jobs(sql, { approvalSecret: 'job-members-test-approval-secret' });
});

const plan = (
  body: string,
) => `export async function main({ job, retainer }: JobContext): Promise<JobReport> {
  ${body}
}`;
const idle = plan(
  "return { ending: { kind: 'finish', outcome: 'Done' }, notes: {}, log: '', changed: false };",
);
const version = (source = idle, agent = false): JobPlanVersionInput => ({
  name: 'Tell the assignee',
  goal: 'Tell the assignee',
  completionCriteria: 'They know',
  source,
  inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  grantCeiling: {
    records: (['records.get', 'records.query', 'records.patch'] as const).map((operation) => ({
      operation,
      objectTypeId: taskType,
    })),
    model: agent,
    tools: [],
  },
  limits: { maxRuns: 2, maxDays: 1, maxSends: 0, runSeconds: 60 },
  intentSteps: {
    assign: { scope: 'job', operation: 'records.patch' },
    ...(agent ? { visit: { scope: 'batch' as const, operation: 'agent.turn' } } : {}),
  },
});

/** A started one-off job on a record, claimed, with its compiled plan. */
async function startedJob(source: string, focusRecordId: string, agent = false) {
  const api = createJobsApi(sql, jobs, { catalog, agent, model: false });
  const engine = new JobEngine(sql, 'job-members-test-ending-secret');
  const refuse = async () => {
    throw new Error('this job has no tools');
  };
  const broker = new JobActionBroker({
    sql,
    engine,
    tool: { enqueue: refuse, retry: refuse },
    ...(agent ? { agent: { enqueue: enqueueJobAgent } } : {}),
    recordWrite: jobRecordActions(sql),
  });
  const created = await jobs.createPlan(owner, 'one_off');
  const saved = await jobs.createVersion(owner, created.id, version(source, agent));
  const description = await jobSdkDescription(sql, ws, saved, catalog, {
    agent,
    model: false,
  });
  const checked = await checkJobPlan(source, description, AbortSignal.timeout(20_000));
  expect(checked.problems).toEqual([]);
  const artifact = required(checked.artifact);
  await jobs.recordValidation(ws, created.id, saved.id, {
    status: 'valid',
    sourceDigest: saved.source_digest,
    sdkVersion: saved.sdk_version,
    artifact,
  });
  const input = { expectedVersionId: saved.id, input: {}, focusRecordId };
  const { approvalProof } = await api.prepare(owner, created.id, input);
  const started = await jobs.start(owner, created.id, { ...input, approvalProof }, 'start');
  const run = required(await engine.claim(ws, required(started.jobId)));
  return { broker, run, lease: run.lease, artifact, jobId: required(started.jobId) };
}

describe('members in jobs', () => {
  it('assigns by email over a person’s choice, then reads the assignee’s name and email', async () => {
    const task = await createRecord(sql, owner, 'task', { title: 'Call', assignee: omer.id });
    const job = await startedJob(
      plan(`
        const id = String(job.focusRecordId);
        const saved = await retainer.records.patch({ scope: 'job', step: 'assign', item: '1' }, 'task', id, { assignee: '${dana.email}' });
        const task = await retainer.records.get('task', id);
        const [person] = task?.assignee ? await retainer.members([task.assignee]) : [];
        const mine = await retainer.records.query('task', { filter: { assignee: '${dana.email}' } });
        const notes = { status: saved.status === 'done' ? saved.result.fields.assignee ?? null : null, name: person?.name ?? null, email: person?.email ?? null, count: mine.count };
        return { ending: { kind: 'finish', outcome: 'Done' }, notes, log: '', changed: true };`),
      task.id,
    );
    const { privateKey, publicKey } = await generateKeyPair('EdDSA');
    const tokens = new RunTokens({
      issuer: origin,
      keyId: 'test',
      signingKey: privateKey,
      verificationKey: publicKey,
    });
    const app = startTestApp(db, { runTokens: tokens, jobRuntime: job.broker });
    const until = required(job.run.run.effects_until);
    const invocation: JobInvocation = {
      kind: 'job_plan',
      protocolVersion: 1,
      releaseDigest: 'a'.repeat(64),
      jobId: job.jobId,
      runId: job.lease.runId,
      attempt: job.run.run.attempt,
      apiOrigin: origin,
      deadline: until.toISOString(),
      artifact: job.artifact,
      runToken: await tokens.issueJob(job.lease, until),
    };
    const result = await executeJobPlan(
      invocation,
      AbortSignal.timeout(15_000),
      app.inProcessFetch,
    );
    expect(result).toMatchObject({ status: 'succeeded' });
    const report = jobReportSchema.parse((result.output as { report: unknown }).report);
    expect(report.notes).toEqual({
      status: 'applied',
      name: 'Dana Levi',
      email: dana.email,
      count: 1,
    });
    expect((await readRecord(sql, owner, task.id)).fields.assignee).toBe(dana.id);

    // Without IDs, everyone with access; an unknown ID keeps its place.
    const members = (args: Record<string, string[]>) =>
      job.broker.read(job.lease, { operation: 'members', args }) as Promise<unknown>;
    expect(((await members({})) as JobMember[]).map(({ name }) => name)).toEqual([
      'Boss Owner',
      'Dana Levi',
      'Omer Katz',
    ]);
    const stranger = randomUUID();
    expect(await members({ ids: [stranger, omer.id] })).toEqual([
      { id: stranger, name: 'Unknown member', status: 'left', email: null },
      { id: omer.id, name: 'Omer Katz', status: 'active', email: omer.email },
    ]);

    // Built at run time, me is refused where the plan check could not see it.
    await expect(
      job.broker.read(job.lease, {
        operation: 'records.query',
        args: { object: 'task', filter: { assignee: 'me' } },
      }),
    ).rejects.toMatchObject({ status: 422, code: 'no_person' });
    await expect(
      job.broker.invoke(job.lease, {
        intent: { scope: 'job', step: 'assign', item: '2' },
        kind: 'record_write',
        operation: 'records.patch',
        input: { object: 'task', id: task.id, values: { assignee: 'me' } },
      }),
    ).rejects.toMatchObject({
      code: 'invalid_values',
      details: { errors: [{ message: expect.stringContaining('does not work for a person') }] },
    });
  });

  it('refuses me in stop rules and triggers though a person saves them, and stores IDs for emails', async () => {
    const shared = await jobs.createPlan(owner, 'shared');
    const rules = (assignee: unknown) => ({
      stopWhen: { objectTypeId: taskType, filter: { assignee } },
    });
    await expect(
      jobs.createVersion(owner, shared.id, { ...version(), rules: rules('me') }),
    ).rejects.toMatchObject({ status: 422, code: 'no_person' });
    const saved = await jobs.createVersion(owner, shared.id, {
      ...version(),
      rules: rules({ in: [omer.email] }),
    });
    expect(saved.rules).toEqual(rules({ in: [omer.id] }));

    const candidate = (filter: Record<string, unknown>) => ({
      kind: 'shared' as const,
      version: version(),
      triggers: [
        {
          mode: 'start' as const,
          keyMode: 'record' as const,
          source: {
            kind: 'record_change' as const,
            objectTypeId: taskType,
            operation: 'update' as const,
            filter,
          },
        },
      ],
    });
    const propose = (filter: Record<string, unknown>) =>
      jobs.proposeDraft(owner, 'rest', candidate(filter) as never);
    await expect(propose({ or: [{ assignee: { eq: 'me' } }] })).rejects.toMatchObject({
      status: 422,
      code: 'no_person',
    });
    await propose({ assignee: { eq: dana.email } });
    const [draft] = await db.owner<{ proposed_triggers: { source: { filter: object } }[] }[]>`
      select proposed_triggers from job_drafts where workspace_id=${ws} order by created_at desc limit 1`;
    const filter = required(draft?.proposed_triggers[0]?.source.filter);
    expect(filter).toEqual({ assignee: { eq: dana.id } });

    const [hers, his] = await Promise.all(
      [dana, omer].map(({ id }) => createRecord(sql, owner, 'task', { title: 'T', assignee: id })),
    );
    const matches = (id: string) =>
      inWorkspace(sql, ws, async (tx) =>
        recordMatches(tx, ws, await getSchema(tx, ws), taskType, filter as never, id),
      );
    expect(await matches(required(hers).id)).toBe(true);
    expect(await matches(required(his).id)).toBe(false);
  });

  it('answers members() for the sample record in a preview', async () => {
    const task = await createRecord(sql, owner, 'task', { title: 'Look', assignee: dana.id });
    const source = plan(`
      const task = await retainer.records.get('task', String(job.focusRecordId));
      const [person] = await retainer.members(task?.assignee ? [task.assignee] : []);
      return { ending: { kind: person?.name === 'Dana Levi' ? 'finish' : 'wait', outcome: 'x' } as Ending, notes: {}, log: '', changed: false };`);
    const { artifact } = await startedJob(source, task.id);
    const [row] = await db.owner<{ id: string }[]>`
      select id from job_plan_versions where source=${source}`;
    await db.owner`insert into job_previews(workspace_id,plan_id,version_id,requester_id,focus_record_id,input,permissions)
      select workspace_id,plan_id,id,${owner.userId},${task.id},'{}','[]' from job_plan_versions where id=${required(row).id}`;
    let seen: unknown;
    await processJobPreview(sql, ws, async (claim) => {
      seen = await previewJobPlan(artifact, claim.preview, AbortSignal.timeout(10_000));
      return { evidence: seen } as never;
    }).catch(() => undefined);
    expect(seen).toMatchObject({ status: 'complete', ending: 'finish' });
  });

  it('offers the job’s agent list_members, which names the people its records hold', async () => {
    const task = await createRecord(sql, owner, 'task', { title: 'Visit', assignee: omer.id });
    const job = await startedJob(idle, task.id, true);
    const runtimeSecret = 'job-members-agent-runtime-secret';
    const app = startTestApp(db, {
      jobRuntime: Object.assign(job.broker, { agentTool: jobAgentTool(sql, job.broker) }),
      agent: { runtimeSecret },
    });
    await job.broker.invoke(job.lease, {
      kind: 'agent_call',
      operation: 'agent.turn',
      intent: { scope: 'batch', step: 'visit', item: 'one' },
      input: { instructions: 'Who has this task?' },
    });
    type Delivery = { sessionId: string; jobToken: string };
    let deliver!: (task: Delivery) => void;
    const delivery = new Promise<Delivery>((resolve) => {
      deliver = resolve;
    });
    const stop = new AbortController();
    const drive = jobAgentWorker({
      sql,
      catalog,
      context: (lease) => job.broker.context(lease),
      driver: {
        async deliver(sent) {
          deliver(sent);
        },
        async deliverCustomer() {
          throw new Error('unexpected voice agent');
        },
      },
    })(
      {
        lease: job.lease,
        attempt: job.run.run.attempt,
        effectsUntil: required(job.run.run.effects_until),
      },
      stop.signal,
    );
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
      expect(claimed.body.session.tools.map(({ name }: { name: string }) => name)).toContain(
        'list_members',
      );
      const answer = await app.request(`${url}/tools/list_members`, {
        key: claimed.body.turnToken,
        body: { toolCallId: 'who', input: { ids: [omer.id] } },
      });
      expect(answer.body).toMatchObject({
        ok: true,
        output: [{ id: omer.id, name: 'Omer Katz', email: omer.email, status: 'active' }],
      });
    } finally {
      stop.abort();
      await drive;
    }
  });
});
