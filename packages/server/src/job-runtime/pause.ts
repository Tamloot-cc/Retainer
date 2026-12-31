import { agentPlan } from '../db/agent-work.js';
import type { Tx } from '../db/tx.js';
import { nextInZone } from './cron.js';
import { jobScheduleDueAt } from './schedule.js';
import { fenceJobRun, jobClock } from './state.js';
import type { JobView } from './types.js';

export async function setPlanPause(
  tx: Tx,
  workspaceId: string,
  plan: { id: string; status: string },
  status: 'active' | 'paused',
) {
  if (status === plan.status) return;
  // Resuming clears an automatic pause and its count of failing jobs (§10.4).
  await tx`update job_plans set status=${status},updated_at=clock_timestamp(),
      paused_reason=${status === 'paused' ? 'admin' : null},
      failed_streak=case when ${status === 'active'} then 0 else failed_streak end
      where workspace_id=${workspaceId} and id=${plan.id}`;
  if (status === 'paused') await stopPlanRuns(tx, workspaceId, plan.id);
  else await skipMissedSchedules(tx, workspaceId, plan.id);
}

/** Undo of a resume: the pause is again the one its failing jobs caused, with their count. */
export async function restoreFailurePause(
  tx: Tx,
  workspaceId: string,
  planId: string,
  failedStreak: number,
) {
  await tx`update job_plans set paused_reason='failures',failed_streak=${failedStreak}
    where workspace_id=${workspaceId} and id=${planId}`;
}

/**
 * An agent's pause holds its own plan (automation-agents §9.2) without changing
 * the plan's status.
 */
export async function holdAgentPlan(tx: Tx, workspaceId: string, agentId: string, held: boolean) {
  const plan = await agentPlan(tx, workspaceId, agentId);
  if (!plan) return;
  // Also on resume: an agent that broke by itself left its runs in flight.
  await stopPlanRuns(tx, workspaceId, plan.id);
  if (!held) await skipMissedSchedules(tx, workspaceId, plan.id);
}

/** Runs in flight stop now, and start again without losing an attempt. A test runs on. */
async function stopPlanRuns(tx: Tx, workspaceId: string, planId: string) {
  const leased = await tx<JobView[]>`select j.* from jobs j
      where j.workspace_id=${workspaceId} and j.plan_id=${planId} and j.test is null and exists (
        select 1 from job_runs r where r.workspace_id=j.workspace_id and r.job_id=j.id and r.kind='run' and r.state='leased'
      ) order by j.id for update`;
  for (const job of leased) await fenceJobRun(tx, job, 'plan_paused', true);
}

/**
 * While agents are off for the whole server, their schedules pass without
 * firing, so turning them on again starts nothing late (agents-rebuild-step-2 §8.6).
 */
export async function passAgentSchedules(tx: Tx, workspaceId: string) {
  const plans = await tx<{ id: string }[]>`select distinct p.id from job_plans p
    join job_triggers t on t.workspace_id=p.workspace_id and t.plan_id=p.id
    where p.workspace_id=${workspaceId} and p.kind='agent' and p.status='active'
      and t.status='enabled' and t.source_kind='schedule' and t.due_at<=clock_timestamp()
    order by p.id`;
  for (const { id } of plans) await skipMissedSchedules(tx, workspaceId, id);
}

/** A schedule that came due while paused waits for its next time. */
async function skipMissedSchedules(tx: Tx, workspaceId: string, planId: string) {
  const [configuration] = await tx<{ time_zone: string }[]>`select
      coalesce(v.consent_scope->>'zone',w.settings->>'timeZone','UTC') as time_zone
      from job_plans p join workspaces w on w.id=p.workspace_id
      left join job_plan_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
      where p.workspace_id=${workspaceId} and p.id=${planId}`;
  const now = await jobClock(tx);
  const schedules = await tx<{ id: string; cron: string }[]>`
      select id,source_spec->>'cron' as cron from job_triggers where workspace_id=${workspaceId}
        and plan_id=${planId} and status='enabled' and source_kind='schedule' and next_tick_at<=${now}
      order by id for update`;
  for (const schedule of schedules) {
    const next = nextInZone(schedule.cron, now, configuration?.time_zone ?? 'UTC');
    await tx`update job_triggers set next_tick_at=${next},due_at=${jobScheduleDueAt(schedule.id, next)}
        where id=${schedule.id}`;
  }
}
