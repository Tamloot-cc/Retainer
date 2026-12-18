import { eraseAgentContent } from '../agent-runtime/erasure.js';
import { GRACE_MS } from '../agent-runtime/turns.js';
import type { Sql } from '../db/client.js';
import { isUuid } from '../db/ids.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { getWorkspace } from '../db/workspaces.js';
import { AppError, notFound } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { lockJobConfiguration, lockPlanRouting } from '../job-runtime/delivery.js';
import { liveJobStates } from '../job-runtime/types.js';

/** What a purge removes, by table. */
export type JobPlanContents = {
  versions: number;
  drafts: number;
  previews: number;
  bulkReviews: number;
  triggers: number;
  sweeps: number;
  occurrences: number;
  receipts: number;
  jobs: number;
  runs: number;
  actions: number;
  inbox: number;
  questions: number;
  threads: number;
  agentTasks: number;
  toolCalls: number;
  modelTraces: number;
};

/** "2 versions, 1 bulk reviews": the kinds with rows, in a line. */
export function describeContents(contents: JobPlanContents) {
  return Object.entries(contents)
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => `${count} ${kind.replace(/[A-Z]/g, (l) => ` ${l.toLowerCase()}`)}`)
    .join(', ');
}

type Work = {
  live_jobs: number;
  open_previews: number;
  open_agent_tasks: number;
};

/**
 * Removes one job plan for good, with everything that belongs to it: its
 * versions, drafts, previews, bulk reviews, triggers and their occurrences,
 * delivery receipts, and its jobs with their runs, actions, inbox, questions
 * and Gmail threads. Those rows cascade from the plan (db/schema.ts). The
 * rest have no foreign key to a job and are removed here: the agent sessions
 * a job's agent calls opened, with their stored content in the `mastra`
 * schema, the extension jobs its tool actions ran, and the model call traces
 * of its runs and tool calls (their captured payloads cascade). Model usage
 * rows stay, as counts (ai_usage), and so do the writes the jobs made to
 * records: the history names its actor (ARCHITECTURE.md 2.1).
 *
 * Only a plan nobody can run again goes: archived, or never approved. It
 * must have no live job and nothing in flight (an open run or preview, an
 * unfinished tool call, agent task or agent turn), so no effect outlives its
 * ledger. `confirmWorkspace` must repeat the workspace's ID; without it
 * nothing is removed and the error says what would be. The exclusive Jobs
 * configuration lock and the plan's routing lock serialize this with every
 * Jobs writer; the tool calls' rows are locked, so a retry waits for it.
 */
export async function purgeJobPlan(
  sql: Sql,
  input: { workspace: string; plan: string; confirmWorkspace?: string },
) {
  if (!isUuid(input.plan)) throw new AppError(400, 'invalid_request', 'use the job plan ID');
  const workspace = await getWorkspace(sql, input.workspace);
  return inWorkspace(sql, workspace.id, (tx) => purgeJobPlanInTransaction(tx, workspace, input));
}

async function purgeJobPlanInTransaction(
  tx: Tx,
  workspace: { id: string; name: string; slug: string },
  input: { plan: string; confirmWorkspace?: string },
) {
  await lockJobConfiguration(tx, workspace.id, true);
  await lockPlanRouting(tx, workspace.id, input.plan);
  const inventory = await inspectJobPlanPurge(tx, workspace.id, input.plan);
  const { plan, contents } = inventory;
  if (input.confirmWorkspace !== workspace.id) {
    throw new AppError(
      400,
      'job_plan_purge_confirmation_required',
      `Confirm removing the ${plan.status} job plan ${input.plan}${plan.goal ? ` ("${plan.goal}")` : ''} from "${workspace.name}" for good, with ${describeContents(contents)}. Re-run with --confirm-workspace ${workspace.id}.`,
    );
  }
  await inventory.remove();
  return {
    workspace: { id: workspace.id, slug: workspace.slug },
    plan: { id: input.plan, status: plan.status, goal: plan.goal },
    removed: contents,
  };
}

/**
 * A review reads the same inventory as the purge itself. Callers hold the Jobs
 * configuration lock and then the plan's routing lock; `remove` needs the first exclusive.
 */
export async function inspectJobPlanPurge(tx: Tx, workspaceId: string, planId: string) {
  const [plan] = await tx<{ status: string; approved: boolean; goal: string | null }[]>`
      select p.status,
        exists(select 1 from job_plan_versions v where v.workspace_id = p.workspace_id and v.plan_id = p.id
          and v.approved_at is not null) as approved,
        (select v.goal from job_plan_versions v where v.workspace_id = p.workspace_id and v.plan_id = p.id
          order by v.number desc limit 1) as goal
      from job_plans p where p.workspace_id = ${workspaceId} and p.id = ${planId} for update`;
  if (!plan) throw notFound('job plan in that workspace');
  if (plan.status !== 'archived' && plan.approved)
    throw new AppError(
      409,
      'job_plan_in_use',
      `the plan is ${plan.status} and has an approved version; archive it first`,
    );

  // Each kind from its own index, so the runs and actions don't multiply.
  const [ids] = await tx<
    { runs: string[]; open_runs: number; sessions: string[]; tool_calls: string[] }[]
  >`
      with plan_jobs as (select id from jobs where workspace_id = ${workspaceId} and plan_id = ${planId}),
      plan_runs as (select id, state from job_runs
        where workspace_id = ${workspaceId} and job_id in (select id from plan_jobs))
      select
        array(select id from plan_runs) as runs,
        (select count(*) from plan_runs where state in ('leased', 'retry_due'))::int as open_runs,
        -- A job's agent task always names its action's first run (agent_tasks_caller).
        array(select session_id from agent_tasks
          where workspace_id = ${workspaceId} and job_run_id in (select id from plan_runs)) as sessions,
        array(select distinct extension_job_id from job_actions
          where workspace_id = ${workspaceId} and job_id in (select id from plan_jobs)
            and extension_job_id is not null) as tool_calls`;
  if (!ids) throw new Error('job plan IDs query returned no row');
  const { runs, sessions } = ids;
  // Locked until the purge commits: an extension retry takes the same row
  // lock, so it cannot queue a tool call whose job action is going away.
  const toolCalls = await tx<{ id: string; status: string }[]>`
      select id, status from extension_jobs
      where workspace_id = ${workspaceId} and id = any(${ids.tool_calls}::uuid[])
      order by id for update`;
  const toolCallIds = toolCalls.map((call) => call.id);

  const [work] = await tx<Work[]>`
      select
        (select count(*) from jobs where workspace_id = ${workspaceId} and plan_id = ${planId}
          and state = any(${[...liveJobStates]}::text[]))::int as live_jobs,
        (select count(*) from job_previews where workspace_id = ${workspaceId} and plan_id = ${planId}
          and status in ('queued', 'running'))::int as open_previews,
        (select count(*) from agent_tasks t
          where t.workspace_id = ${workspaceId} and t.session_id = any(${sessions}::uuid[])
          and (t.state in ('staged', 'queued', 'running')
            -- The turn fence of a deleted chat (agent-sessions/maintenance.ts): a
            -- cancelled turn's runtime may still save until it stops or times out.
            or exists(select 1 from agent_turns u where u.session_id = t.session_id
              and (u.status = 'running' or (u.stopped_at is null
                and u.deadline + make_interval(secs => ${GRACE_MS / 1000}) > clock_timestamp())))))::int
          as open_agent_tasks`;
  if (!work) throw new Error('job plan work query returned no row');
  if (work.live_jobs > 0)
    throw new AppError(
      409,
      'job_plan_has_live_jobs',
      `the plan has ${work.live_jobs} live job(s); stop them first`,
    );
  const openToolCalls = toolCalls.filter((call) =>
    ['queued', 'running', 'waiting'].includes(call.status),
  ).length;
  const busy = (
    [
      [ids.open_runs, 'open run(s)'],
      [work.open_previews, 'preview(s) in progress'],
      [openToolCalls, 'unfinished tool call(s)'],
      [work.open_agent_tasks, 'unfinished agent task(s)'],
    ] as const
  ).filter(([count]) => count > 0);
  if (busy.length > 0)
    throw new AppError(
      409,
      'job_plan_busy',
      `the plan still has ${busy.map(([count, what]) => `${count} ${what}`).join(', ')}; try again once they finish`,
    );

  const [providerWork] = await tx<{ busy: boolean }[]>`select exists(
    select 1 from job_actions a join jobs j on j.workspace_id=a.workspace_id and j.id=a.job_id
    where j.workspace_id=${workspaceId} and j.plan_id=${planId}
      and a.dispatch_state='submitted' and a.status in ('pending','unknown')
  ) or exists(
    select 1 from customer_conversations c join job_actions a
      on a.workspace_id=c.workspace_id and a.id=c.job_action_id
    join jobs j on j.workspace_id=a.workspace_id and j.id=a.job_id
    where j.workspace_id=${workspaceId} and j.plan_id=${planId}
      and c.status in ('waiting','ringing','open')
  ) as busy`;
  if (providerWork?.busy)
    throw new AppError(
      409,
      'job_provider_work_unsettled',
      'The plan still has unsettled provider work.',
    );

  // A model report holds its owner row for key share. Wait for those reports
  // before inventorying traces, then keep later reports out until the owner rows are gone.
  await tx`select id from job_runs where workspace_id=${workspaceId} and id=any(${runs}::uuid[])
    order by id for update`;

  const traces = tx`
      from model_calls where workspace_id = ${workspaceId}
        and ((owner_kind = 'job' and owner_id = any(${runs}::uuid[]))
          or (owner_kind = 'extension' and owner_id = any(${toolCallIds}::uuid[])))`;
  const [counts] = await tx<Omit<JobPlanContents, 'runs' | 'agentTasks' | 'toolCalls'>[]>`
      with plan_jobs as (select id from jobs where workspace_id = ${workspaceId} and plan_id = ${planId})
      select
        (select count(*) from job_plan_versions where workspace_id = ${workspaceId} and plan_id = ${planId})::int
          as versions,
        (select count(*) from job_drafts where workspace_id = ${workspaceId} and plan_id = ${planId})::int as drafts,
        (select count(*) from job_previews where workspace_id = ${workspaceId} and plan_id = ${planId})::int
          as previews,
        (select count(*) from job_bulk_reviews where workspace_id = ${workspaceId} and plan_id = ${planId})::int
          as "bulkReviews",
        (select count(*) from job_triggers where workspace_id = ${workspaceId} and plan_id = ${planId})::int
          as triggers,
        (select count(*) from job_sweeps where workspace_id = ${workspaceId} and plan_id = ${planId})::int
          as sweeps,
        (select count(*) from job_trigger_occurrences where workspace_id = ${workspaceId} and plan_id = ${planId})::int
          as occurrences,
        (select count(*) from job_delivery_receipts where workspace_id = ${workspaceId} and plan_id = ${planId})::int
          as receipts,
        (select count(*) from plan_jobs)::int as jobs,
        (select count(*) from job_actions where workspace_id = ${workspaceId}
          and job_id in (select id from plan_jobs))::int as actions,
        (select count(*) from job_inbox where workspace_id = ${workspaceId}
          and job_id in (select id from plan_jobs))::int as inbox,
        (select count(*) from job_questions where workspace_id = ${workspaceId}
          and job_id in (select id from plan_jobs))::int as questions,
        (select count(*) from job_threads where workspace_id = ${workspaceId}
          and job_id in (select id from plan_jobs))::int as threads,
        (select count(*) ${traces})::int as "modelTraces"`;
  if (!counts) throw new Error('job plan contents query returned no row');
  const contents: JobPlanContents = {
    versions: counts.versions,
    drafts: counts.drafts,
    previews: counts.previews,
    bulkReviews: counts.bulkReviews,
    triggers: counts.triggers,
    sweeps: counts.sweeps,
    occurrences: counts.occurrences,
    receipts: counts.receipts,
    jobs: counts.jobs,
    runs: runs.length,
    actions: counts.actions,
    inbox: counts.inbox,
    questions: counts.questions,
    threads: counts.threads,
    agentTasks: sessions.length,
    toolCalls: toolCalls.length,
    modelTraces: counts.modelTraces,
  };

  // Work counts alone miss a replacement that leaves the number of rows unchanged.
  const [membership] = await tx<{ digest: string }[]>`
    with plan_jobs as (select id from jobs where workspace_id=${workspaceId} and plan_id=${planId}),
    ids as (
      select id::text as key from plan_jobs
      union all select id::text from job_plan_versions where workspace_id=${workspaceId} and plan_id=${planId}
      union all select id::text from job_drafts where workspace_id=${workspaceId} and plan_id=${planId}
      union all select id::text from job_previews where workspace_id=${workspaceId} and plan_id=${planId}
      union all select id::text from job_bulk_reviews where workspace_id=${workspaceId} and plan_id=${planId}
      union all select id::text from job_triggers where workspace_id=${workspaceId} and plan_id=${planId}
      union all select id::text from job_sweeps where workspace_id=${workspaceId} and plan_id=${planId}
      union all select id::text from job_trigger_occurrences where workspace_id=${workspaceId} and plan_id=${planId}
      union all select id::text from job_delivery_receipts where workspace_id=${workspaceId} and plan_id=${planId}
      union all select id::text from job_actions where workspace_id=${workspaceId} and job_id in (select id from plan_jobs)
      union all select id::text from job_inbox where workspace_id=${workspaceId} and job_id in (select id from plan_jobs)
      union all select id::text from job_questions where workspace_id=${workspaceId} and job_id in (select id from plan_jobs)
      union all select jsonb_build_array(provider,account_id,provider_thread_id,job_id)::text from job_threads where workspace_id=${workspaceId} and job_id in (select id from plan_jobs)
      union all select id::text ${traces}
    )
    select encode(sha256(convert_to(coalesce(string_agg(key,',' order by key),''),'UTF8')),'hex') as digest from ids`;
  const digest = requestHash([
    plan.status,
    contents,
    membership?.digest,
    runs.sort(),
    sessions.sort(),
    toolCallIds,
  ]);
  return {
    plan,
    contents,
    digest,
    remove: async () => {
      // Mastra's tables have no workspace column: erase while the sessions still map them.
      if (sessions.length > 0) await eraseAgentContent(tx, workspaceId, sessions);
      await tx`select retainer_purge_job_plan_traces(${workspaceId}::uuid,${planId}::uuid)`;
      await tx`delete from job_plans where workspace_id = ${workspaceId} and id = ${planId}`;
      if (sessions.length > 0)
        await tx`delete from agent_sessions where workspace_id = ${workspaceId}
        and id = any(${sessions}::uuid[]) and kind = 'task'`;
      if (toolCalls.length > 0)
        await tx`delete from extension_jobs where workspace_id = ${workspaceId}
        and id = any(${toolCallIds}::uuid[])`;
    },
  };
}
