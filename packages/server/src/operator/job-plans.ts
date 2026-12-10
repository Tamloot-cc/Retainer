import { eraseAgentContent } from '../agent-runtime/erasure.js';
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
  open_tool_calls: number;
  open_agent_tasks: number;
};

/**
 * Removes one job plan for good, with everything that belongs to it: its
 * versions, drafts, previews, bulk reviews, triggers and their occurrences,
 * delivery receipts, and its jobs with their runs, actions, inbox, questions
 * and Gmail threads. Those rows cascade from the plan (db/schema.ts). Three
 * kinds have no foreign key to a job and are removed here: the agent sessions
 * a job's agent calls opened, with their stored content in the `mastra`
 * schema, and the finished extension jobs its tool actions ran. Model usage
 * rows stay, as counts (ai_usage), and so do the writes the jobs made to
 * records: the history names its actor (ARCHITECTURE.md 2.1).
 *
 * Only a plan nobody can run again goes: archived, or never approved. It
 * must have no live job and nothing in flight (an open run or preview, an
 * unfinished tool call or agent task), so no effect outlives its ledger.
 * `confirmWorkspace` must repeat the workspace's ID; without it nothing is
 * removed and the error says what would be. The exclusive Jobs configuration
 * lock and the plan's routing lock serialize this with every Jobs writer.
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

    const [work] = await tx<Work[]>`
      with plan_jobs as (select id from jobs where workspace_id = ${workspaceId} and plan_id = ${planId}),
      plan_actions as (select a.* from job_actions a join plan_jobs j on j.id = a.job_id)
      select
        (select count(*) from jobs where workspace_id = ${workspaceId} and plan_id = ${planId}
          and state in ('running', 'waiting', 'needs_you', 'stuck'))::int as live_jobs,
        (select count(*) from job_runs r join plan_jobs j on j.id = r.job_id
          where r.state in ('leased', 'retry_due'))::int as open_runs,
        (select count(*) from job_previews where workspace_id = ${workspaceId} and plan_id = ${planId}
          and status in ('queued', 'running'))::int as open_previews,
        (select count(*) from extension_jobs e join plan_actions a on a.extension_job_id = e.id
          where e.status in ('queued', 'running', 'waiting'))::int as open_tool_calls,
        (select count(*) from agent_tasks t join plan_actions a on a.id = t.job_action_id
          where t.state in ('staged', 'queued', 'running')
            or exists(select 1 from agent_turns u where u.session_id = t.session_id and u.status = 'running'))::int
          as open_agent_tasks`;
    if (work && work.live_jobs > 0)
      throw new AppError(
        409,
        'job_plan_has_live_jobs',
        `the plan has ${work.live_jobs} live job(s); stop them first`,
      );
    const busy = work
      ? [
          [work.open_runs, 'open run(s)'],
          [work.open_previews, 'preview(s) in progress'],
          [work.open_tool_calls, 'unfinished tool call(s)'],
          [work.open_agent_tasks, 'unfinished agent task(s)'],
        ].filter(([count]) => (count as number) > 0)
      : [];
    if (busy.length > 0)
      throw new AppError(
        409,
        'job_plan_busy',
        `the plan still has ${busy.map(([count, what]) => `${count} ${what}`).join(', ')}; try again once they finish`,
      );

    const [contents] = await tx<JobPlanContents[]>`
      with plan_jobs as (select id from jobs where workspace_id = ${workspaceId} and plan_id = ${planId}),
      plan_actions as (select a.* from job_actions a join plan_jobs j on j.id = a.job_id)
      select
        (select count(*) from job_plan_versions where plan_id = ${planId})::int as versions,
        (select count(*) from job_drafts where plan_id = ${planId})::int as drafts,
        (select count(*) from job_previews where plan_id = ${planId})::int as previews,
        (select count(*) from job_bulk_reviews where plan_id = ${planId})::int as "bulkReviews",
        (select count(*) from job_triggers where plan_id = ${planId})::int as triggers,
        (select count(*) from job_trigger_occurrences where plan_id = ${planId})::int as occurrences,
        (select count(*) from job_delivery_receipts where plan_id = ${planId})::int as receipts,
        (select count(*) from plan_jobs)::int as jobs,
        (select count(*) from job_runs r join plan_jobs j on j.id = r.job_id)::int as runs,
        (select count(*) from plan_actions)::int as actions,
        (select count(*) from job_inbox where plan_id = ${planId})::int as inbox,
        (select count(*) from job_questions q join plan_jobs j on j.id = q.job_id)::int as questions,
        (select count(*) from job_threads t join plan_jobs j on j.id = t.job_id)::int as threads,
        (select count(*) from agent_tasks t join plan_actions a on a.id = t.job_action_id)::int as "agentTasks",
        (select count(*) from extension_jobs e join plan_actions a on a.extension_job_id = e.id)::int as "toolCalls"`;
    if (!contents) throw new Error('job plan contents query returned no row');

    if (input.confirmWorkspace !== workspaceId) {
      throw new AppError(
        400,
        'job_plan_purge_confirmation_required',
        `Confirm removing the ${plan.status} job plan ${planId}${plan.goal ? ` ("${plan.goal}")` : ''} from "${workspace.name}" for good, with ${describeContents(contents)}. Re-run with --confirm-workspace ${workspaceId}.`,
      );
    }

    const links = await tx<{ session_id: string | null; extension_job_id: string | null }[]>`
      select t.session_id, a.extension_job_id
      from job_actions a
      join jobs j on j.id = a.job_id and j.workspace_id = ${workspaceId} and j.plan_id = ${planId}
      left join agent_tasks t on t.job_action_id = a.id
      where t.session_id is not null or a.extension_job_id is not null`;
    const sessions = [...new Set(links.flatMap((row) => (row.session_id ? [row.session_id] : [])))];
    const toolCalls = [
      ...new Set(links.flatMap((row) => (row.extension_job_id ? [row.extension_job_id] : []))),
    ];
    // Mastra's tables have no workspace column: erase while the sessions still map them.
    if (sessions.length > 0) await eraseAgentContent(tx, workspaceId, sessions);
    await tx`delete from job_plans where workspace_id = ${workspaceId} and id = ${planId}`;
    if (sessions.length > 0)
      await tx`delete from agent_sessions where workspace_id = ${workspaceId}
        and id = any(${sessions}::uuid[]) and kind = 'task'`;
    if (toolCalls.length > 0)
      await tx`delete from extension_jobs where workspace_id = ${workspaceId}
        and id = any(${toolCalls}::uuid[]) and status in ('succeeded', 'failed', 'cancelled')`;
    return {
      workspace: { id: workspaceId, slug: workspace.slug },
      plan: { id: planId, status: plan.status, goal: plan.goal },
      removed: contents,
    };
  });
}
