import type { AutomationChangeImpact } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { lockPlanRouting } from '../job-runtime/delivery.js';
import { closeJob, stopRetiredJobs } from '../job-runtime/state.js';
import { type JobView, liveJobStates } from '../job-runtime/types.js';
import { ruleScope } from './consent.js';
import type { Jobs } from './service.js';

export async function jobControlWork(
  tx: Tx,
  workspace: string,
  planId: string,
  jobId: string | null,
  triggerId: string | null,
) {
  const [counts] = await tx<
    { live: number; heldJobs: number; scheduled: number; queued: number; admitted: number }[]
  >`
    with affected as (
      select * from jobs where workspace_id=${workspace} and plan_id=${planId}
        and (${jobId}::uuid is null or id=${jobId})
    ), live as (
      select * from affected where state=any(${[...liveJobStates]}::text[])
    )
    select (select count(*) from live)::int as live,
      (select count(*) from live where start_at>clock_timestamp() and runs_started=0)::int as scheduled,
      (select count(*) from live j where j.next_run_at is not null or j.timer_at<=clock_timestamp()
        or exists(select 1 from job_runs r where r.workspace_id=j.workspace_id and r.job_id=j.id
          and r.state='retry_due'))::int as "heldJobs",
      ((select count(*) from job_trigger_occurrences o
        where o.workspace_id=${workspace} and o.plan_id=${planId} and o.routed_at is null
          and (${triggerId}::uuid is null or o.trigger_id=${triggerId}))
       + (select count(*) from job_sweeps s where s.workspace_id=${workspace} and s.plan_id=${planId}
          and s.finished_at is null and (${triggerId}::uuid is null or s.trigger_id=${triggerId})))::int as queued,
      (select count(*) from job_actions a join affected j on j.workspace_id=a.workspace_id and j.id=a.job_id
        where a.dispatch_state='submitted' and a.status in ('pending','unknown'))::int as admitted`;
  if (!counts) throw new Error('Job impact query returned no row');
  return counts;
}

/** Callers hold exclusive configuration admission before changing routing or stopping jobs. */
export async function retireAutomationPlan(
  tx: Tx,
  jobs: Jobs,
  workspace: string,
  plan: string,
  stop: boolean,
) {
  await lockPlanRouting(tx, workspace, plan);
  await jobs.sources.discardHeld(tx, workspace, plan);
  await tx`update job_triggers set status='disabled',blocked_code=null,updated_at=clock_timestamp()
    where workspace_id=${workspace} and plan_id=${plan} and status<>'disabled'`;
  // Keep the approved version so the remaining jobs can finish with the usual
  // principal and version selection; archived plans cannot start new jobs.
  await tx`update job_plans set status='archived',feed_error=null,paused_reason=null,
    stop_on_retirement=${stop},updated_at=clock_timestamp()
    where workspace_id=${workspace} and id=${plan}`;
  return stop ? stopRetiredJobs(tx, workspace, 50, plan) : 0;
}

type RestorableRule = NonNullable<AutomationChangeImpact['rules']>[number];

/**
 * The turned-off rules a restore could turn back on, for a plan with no record
 * of what was on when it closed: one of each kind, newest first, within what the
 * version's consent covers. Undefined when the plan never had a rule to turn on.
 */
export async function restorableRules(
  tx: Tx,
  workspace: string,
  plan: string,
  version: string,
): Promise<RestorableRule[] | undefined> {
  const rows = await tx<(RestorableRule & { scopes: string[] | null })[]>`
    select t.id,t.mode,t.source_spec as source,t.key_mode as "keyMode",v.consent_scope->'rules' as scopes
    from job_triggers t join job_plan_versions v on v.workspace_id=t.workspace_id and v.id=${version}
    where t.workspace_id=${workspace} and t.plan_id=${plan} and t.status='disabled'
    order by t.created_at desc,t.id desc`;
  if (!rows.length) return undefined;
  const offered = new Map<string, RestorableRule>();
  for (const { scopes, ...rule } of rows) {
    const scope = ruleScope(rule);
    if (!offered.has(scope) && (!scopes || scopes.includes(scope))) offered.set(scope, rule);
  }
  return [...offered.values()].slice(0, 50);
}

export async function discardPausedAutomationWork(
  tx: Tx,
  jobs: Jobs,
  workspace: string,
  plan: string,
) {
  const held = await tx<JobView[]>`select j.* from jobs j where j.workspace_id=${workspace}
    and j.plan_id=${plan} and j.state=any(${[...liveJobStates]}::text[])
    and (j.next_run_at is not null or j.timer_at<=clock_timestamp() or exists (
      select 1 from job_runs r where r.workspace_id=j.workspace_id and r.job_id=j.id and r.state='retry_due'
    )) order by j.id for update`;
  for (const job of held) await closeJob(tx, job, 'stopped', 'discarded_by_admin');
  await jobs.sources.discardHeld(tx, workspace, plan);
  return held.length;
}
