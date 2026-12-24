import { JOB_START_WINDOW_MINUTES, jobStartAtForInstant, jobStartDeadline } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { log } from '../log.js';
import { closeJob, isLiveJob } from './state.js';
import type { JobView } from './types.js';

export const startTimePassed = () =>
  new AppError(409, 'job_start_time_passed', 'That start time has passed. Review a new time.');

/** The reviewed `startAt` of a draft or job row, ready to spread; empty for an immediate start. */
export function startTiming(row: { start_at: Date | null; start_zone: string | null }) {
  return row.start_at && row.start_zone
    ? { startAt: jobStartAtForInstant(row.start_at, row.start_zone) }
    : {};
}

/** Whether a live job's first-lease window closed before any run. */
export function missedStart(job: Pick<JobView, 'state' | 'start_at' | 'runs_started'>, now: Date) {
  return (
    isLiveJob(job.state) &&
    job.start_at !== null &&
    job.runs_started === 0 &&
    jobStartDeadline(job.start_at) <= now
  );
}

export async function closeMissedStart(tx: Tx, job: JobView) {
  await closeJob(tx, job, 'expired', 'missed_start');
  log.info('job start expired', { reason: 'missed_start' });
}

/** The first-lease window as an interval. `retainer_jobs_due` repeats its length in a migration. */
export const startWindow = (tx: Tx) => tx`${JOB_START_WINDOW_MINUTES}*interval '1 minute'`;

/** Read-time projection for queries over jobs aliased as j, even before the sweep. */
export function jobStartStatus(tx: Tx) {
  return tx`case
    when j.start_at is null or j.runs_started<>0 then null
    when j.state_reason='missed_start' or (j.ended_at is null
      and now() >= j.start_at+${startWindow(tx)}) then 'missed_start'
    when j.ended_at is not null or j.failing_since is not null then null
    when now()<j.start_at then 'scheduled'
    else 'queued' end`;
}
