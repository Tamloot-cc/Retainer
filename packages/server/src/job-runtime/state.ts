import { agentHolds } from '../db/agent-work.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { type JobRun, type JobState, type JobView, liveJobStates } from './types.js';

export const isLiveJob = (state: JobState) => liveJobStates.some((live) => live === state);
export const staleLease = () =>
  new AppError(409, 'stale_lease', 'this job lease has ended or been replaced');
export const terminalConflict = () => new AppError(409, 'job_closed', 'this job is closed');

/** Check execution after locking configuration. Outcome handlers for work already admitted
 * take the same locks but may still record evidence with their original dispatch nonce. */
/** Refuses a run whose plan is stopping. Returns whether the plan's agent holds its work. */
export async function assertJobPlanNotStopping(tx: Tx, workspaceId: string, planId: string) {
  const [plan] = await tx<{ stopping: boolean; held: boolean }[]>`select
    p.stop_on_retirement as stopping,${agentHolds(tx, tx`p`)} as held
    from job_plans p where p.workspace_id=${workspaceId} and p.id=${planId}`;
  if (plan?.stopping) throw staleLease();
  return !!plan?.held;
}

export async function jobClock(tx: Tx) {
  const [row] = await tx<{ now: Date }[]>`select clock_timestamp() as now`;
  if (!row) throw new Error('database clock unavailable');
  return row.now;
}

export async function lockJob(tx: Tx, workspaceId: string, jobId: string) {
  const [job] = await tx<
    JobView[]
  >`select * from jobs where workspace_id=${workspaceId} and id=${jobId} for update`;
  return job;
}

export async function openRun(tx: Tx, job: JobView) {
  const [run] = await tx<JobRun[]>`select * from job_runs where job_id=${job.id}
    and state in ('leased','retry_due') for update`;
  return run;
}

/** A submitted operation can still receive evidence using its original nonce. */
export async function abandonDispatches(tx: Tx, run: JobRun) {
  await tx`update job_actions set status='unknown',error_code='dispatch_unconfirmed',finished_at=clock_timestamp()
    where dispatch_run_id=${run.id} and dispatch_fence=${run.fence}::bigint and status='pending'
    and dispatch_state='submitted'`;
}

export async function closeQuestions(tx: Tx, jobId: string) {
  await tx`update job_questions set closed_at=clock_timestamp() where job_id=${jobId} and closed_at is null`;
}

export async function fenceJobRun(tx: Tx, job: JobView, reason: string, recover = false) {
  const run = await openRun(tx, job);
  if (!run) return;
  await abandonDispatches(tx, run);
  if (recover) {
    await tx`update job_runs set state='retry_due',fence=fence+1,lease_until=null,effects_until=null,
      available_at=clock_timestamp(),focus_at_claim=${job.focus_record_id},failure_code=${reason} where id=${run.id}`;
  } else {
    await tx`update job_runs set state='fenced',fence=fence+1,lease_until=null,effects_until=null,
      finished_at=clock_timestamp(),failure_code=${reason} where id=${run.id}`;
  }
  return run;
}

export async function closeJob(
  tx: Tx,
  job: JobView,
  state: 'done' | 'stopped' | 'expired',
  reason: string | null,
  outcome: string | null = null,
) {
  if (!isLiveJob(job.state)) return;
  await fenceJobRun(tx, job, reason ?? state);
  await closeQuestions(tx, job.id);
  await tx`update job_actions set status='failed',error_code='job_closed_before_dispatch',finished_at=clock_timestamp()
    where job_id=${job.id} and status='pending' and dispatch_state='reserved'`;
  await tx`update jobs set state=${state},state_reason=${reason},outcome=${outcome},ended_at=clock_timestamp(),
    timer_at=null,timer_reason=null,timer_generation=timer_generation+1,next_run_at=null,retry_after=null where id=${job.id}`;
}

/** The retirement fence stays set while the worker closes jobs in bounded transactions. */
export async function stopRetiredJobs(tx: Tx, workspaceId: string, limit: number, planId?: string) {
  const jobs = await tx<JobView[]>`select j.* from jobs j join job_plans p
    on p.workspace_id=j.workspace_id and p.id=j.plan_id
    where j.workspace_id=${workspaceId} and p.stop_on_retirement
      and (${planId ?? null}::uuid is null or p.id=${planId ?? null}::uuid)
      and j.state=any(${[...liveJobStates]}::text[])
    order by j.id limit ${limit} for update of j skip locked`;
  for (const job of jobs) await closeJob(tx, job, 'stopped', 'plan_retired');
  return jobs.length;
}

/** Undo waits for the old jobs: lifting the fence earlier would let the rest run again. */
export async function requireRetiredJobsClosed(
  tx: Tx,
  workspaceId: string,
  of: { planId: string } | { agentId: string },
) {
  const [open] = await tx`select 1 from jobs j join job_plans p
    on p.workspace_id=j.workspace_id and p.id=j.plan_id
    where j.workspace_id=${workspaceId} and p.stop_on_retirement
      and ${'planId' in of ? tx`p.id=${of.planId}` : tx`p.agent_id=${of.agentId}`}
      and j.state=any(${[...liveJobStates]}::text[]) limit 1`;
  if (open)
    throw new AppError(
      409,
      'jobs_still_stopping',
      'Its jobs are still being stopped. Try again in a minute.',
    );
}

export async function stickJob(tx: Tx, job: JobView, reason: string) {
  if (job.final_due_at || job.final_run_id) {
    await closeJob(tx, job, 'expired', reason);
    return;
  }
  await fenceJobRun(tx, job, reason, true);
  await closeQuestions(tx, job.id);
  await tx`update jobs set state='stuck',state_reason=${reason},next_run_at=null where id=${job.id}`;
}
