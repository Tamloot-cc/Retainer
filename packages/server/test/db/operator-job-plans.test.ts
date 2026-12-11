import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Tx } from '../../src/db/tx.js';
import { lockJobConfiguration } from '../../src/job-runtime/delivery.js';
import { recordTrace } from '../../src/model/trace.js';
import { runCli } from '../../src/operator/commands.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { mastraRows, seedMastra, total } from '../helpers/agent.js';
import { holdLock, lockWaiters, useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();
const system = { type: 'system', id: 'operator-job-plans-test' } as const;
let workspace: { id: string; slug: string };
let installationId: string;

beforeAll(async () => {
  const created = await createWorkspace(db.owner, { name: 'Job Plan Purge' });
  workspace = { id: created.id, slug: created.slug };
  installationId = randomUUID();
  await db.owner`insert into extension_installations
    (id,workspace_id,registration_id,version,release_digest,state,granted_actor,granted_scopes,created_by,settings,bindings)
    values(${installationId},${workspace.id},${randomUUID()},'1.0.0',${'c'.repeat(64)},'active',
      'integration','["read","write"]',${db.owner.json(system)},'{}','{}')`;
});

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, {
    sql: db.owner,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const purge = (planId: string, confirm: string | null = workspace.id, ws = workspace.slug) =>
  cli(
    'job-plan',
    'purge',
    planId,
    '--workspace',
    ws,
    ...(confirm ? ['--confirm-workspace', confirm] : []),
    '--json',
  );

type Seed = {
  planId: string;
  versionId: string;
  jobId: string | null;
  runId: string | null;
  sessionId: string | null;
  agentRunId: string | null;
  toolCallId: string | null;
};

/** A version, never approved unless `approved`. */
async function addVersion(tx: Tx, planId: string, number: number, approved: boolean) {
  const id = randomUUID();
  await tx`insert into job_plan_versions(id,workspace_id,plan_id,number,name,goal,completion_criteria,
      source,source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,approved_by,approved_at,created_by)
    values(${id},${workspace.id},${planId},${number},${`Follow-up ${number}`},${`Follow up ${number}`},'done','source','digest','1',
      '{}','{}','{}','{}',${approved ? tx.json(system) : null},${approved ? new Date() : null},${tx.json(system)})`;
  return id;
}

/**
 * A plan with a row in every table that hangs off a plan or its jobs. With
 * `job`, it ran one job (ended unless `jobState` says otherwise) that made a
 * tool call through an extension and an agent call.
 */
async function seed(
  options: {
    status?: 'draft' | 'active' | 'paused' | 'archived';
    approved?: boolean;
    job?: boolean;
    jobState?: 'done' | 'running';
    toolCallStatus?: 'succeeded' | 'running';
    runState?: 'settled' | 'retry_due';
    previewStatus?: 'complete' | 'queued';
    taskState?: 'completed' | 'running';
    turn?: 'stopped' | 'cancelled' | 'running';
  } = {},
): Promise<Seed> {
  const { status = 'archived', approved = true, job = true } = options;
  const planId = randomUUID();
  const seeded: Seed = await db.owner.begin(async (sql) => {
    const tx = sql as unknown as Tx;
    await tx`insert into job_plans(id,workspace_id,kind,created_by)
      values(${planId},${workspace.id},'shared',${tx.json(system)})`;
    const versionId = await addVersion(tx, planId, 1, approved);
    const draftVersion = await addVersion(tx, planId, 2, false);
    await tx`update job_plans set status=${status},
      active_version_id=${status === 'active' || status === 'paused' ? versionId : null} where id=${planId}`;
    await tx`insert into job_drafts(workspace_id,plan_id,version_id,prepared_by,member_id,identity,creates_plan)
      values(${workspace.id},${planId},${draftVersion},${tx.json(system)},${randomUUID()},'member',false)`;
    const previewStatus = options.previewStatus ?? 'complete';
    await tx`insert into job_previews(workspace_id,plan_id,version_id,requester_id,permissions,status,input)
      values(${workspace.id},${planId},${draftVersion},${randomUUID()},'[]',${previewStatus},
        ${previewStatus === 'queued' ? tx.json({}) : null})`;
    await tx`insert into job_bulk_reviews(workspace_id,plan_id,version_id,requester_id,input)
      values(${workspace.id},${planId},${versionId},${randomUUID()},'{}')`;
    const triggerId = randomUUID();
    await tx`insert into job_triggers(id,workspace_id,plan_id,status,mode,source_kind,source_spec,key_mode,created_by)
      values(${triggerId},${workspace.id},${planId},'disabled','start','schedule','{}','occurrence',${tx.json(system)})`;
    await tx`insert into job_trigger_occurrences(workspace_id,plan_id,version_id,trigger_id,trigger_ids,focus_record_id,key_mode,cause,cause_depth)
      values(${workspace.id},${planId},${versionId},${triggerId},${[triggerId]}::uuid[],${randomUUID()},'occurrence','[]',0)`;
    if (!job)
      return {
        planId,
        versionId,
        jobId: null,
        runId: null,
        sessionId: null,
        agentRunId: null,
        toolCallId: null,
      };

    const jobId = randomUUID();
    const live = options.jobState === 'running';
    await tx`insert into jobs(id,workspace_id,plan_id,plan_kind,version_id,key_mode,input,state,authority,
        started_by,expires_at,limits,ended_at,outcome)
      values(${jobId},${workspace.id},${planId},'shared',${versionId},'occurrence','{}',
        ${live ? 'running' : 'done'},'{}',${tx.json(system)},now()+interval '1 day','{}',
        ${live ? null : new Date()},${live ? null : 'done'})`;
    const runId = randomUUID();
    await tx`insert into job_runs(id,workspace_id,job_id,number,state,retry_until,available_at,claimed_at,notes_at_claim)
      values(${runId},${workspace.id},${jobId},1,${options.runState ?? 'settled'},now(),now(),now(),'{}')`;
    const toolCallId = randomUUID();
    await tx`insert into extension_jobs(id,workspace_id,installation_id,generation,release_digest,function_id,
        input,input_hash,dedupe_key,trigger_kind,status)
      values(${toolCallId},${workspace.id},${installationId},0,${'c'.repeat(64)},${randomUUID()},
        '{}','h',${`tool:${toolCallId}`},'tool',${options.toolCallStatus ?? 'succeeded'})`;
    const toolAction = randomUUID();
    await tx`insert into job_actions(id,workspace_id,job_id,first_run_id,intent_key,kind,operation,request_hash,
        request,status,effect_class,extension_job_id,created_by)
      values(${toolAction},${workspace.id},${jobId},${runId},'tool','tool','gmail.send','hash','{}','done',
        'send',${toolCallId},${tx.json(system)})`;
    const agentAction = randomUUID();
    const nonce = randomUUID();
    await tx`insert into job_actions(id,workspace_id,job_id,first_run_id,intent_key,kind,operation,request_hash,
        request,status,effect_class,dispatch_state,dispatch_nonce,dispatch_run_id,dispatch_fence,created_by)
      values(${agentAction},${workspace.id},${jobId},${runId},'agent','agent_call','ai.agent','hash','{}','done',
        'read','submitted',${nonce},${runId},1,${tx.json(system)})`;
    const sessionId = randomUUID();
    await tx`insert into agent_sessions(id,workspace_id,kind,client,owner,title,tools,extension_tools,system_blocks,limits)
      values(${sessionId},${workspace.id},'task','task',${`job:${jobId}`},'Agent call','[]','{}','[]','{}')`;
    await tx`insert into agent_tasks(session_id,workspace_id,task_key,caller_kind,mode,state,tool_groups,
        output_schema,expires_at,job_action_id,job_run_id,job_fence,job_dispatch_nonce)
      values(${sessionId},${workspace.id},${`job:${agentAction}`},'job','run',${options.taskState ?? 'completed'},
        '[]','{}',now()+interval '1 day',${agentAction},${runId},1,${nonce})`;
    // A cancelled turn whose runtime has not stopped may still save (agent spec §5.4).
    const turn = options.turn ?? 'stopped';
    const agentRunId = randomUUID();
    await tx`insert into agent_turns(workspace_id,session_id,generation,status,run_id,token_hash,access,deadline,stopped_at)
      values(${workspace.id},${sessionId},1,${turn === 'stopped' ? 'completed' : turn},${agentRunId},'hash','{}',
        now()+interval '5 minutes',${turn === 'stopped' ? new Date() : null})`;
    // Traces of the run's and the tool call's model calls go; usage counts stay.
    for (const [kind, owner] of [
      ['job', runId],
      ['extension', toolCallId],
    ] as const)
      await tx`insert into model_calls(workspace_id,owner_kind,owner_id,attempt,provider,started_at,outcome)
        values(${workspace.id},${kind},${owner},1,'anthropic',now(),'started')`;
    await tx`insert into ai_usage(id,workspace_id,kind,job_id,attempt,model,input_tokens,output_tokens,
        cache_read_tokens,cache_write_tokens,usage,partial)
      values(${randomUUID()},${workspace.id},'job',${jobId},1,'claude',1,1,0,0,'{}',false)`;
    const receiptId = randomUUID();
    await tx`insert into job_delivery_receipts(id,workspace_id,plan_id,source_kind,source_scope,source_id,
        request_hash,disposition,result_job_id,result_action_id)
      values(${receiptId},${workspace.id},${planId},'record_change','record_changes',${randomUUID()},
        'hash','started',${jobId},${toolAction})`;
    await tx`insert into job_inbox(workspace_id,plan_id,job_id,receipt_id,seq,kind,payload,run_id,handled_at)
      values(${workspace.id},${planId},${jobId},${receiptId},1,'start','{}',${runId},now())`;
    await tx`insert into job_questions(workspace_id,job_id,recipient_user_id,question,closed_at)
      values(${workspace.id},${jobId},${randomUUID()},'Send it?',now())`;
    await tx`insert into job_threads(workspace_id,provider,connection_id,provider_thread_id,job_id,first_action_id)
      values(${workspace.id},'gmail',${randomUUID()},${randomUUID()},${jobId},${toolAction})`;
    return { planId, versionId, jobId, runId, sessionId, agentRunId, toolCallId };
  });
  if (seeded.sessionId && seeded.agentRunId)
    await seedMastra(db.owner, seeded.sessionId, seeded.agentRunId);
  return seeded;
}

/** Rows that belong to the plan, table by table. */
async function rowsOf(seed: Seed): Promise<Record<string, number> & { plans: number }> {
  const [row] = await db.owner<(Record<string, number> & { plans: number })[]>`
    with plan_jobs as (select id from jobs where plan_id = ${seed.planId})
    select
      (select count(*) from job_plans where id = ${seed.planId})::int as plans,
      (select count(*) from job_plan_versions where plan_id = ${seed.planId})::int as versions,
      (select count(*) from job_drafts where plan_id = ${seed.planId})::int as drafts,
      (select count(*) from job_previews where plan_id = ${seed.planId})::int as previews,
      (select count(*) from job_bulk_reviews where plan_id = ${seed.planId})::int as bulk_reviews,
      (select count(*) from job_triggers where plan_id = ${seed.planId})::int as triggers,
      (select count(*) from job_trigger_occurrences where plan_id = ${seed.planId})::int as occurrences,
      (select count(*) from job_delivery_receipts where plan_id = ${seed.planId})::int as receipts,
      (select count(*) from plan_jobs)::int as jobs,
      (select count(*) from job_runs where job_id = ${seed.jobId})::int as runs,
      (select count(*) from job_actions where job_id = ${seed.jobId})::int as actions,
      (select count(*) from job_inbox where plan_id = ${seed.planId})::int as inbox,
      (select count(*) from job_questions where job_id = ${seed.jobId})::int as questions,
      (select count(*) from job_threads where job_id = ${seed.jobId})::int as threads,
      (select count(*) from agent_tasks where session_id = ${seed.sessionId})::int as agent_tasks,
      (select count(*) from agent_sessions where id = ${seed.sessionId})::int as agent_sessions,
      (select count(*) from extension_jobs where id = ${seed.toolCallId})::int as tool_calls,
      (select count(*) from model_calls where owner_id in (${seed.runId}, ${seed.toolCallId}))::int as model_traces,
      (select count(*) from ai_usage where job_id = ${seed.jobId})::int as usage`;
  if (!row) throw new Error('row counts query returned no row');
  const mastra =
    seed.sessionId && seed.agentRunId
      ? total(await mastraRows(db.owner, [seed.sessionId], [seed.agentRunId]))
      : 0;
  return { ...row, mastra: mastra > 0 ? 1 : 0 };
}

const everything = {
  plans: 1,
  versions: 2,
  drafts: 1,
  previews: 1,
  bulk_reviews: 1,
  triggers: 1,
  occurrences: 1,
  receipts: 1,
  jobs: 1,
  runs: 1,
  actions: 2,
  inbox: 1,
  questions: 1,
  threads: 1,
  agent_tasks: 1,
  agent_sessions: 1,
  tool_calls: 1,
  model_traces: 2,
  usage: 1,
  mastra: 1,
};
const nothing = { ...Object.fromEntries(Object.keys(everything).map((key) => [key, 0])), usage: 1 };

describe('retainer-ops job-plan purge', () => {
  it('removes an archived plan and everything that belongs to it, and only that plan', async () => {
    const target = await seed();
    const other = await seed();
    expect(await rowsOf(target)).toEqual(everything);

    const purged = await purge(target.planId);
    expect(purged.err).toBe('');
    expect(purged.code).toBe(0);
    expect(JSON.parse(purged.out)).toMatchObject({
      workspace: workspace,
      plan: { id: target.planId, status: 'archived', goal: 'Follow up 2' },
      removed: {
        versions: 2,
        drafts: 1,
        previews: 1,
        bulkReviews: 1,
        triggers: 1,
        occurrences: 1,
        receipts: 1,
        jobs: 1,
        runs: 1,
        actions: 2,
        inbox: 1,
        questions: 1,
        threads: 1,
        agentTasks: 1,
        toolCalls: 1,
        modelTraces: 2,
      },
    });
    expect(await rowsOf(target)).toEqual(nothing);
    expect(await rowsOf(other)).toEqual(everything);
    expect(
      await db.owner`select 1 from extension_installations where id = ${installationId}`,
    ).toHaveLength(1);

    const again = await purge(target.planId);
    expect(again).toMatchObject({
      code: 1,
      err: expect.stringContaining('job plan in that workspace'),
    });
  });

  it('removes a draft plan that was never approved, in human output', async () => {
    const draft = await seed({ status: 'draft', approved: false, job: false });
    const purged = await cli(
      'job-plan',
      'purge',
      draft.planId,
      '--workspace',
      workspace.id,
      '--confirm-workspace',
      workspace.id,
    );
    expect(purged.code).toBe(0);
    expect(purged.out).toBe(
      `Removed job plan ${draft.planId} from ${workspace.slug} for good, with 2 versions, 1 drafts, 1 previews, 1 bulk reviews, 1 triggers, 1 occurrences.`,
    );
    expect((await rowsOf(draft)).plans).toBe(0);
  });

  it('asks for the workspace ID and removes nothing without it', async () => {
    const target = await seed();
    for (const confirm of [null, randomUUID(), workspace.slug]) {
      const refused = await purge(target.planId, confirm);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain(`Re-run with --confirm-workspace ${workspace.id}`);
      expect(refused.err).toContain('2 versions');
      expect(refused.err).toContain('1 agent tasks');
    }
    expect(await rowsOf(target)).toEqual(everything);
  });

  it('refuses an approved plan that is not archived', async () => {
    for (const status of ['active', 'paused', 'draft'] as const) {
      const plan = await seed({ status, job: false });
      const refused = await purge(plan.planId);
      expect(refused).toMatchObject({
        code: 1,
        err: expect.stringContaining(`the plan is ${status} and has an approved version`),
      });
      expect((await rowsOf(plan)).plans).toBe(1);
    }
  });

  it('refuses a plan with a live job', async () => {
    const live = await seed({ jobState: 'running' });
    expect(await purge(live.planId)).toMatchObject({
      code: 1,
      err: expect.stringContaining('the plan has 1 live job(s)'),
    });
    expect(await rowsOf(live)).toEqual(everything);
  });

  it.each([
    [{ runState: 'retry_due' }, '1 open run(s)'],
    [{ previewStatus: 'queued' }, '1 preview(s) in progress'],
    [{ toolCallStatus: 'running' }, '1 unfinished tool call(s)'],
    [{ taskState: 'running' }, '1 unfinished agent task(s)'],
    [{ turn: 'running' }, '1 unfinished agent task(s)'],
    [{ turn: 'cancelled' }, '1 unfinished agent task(s)'],
  ] as const)('refuses a plan with work in flight: %o', async (options, blocker) => {
    const busy = await seed(options);
    expect(await purge(busy.planId)).toMatchObject({
      code: 1,
      err: expect.stringContaining(`the plan still has ${blocker}`),
    });
    expect(await rowsOf(busy)).toEqual(everything);
  });

  it('waits for an extension job retry and removes the tool call it locked', async () => {
    const target = await seed();
    const retry = await holdLock(
      db,
      (tx) => tx`select 1 from extension_jobs where id = ${target.toolCallId} for update`,
    );
    const pending = purge(target.planId);
    await lockWaiters(db, 1);
    await retry.release();
    expect((await pending).code).toBe(0);
    expect(await rowsOf(target)).toEqual(nothing);
  });

  it('refuses a plan in another workspace and a malformed ID', async () => {
    const target = await seed();
    const elsewhere = await createWorkspace(db.owner, { name: 'Elsewhere' });
    const refused = await purge(target.planId, elsewhere.id, elsewhere.slug);
    expect(refused).toMatchObject({
      code: 1,
      err: expect.stringContaining('job plan in that workspace'),
    });
    expect(await rowsOf(target)).toEqual(everything);
    expect(await purge('not-a-plan')).toMatchObject({
      code: 1,
      err: expect.stringContaining('job plan ID'),
    });
    expect((await cli('job-plan', 'purge', target.planId)).err).toContain('missing --workspace');
  });

  it('waits for a Jobs writer and sees the job it started', async () => {
    const plan = await seed({ job: false });
    const jobId = randomUUID();
    const writer = await holdLock(
      db,
      (tx) => lockJobConfiguration(tx, workspace.id),
      (
        tx,
      ) => tx`insert into jobs(id,workspace_id,plan_id,plan_kind,version_id,key_mode,input,state,authority,
          started_by,expires_at,limits)
        values(${jobId},${workspace.id},${plan.planId},'shared',${plan.versionId},'occurrence','{}',
          'running','{}',${tx.json(system)},now()+interval '1 day','{}')`,
    );
    const pending = purge(plan.planId);
    await lockWaiters(db, 1);
    await writer.release();
    expect(await pending).toMatchObject({
      code: 1,
      err: expect.stringContaining('the plan has 1 live job(s)'),
    });
    expect((await rowsOf(plan)).plans).toBe(1);
  });

  it('records no trace a late model report sends for a purged run', async () => {
    const target = await seed();
    expect((await purge(target.planId)).code).toBe(0);
    if (!target.jobId || !target.runId) throw new Error('seed made no job');
    await recordTrace(
      db.owner,
      {
        kind: 'job',
        workspaceId: workspace.id,
        jobId: target.jobId,
        runId: target.runId,
        actionId: randomUUID(),
        attempt: 1,
        model: 'claude',
        maxTokens: 10,
      },
      {
        type: 'model_call',
        id: randomUUID(),
        outcome: 'started',
        requestedModel: null,
        startedAt: new Date().toISOString(),
      },
    );
    expect(await rowsOf(target)).toEqual(nothing);
  });

  it('waits for a trace report in flight and removes what it wrote', async () => {
    const target = await seed();
    const report = await holdLock(
      db,
      (tx) => tx`select 1 from job_runs where id = ${target.runId} for key share`,
      (
        tx,
      ) => tx`insert into model_calls(workspace_id,owner_kind,owner_id,attempt,provider,started_at,outcome)
        values(${workspace.id},'job',${target.runId},2,'anthropic',now(),'started')`,
    );
    const pending = purge(target.planId);
    await lockWaiters(db, 1);
    await report.release();
    expect((await pending).code).toBe(0);
    expect(await rowsOf(target)).toEqual(nothing);
  });

  it('removes a plan once when two operators run it at the same time', async () => {
    const target = await seed();
    const results = await Promise.all([purge(target.planId), purge(target.planId)]);
    expect(results.map((r) => r.code).sort()).toEqual([0, 1]);
    expect(results.find((r) => r.code === 1)?.err).toContain('job plan in that workspace');
    expect(await rowsOf(target)).toEqual(nothing);
  });
});

it('requires the workspace ID for an incident pause and records one operator decision on concurrent retries', async () => {
  const { planId } = await seed({ job: false, status: 'active' });
  const pause = (confirm: string) =>
    cli(
      'job-plan',
      'pause',
      planId,
      '--workspace',
      workspace.slug,
      '--confirm-workspace',
      confirm,
      '--reason',
      'Stop the incorrect reminder',
    );
  expect((await pause(randomUUID())).code).toBe(1);
  expect(
    (await Promise.all([pause(workspace.id), pause(workspace.id)])).map((result) => result.code),
  ).toEqual([0, 0]);
  expect(await db.owner`select status,operator_pauses from job_plans where id=${planId}`).toEqual([
    {
      status: 'paused',
      operator_pauses: [
        {
          at: expect.any(String),
          actor: { type: 'system', id: 'operator' },
          reason: 'Stop the incorrect reminder',
        },
      ],
    },
  ]);
});

it('permits an operator user key only in key mode', async () => {
  const args = [
    'key',
    'create',
    '--workspace',
    workspace.slug,
    '--name',
    'Test',
    '--actor',
    'user:pat',
    '--scopes',
    'read',
  ];
  expect(
    await runCli(args, { sql: db.owner, accountsMode: true, out: () => {}, err: () => {} }),
  ).toBe(1);
  expect((await cli(...args)).code).toBe(0);
});
