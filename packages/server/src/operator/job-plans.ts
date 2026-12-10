import { eraseAgentContent } from '../agent-runtime/erasure.js';
import { GRACE_MS } from '../agent-runtime/turns.js';
import type { Sql } from '../db/client.js';
import { isUuid } from '../db/ids.js';
import { inWorkspace } from '../db/tx.js';
import { getWorkspace } from '../db/workspaces.js';
import { AppError, notFound } from '../errors.js';
import { lockJobConfiguration, lockPlanRouting } from '../job-runtime/delivery.js';

/** What a purge removes, by table. */
export type JobPlanContents = {
  versions: number;
  drafts: number;
  previews: number;
  bulkReviews: number;
  triggers: number;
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
  open_runs: number;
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
  const workspaceId = workspace.id;
  const planId = input.plan;
  return inWorkspace(sql, workspaceId, async (tx) => {
    await lockJobConfiguration(tx, workspaceId, true);
    await lockPlanRouting(tx, workspaceId, planId);
    const [plan] = await tx<{ status: string; approved: boolean; goal: string | null }[]>`
      select p.status,
        exists(select 1 from job_plan_versions v where v.plan_id = p.id and v.approved_at is not null) as approved,
        (select v.goal from job_plan_versions v where v.plan_id = p.id order by v.number desc limit 1) as goal
      from job_plans p where p.workspace_id = ${workspaceId} and p.id = ${planId} for update`;
    if (!plan) throw notFound('job plan in that workspace');
    if (plan.status !== 'archived' && plan.approved)
      throw new AppError(
        409,
        'job_plan_in_use',
        `the plan is ${plan.status} and has an approved version; archive it first`,
      );

    const [ids] = await tx<{ runs: string[]; sessions: string[]; tool_calls: string[] }[]>`
      select
        coalesce(array_agg(distinct r.id) filter (where r.id is not null), '{}') as runs,
        coalesce(array_agg(distinct t.session_id) filter (where t.session_id is not null), '{}') as sessions,
        coalesce(array_agg(distinct a.extension_job_id) filter (where a.extension_job_id is not null), '{}')
          as tool_calls
      from jobs j
      left join job_runs r on r.job_id = j.id
      left join job_actions a on a.job_id = j.id
      left join agent_tasks t on t.job_action_id = a.id
      where j.workspace_id = ${workspaceId} and j.plan_id = ${planId}`;
    const runs = ids?.runs ?? [];
    const sessions = ids?.sessions ?? [];
    // Locked until the purge commits: an extension retry takes the same row
    // lock, so it cannot queue a tool call whose job action is going away.
    const toolCalls = await tx<{ id: string; status: string }[]>`
      select id, status from extension_jobs
      where workspace_id = ${workspaceId} and id = any(${ids?.tool_calls ?? []}::uuid[])
      order by id for update`;

    const [work] = await tx<Work[]>`
      select
        (select count(*) from jobs where workspace_id = ${workspaceId} and plan_id = ${planId}
          and state in ('running', 'waiting', 'needs_you', 'stuck'))::int as live_jobs,
        (select count(*) from job_runs where id = any(${runs}::uuid[])
          and state in ('leased', 'retry_due'))::int as open_runs,
        (select count(*) from job_previews where workspace_id = ${workspaceId} and plan_id = ${planId}
          and status in ('queued', 'running'))::int as open_previews,
        (select count(*) from agent_tasks t where t.session_id = any(${sessions}::uuid[])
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
        [work.open_runs, 'open run(s)'],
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

    const traces = tx`
      from model_calls where workspace_id = ${workspaceId}
        and ((owner_kind = 'job' and owner_id = any(${runs}::uuid[]))
          or (owner_kind = 'extension' and owner_id = any(${toolCalls.map((call) => call.id)}::uuid[])))`;
    const [counts] = await tx<Omit<JobPlanContents, 'toolCalls'>[]>`
      select
        (select count(*) from job_plan_versions where plan_id = ${planId})::int as versions,
        (select count(*) from job_drafts where plan_id = ${planId})::int as drafts,
        (select count(*) from job_previews where plan_id = ${planId})::int as previews,
        (select count(*) from job_bulk_reviews where plan_id = ${planId})::int as "bulkReviews",
        (select count(*) from job_triggers where plan_id = ${planId})::int as triggers,
        (select count(*) from job_trigger_occurrences where plan_id = ${planId})::int as occurrences,
        (select count(*) from job_delivery_receipts where plan_id = ${planId})::int as receipts,
        (select count(*) from jobs where workspace_id = ${workspaceId} and plan_id = ${planId})::int as jobs,
        ${runs.length}::int as runs,
        (select count(*) from job_actions a join jobs j on j.id = a.job_id
          where j.workspace_id = ${workspaceId} and j.plan_id = ${planId})::int as actions,
        (select count(*) from job_inbox where plan_id = ${planId})::int as inbox,
        (select count(*) from job_questions q join jobs j on j.id = q.job_id
          where j.workspace_id = ${workspaceId} and j.plan_id = ${planId})::int as questions,
        (select count(*) from job_threads t join jobs j on j.id = t.job_id
          where j.workspace_id = ${workspaceId} and j.plan_id = ${planId})::int as threads,
        ${sessions.length}::int as "agentTasks",
        (select count(*) ${traces})::int as "modelTraces"`;
    if (!counts) throw new Error('job plan contents query returned no row');
    const contents: JobPlanContents = { ...counts, toolCalls: toolCalls.length };

    if (input.confirmWorkspace !== workspaceId) {
      throw new AppError(
        400,
        'job_plan_purge_confirmation_required',
        `Confirm removing the ${plan.status} job plan ${planId}${plan.goal ? ` ("${plan.goal}")` : ''} from "${workspace.name}" for good, with ${describeContents(contents)}. Re-run with --confirm-workspace ${workspaceId}.`,
      );
    }

    await tx`delete ${traces}`;
    // Mastra's tables have no workspace column: erase while the sessions still map them.
    if (sessions.length > 0) await eraseAgentContent(tx, workspaceId, sessions);
    await tx`delete from job_plans where workspace_id = ${workspaceId} and id = ${planId}`;
    if (sessions.length > 0)
      await tx`delete from agent_sessions where workspace_id = ${workspaceId}
        and id = any(${sessions}::uuid[]) and kind = 'task'`;
    if (toolCalls.length > 0)
      await tx`delete from extension_jobs where workspace_id = ${workspaceId}
        and id = any(${toolCalls.map((call) => call.id)}::uuid[])`;
    return {
      workspace: { id: workspaceId, slug: workspace.slug },
      plan: { id: planId, status: plan.status, goal: plan.goal },
      removed: contents,
    };
  });
}
