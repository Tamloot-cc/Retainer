import { AGENT_RUN_SECONDS } from '@retainer/shared';
import type { Fragment } from 'postgres';
import { agentHolds } from '../db/agent-work.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { dispatchState } from './dispatch.js';
import type { JobAction } from './types.js';
import {
  type JobLease,
  type JobRun,
  type JobState,
  type JobTest,
  type JobView,
  liveJobStates,
} from './types.js';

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

/** How long after its time a run may still report. */
export const REPORT_GRACE_MS = 15_000;
/** How long an agent's run is held without a heartbeat. */
export const AGENT_LEASE_MS = 120_000;
/** How long one attempt may take. Older agent versions stored a shorter time. */
export const runSecondsOf = (job: Pick<JobView, 'plan_kind' | 'limits'>) =>
  job.plan_kind === 'agent' ? AGENT_RUN_SECONDS : job.limits.runSeconds;
export const MAX_ATTEMPTS = 3;

export async function openRun(tx: Tx, job: JobView) {
  const [run] = await tx<JobRun[]>`select * from job_runs where job_id=${job.id}
    and kind='run' and state in ('leased','retry_due') for update`;
  return run;
}

/**
 * Whether an assignment is on the phone (agents-rebuild-step-3 §6.3), ringing or
 * open. Nothing starts a run of it meanwhile, and what arrives stays unread.
 */
export const onCall = (tx: Tx, jobId: string | Fragment) => tx`exists(select 1 from job_runs line
  where line.job_id=${jobId} and line.kind='call' and line.state='leased')`;

/** Whether a call that is still on carries an action out. No run takes it over (§6.4). */
export const heldByCall = (tx: Tx, action: Fragment) => tx`exists(select 1 from job_runs line
  where line.id=${action}.dispatch_run_id and line.kind='call' and line.state='leased')`;

/** `onCall` for one job, which the caller holds. */
export async function isOnCall(tx: Tx, jobId: string) {
  const [row] = await tx<{ live: boolean }[]>`select ${onCall(tx, jobId)} as live`;
  return !!row?.live;
}

/** What a test was given (agents-rebuild-step-4 §5), or nothing for work that is real. */
export async function testOf(tx: Tx, workspaceId: string, jobId: string) {
  const [job] = await tx<{ test: JobTest | null }[]>`select test from jobs
    where workspace_id=${workspaceId} and id=${jobId}`;
  return job?.test ?? undefined;
}

/** The version whose channels the assignment `j` of the plan `p` answers on: a test keeps its own. */
export const answeringVersion = (tx: Tx) =>
  tx`case when j.test is null then p.active_version_id else j.version_id end`;

/** The caller holds the job and submitted action locks. Revoke the old
 * result nonce and detach any read worker before a replacement can start. */
export async function resetLocalDispatches(tx: Tx, pending: JobAction[]) {
  const local = pending.filter((a) => dispatchState(a, false) === 'retry_local').map((a) => a.id);
  if (local.length)
    await tx`update job_actions set dispatch_state='reserved',dispatch_nonce=null,
    dispatch_run_id=null,dispatch_fence=null,dispatch_at=null,
    extension_job_id=case when effect_class='read' then null else extension_job_id end
    where id=any(${local}::uuid[])`;
}

/** A submitted operation can still receive evidence using its original nonce. */
export async function abandonDispatches(tx: Tx, run: JobRun) {
  const pending = await tx<JobAction[]>`select * from job_actions
    where dispatch_run_id=${run.id} and dispatch_fence=${run.fence}::bigint and status='pending'
    and dispatch_state='submitted' for update`;
  await resetLocalDispatches(tx, pending);
  const unknown = pending.filter((a) => dispatchState(a, false) === 'unknown').map((a) => a.id);
  if (unknown.length)
    await tx`update job_actions set status='unknown',error_code='dispatch_unconfirmed',finished_at=clock_timestamp()
    where id=any(${unknown}::uuid[])`;
}

/** What caused a run: everything that caused its deliveries, as deep as the deepest. */
export const causeOf = (rows: readonly { cause: string[]; cause_depth: number }[]) => ({
  cause: [...new Set(rows.flatMap((row) => row.cause))].sort(),
  depth: Math.max(0, ...rows.map((row) => row.cause_depth)),
});

/**
 * Adds to what caused a run under way: deliveries it took in, or the runs whose
 * work it carries on. The caller admitted the lease in this transaction.
 */
export async function addRunCause(
  tx: Tx,
  { workspaceId, runId }: JobLease,
  from: readonly { cause: string[]; cause_depth: number }[] | readonly (string | null)[],
) {
  const ids = from.filter((item) => typeof item === 'string');
  const rows = await tx<{ id: string; cause: string[]; cause_depth: number }[]>`
    select id,cause,cause_depth from job_runs where workspace_id=${workspaceId}
      and id=any(${[runId, ...ids]}::uuid[])`;
  const own = rows.find(({ id }) => id === runId);
  if (!own) throw staleLease();
  const given = from.filter((item) => item !== null && typeof item === 'object');
  const { cause, depth } = causeOf([...rows, ...given]);
  if (depth > own.cause_depth || cause.length > own.cause.length)
    await tx`update job_runs set cause=${tx.json(cause)},cause_depth=${depth}
      where workspace_id=${workspaceId} and id=${runId}`;
}

export async function closeQuestions(tx: Tx, jobId: string) {
  await tx`update job_questions set closed_at=clock_timestamp() where job_id=${jobId} and closed_at is null`;
}

/** Ends all that a job waits for: its questions, wake-ups and watches. */
export async function cancelWaits(tx: Tx, job: JobView) {
  await closeQuestions(tx, job.id);
  await tx`update job_wakeups set cancelled_at=clock_timestamp() where workspace_id=${job.workspace_id}
    and job_id=${job.id} and cancelled_at is null and fired_at is null`;
  await tx`update job_watches set cancelled_at=clock_timestamp() where workspace_id=${job.workspace_id}
    and job_id=${job.id} and cancelled_at is null and fired_at is null`;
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

/** Closes a live job and gives the state it has then. */
export async function closeJob(
  tx: Tx,
  job: JobView,
  state: 'done' | 'stopped' | 'expired',
  reason: string | null,
  outcome: string | null = null,
): Promise<JobState> {
  if (!isLiveJob(job.state)) return job.state;
  await fenceJobRun(tx, job, reason ?? state);
  await cancelWaits(tx, job);
  await tx`update job_actions set status='failed',error_code='job_closed_before_dispatch',finished_at=clock_timestamp()
    where job_id=${job.id} and status='pending' and dispatch_state='reserved'`;
  // A test ends done, or stopped with what kept it from an ending.
  if (job.handover && state === 'expired' && reason !== 'invalid_stop_rule')
    reason = 'model_budget';
  const ended = job.test && state === 'expired' ? 'stopped' : state;
  const needsMember =
    job.plan_kind === 'agent' &&
    !job.test &&
    state === 'expired' &&
    (reason === 'model_budget' || reason === 'invalid_stop_rule');
  await tx`update jobs set takeover_needed_at=case when ${needsMember} then clock_timestamp() end,state=${ended},state_reason=${reason},outcome=${outcome},ended_at=clock_timestamp(),
    timer_at=null,timer_reason=null,timer_generation=timer_generation+1,next_run_at=null,retry_after=null,
    failing_since=null where id=${job.id}`;
  return ended;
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

const MINUTE_MS = 60_000;

/**
 * How long a job waits after its nth failed run in a row. By itself it tries
 * again after 5 minutes, then twice as long each time, up to 6 hours. News, such
 * as a reply, brings that forward, but never sooner than 1 minute after the
 * failure, doubled up to 15, so a burst of messages is one try.
 */
export function failureBackoff(failed: number) {
  const doubled = 2 ** (Math.min(Math.max(failed, 1), 10) - 1);
  return {
    retryMs: Math.min(5 * doubled, 6 * 60) * MINUTE_MS,
    newsMs: Math.min(doubled, 15) * MINUTE_MS,
  };
}

/** How often a job without access looks whether it is back. A look is not a run. */
const ACCESS_CHECK_MS = 15 * MINUTE_MS;

/**
 * Leaves a live job with an error: what went wrong, since when, and when it
 * tries again. Its timer, its open question and its unhandled deliveries stay.
 */
export async function flagJob(
  tx: Tx,
  job: JobView,
  code: string,
  /** Without `retryAt` it waits for its next delivery. */
  next: { failures: number; retryAt: Date | null; newsAt: Date | null },
) {
  const [flagged] = await tx<{ state: JobState }[]>`update jobs set
    state=case when exists (select 1 from job_questions q where q.workspace_id=jobs.workspace_id
      and q.job_id=jobs.id and q.closed_at is null) then 'needs_you' else 'waiting' end,
    state_reason=${code},failing_since=coalesce(failing_since,clock_timestamp()),
    failure_streak=${next.failures},final_run_id=null,
    next_run_at=case when ${next.retryAt}::timestamptz is not null
      then least(${next.retryAt}::timestamptz,expires_at) end,retry_after=${next.newsAt}
    where id=${job.id} returning state`;
  if (!flagged) throw new Error('job disappeared while its error was saved');
  return flagged.state;
}

/** What a job without an error holds in the columns that carry one. */
export const noError = (tx: Tx) =>
  tx`failure_streak=0,retry_after=null,state_reason=null,failing_since=null`;

/** When a job with an error tries again: at its next try, or at its timer if that comes first. */
export const nextTry = (tx: Tx, job: Fragment) => tx`case when ${job}.state<>'running' then
  least(${job}.next_run_at,case when ${job}.timer_at is not null
    then greatest(${job}.retry_after,${job}.timer_at) end) end`;

/** Whether a delivery came that no run has claimed. */
export async function hasUnclaimedDelivery(tx: Tx, job: Pick<JobView, 'id' | 'workspace_id'>) {
  return !!(await unclaimedDelivery(tx, job));
}

/** The deliveries no run has claimed: whether all of them call a routine. Nothing if there are none. */
export async function unclaimedDelivery(tx: Tx, job: Pick<JobView, 'id' | 'workspace_id'>) {
  const [late] = await tx<{ routines: boolean | null }[]>`
    select bool_and(payload ? 'routine') as routines from job_inbox
    where workspace_id=${job.workspace_id} and job_id=${job.id}
      and handled_at is null and run_id is null`;
  return late && late.routines !== null ? { routines: late.routines } : undefined;
}

/** How long a chat waits after its latest message, and at most after its first unread one. */
const CHAT_PAUSE_SECONDS = 4;
export const CHAT_PAUSE_MAX_SECONDS = 15;

/** A message of a chat, by itself or in the `start` it caused. */
const chatMessage = (tx: Tx) => tx`i.payload->>'channel'='whatsapp'`;

/**
 * When the unread events of an assignment are due (agents-rebuild-step-3 §5.3).
 * People send several short messages, so a chat waits 4 seconds after the
 * latest and at most 15 after the first. Anything else is due at once, but does
 * not cut a pause short. A routine's turn, when its event is the oldest, is not
 * delayed. Null when nothing is unread. Never stored: always read from the inbox.
 */
const unreadDue = (tx: Tx, job: Fragment) => tx`(select case
    when count(*)=0 then null
    when ${job}.test is not null then clock_timestamp()
    when (array_agg(i.payload ? 'routine' order by i.seq))[1]
      or count(*) filter (where ${chatMessage(tx)})=0 then clock_timestamp()
    else least(max(i.received_at) filter (where ${chatMessage(tx)})+${CHAT_PAUSE_SECONDS}*interval '1 second',
      min(i.received_at) filter (where ${chatMessage(tx)})+${CHAT_PAUSE_MAX_SECONDS}*interval '1 second') end
  from job_inbox i where i.workspace_id=${job}.workspace_id and i.job_id=${job}.id
    and i.handled_at is null and i.run_id is null)`;

/**
 * Sets when an assignment next runs from what it has not read, and keeps the
 * deadline of a retry. The caller holds the job. Whether a run holds it now is
 * returned: that run's end sets the time again.
 */
export async function scheduleUnread(
  tx: Tx,
  { workspace_id, id }: Pick<JobView, 'workspace_id' | 'id'>,
) {
  const [row] = await tx<{ held: boolean }[]>`update jobs j set
      next_run_at=greatest(j.retry_after,${unreadDue(tx, tx`j`)})
    where j.workspace_id=${workspace_id} and j.id=${id}
    returning exists(select 1 from job_runs r where r.job_id=j.id and r.state='leased'
      and r.lease_until>clock_timestamp()) as held`;
  return !!row?.held;
}

/**
 * How long an assignment still waits for its person to finish writing, in
 * milliseconds, or null when a chat's pause is not what it waits for. The run of
 * a routine that is tried again waits for nobody.
 */
export async function chatPause(tx: Tx, workspaceId: string, jobId: string) {
  const [row] = await tx<{ ms: number | null }[]>`select
      ceil(extract(epoch from due.at-clock_timestamp())*1000)::int as ms
    from jobs j cross join lateral (select ${unreadDue(tx, tx`j`)} as at) due
    where j.workspace_id=${workspaceId} and j.id=${jobId}
      and j.state=any(${[...liveJobStates]}::text[])
      and due.at>clock_timestamp() and (j.retry_after is null or j.retry_after<=due.at)
      and not exists (select 1 from job_runs r where r.job_id=j.id
        and (r.state='leased' and r.lease_until>clock_timestamp()
          or r.state in ('leased','retry_due') and exists (select 1 from job_inbox held
            where held.run_id=r.id and held.payload ? 'routine')))`;
  return row?.ms ?? null;
}

/** Hands a run's deliveries back, in their order, for the next run to claim. */
export async function returnDeliveries(tx: Tx, run: Pick<JobRun, 'id'>) {
  await tx`update job_inbox set run_id=null where run_id=${run.id} and handled_at is null`;
}

/**
 * The job may not act now: its member left, its account is gone, or its plan
 * moved to a version that member has not agreed to. No run starts, but claims
 * keep looking, so it resumes once access is back or a new version fixes it.
 * A test, and a job in its last window, has nothing left to wait for.
 */
export async function loseAccess(
  tx: Tx,
  job: JobView,
  reason: 'job_authority_lost' | 'job_version_refused' = 'job_authority_lost',
): Promise<JobState> {
  if (job.test || job.final_due_at) return closeJob(tx, job, 'expired', reason);
  const run = await fenceJobRun(tx, job, reason);
  if (run) await returnDeliveries(tx, run);
  return flagJob(tx, job, reason, {
    failures: job.failure_streak,
    retryAt: new Date((await jobClock(tx)).getTime() + ACCESS_CHECK_MS),
    newsAt: null,
  });
}

/** Tries the jobs of these plans that have an error now: what they run on has changed. */
export async function wakeFailingJobs(tx: Tx, workspaceId: string, planIds: string[]) {
  await tx`update jobs set next_run_at=clock_timestamp(),retry_after=null
    where workspace_id=${workspaceId} and plan_id=any(${planIds}::uuid[])
      and failing_since is not null and state in ('waiting','needs_you')`;
}

/**
 * Whether a paused plan's job has work to run or discard once it resumes. A job
 * with an error is only between tries, so discarding held work leaves it alone.
 */
export const holdsWork = (tx: Tx, job: Fragment) => tx`(${job}.failing_since is null and (
  ${job}.next_run_at is not null or ${job}.timer_at<=clock_timestamp() or exists (
    select 1 from job_runs held where held.workspace_id=${job}.workspace_id
      and held.job_id=${job}.id and held.kind='run' and held.state='retry_due')))`;

/**
 * How many runs count toward a job's run limit: settled ones and the open one.
 * A failed run, or one that lost its access, spends nothing.
 */
export const runsUsed = (tx: Tx, jobId: string | Fragment) => tx`(select count(*)::int
  from job_runs used where used.job_id=${jobId} and used.kind='run' and used.state in ('leased','retry_due','settled'))`;

/** Whether its last day may still have a run: the first, or one more that reads a call. */
const lastDayLeft = (tx: Tx, jobId: string) => tx`(select count(*) from job_runs last
  where last.job_id=${jobId} and last.final_reason='time_limit')<2`;

/**
 * Starts an assignment's last day again after a call, for the run that reads it.
 * Once only, or one that calls again on its last day would never end.
 */
export async function restartLastDay(tx: Tx, job: JobView) {
  if (!job.final_due_at) return true;
  const restarted = await tx`update jobs set final_due_at=null,final_run_id=null
    where id=${job.id} and ${lastDayLeft(tx, job.id)} returning id`;
  return restarted.length > 0;
}

/**
 * Whether another run may start. The run that called somebody, or was going on
 * as they called, may have been the last. One more then reads what was said.
 */
export async function hasRunLeft(tx: Tx, job: JobView) {
  const [row] = await tx<{ left: boolean }[]>`select ${runsUsed(tx, job.id)}<${job.limits.maxRuns}
    +(${job.plan_kind === 'agent'} and exists(select 1 from job_inbox where workspace_id=${job.workspace_id} and job_id=${job.id}
      and kind='call' and handled_at is null and run_id is null))::int
    and ${lastDayLeft(tx, job.id)} as left`;
  return !!row?.left;
}

/**
 * Whether a call keeps an assignment open though a limit was reached: one that
 * goes on, or one that ended and that a run may still read. Asked, under the
 * job's lock, wherever the end of a last run would close it. Its last day then
 * starts again for the run that reads the call.
 */
export async function keptByCall(tx: Tx, job: JobView) {
  // Only an agent's: a job closes at its limits whatever came.
  if (job.plan_kind !== 'agent') return false;
  if (await isOnCall(tx, job.id)) return true;
  const [unread] = await tx`select 1 from job_inbox where workspace_id=${job.workspace_id}
    and job_id=${job.id} and kind='call' and handled_at is null and run_id is null limit 1`;
  return !!unread && (await hasRunLeft(tx, job)) && restartLastDay(tx, job);
}
