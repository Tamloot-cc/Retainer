import { JOB_START_WINDOW_MINUTES, jobStartDeadline } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { log } from '../log.js';
import { closeJob, isLiveJob } from './state.js';
import type { JobView } from './types.js';

export const startTimePassed = () =>
  new AppError(409, 'job_start_time_passed', 'That start time has passed. Review a new time.');

export function missedStart(job: JobView, now: Date) {
  return job.start_at && job.runs_started === 0 && jobStartDeadline(job.start_at) <= now;
}

export async function closeMissedStart(tx: Tx, job: JobView) {
  await closeJob(tx, job, 'expired', 'missed_start');
  log.info('job start expired', { reason: 'missed_start' });
}

/** Read-time projection for queries over jobs aliased as j, even before the sweep. */
export function jobStartStatus(tx: Tx) {
  return tx`case
    when j.start_at is null or j.runs_started<>0 then null
    when j.state_reason='missed_start' or (j.ended_at is null
      and now() >= j.start_at + ${JOB_START_WINDOW_MINUTES} * interval '1 minute') then 'missed_start'
    when j.ended_at is not null or j.state='stuck' then null
    when now()<j.start_at then 'scheduled'
    else 'queued' end`;
}

export function canCloseMissedStart(job: JobView, now: Date) {
  return isLiveJob(job.state) && missedStart(job, now);
}
