import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { routeJobDelivery } from './delivery.js';
import type { AssignmentLease, JobView } from './types.js';

export type AssignmentWakeup = {
  id: string;
  assignment_id: string;
  at: Date;
  reason: string;
  /**
   * The routine call that asked for it, in what it returned or in a step. It
   * calls that routine again, and does not reach the model.
   */
  routine: { name: string; callId: string } | null;
};

/** The columns of `AssignmentWakeup`, for `assignment_wakeups w`. */
const wakeupColumns = (tx: Tx) => tx`w.id,w.assignment_id,w.at,w.reason,
  (select jsonb_build_object('name',a.operation,'callId',a.id) from assignment_actions asked
    join assignment_actions a on a.workspace_id=asked.workspace_id
      and a.id=coalesce(asked.parent_id,asked.id)
    where asked.workspace_id=w.workspace_id and asked.id=w.action_id
      and a.request->'operation'->>'role'='routine') as routine`;

/**
 * `assignments.timer_at` is derived for an assignment: its earliest pending wake-up.
 * The worker's scan and its index read that column, as they do for a job's timer. A test's
 * wake-ups never come due, so it has none.
 */
export async function syncTimer(tx: Tx, workspaceId: string, jobId: string) {
  await tx`update assignments j set timer_at=next.at,timer_reason=next.reason,
      timer_generation=timer_generation+1
    from (select (select w.at from assignment_wakeups w where w.workspace_id=${workspaceId}
        and w.assignment_id=${jobId} and w.cancelled_at is null and w.fired_at is null
        order by w.at,w.id limit 1) as at,
      (select w.reason from assignment_wakeups w where w.workspace_id=${workspaceId}
        and w.assignment_id=${jobId} and w.cancelled_at is null and w.fired_at is null
        order by w.at,w.id limit 1) as reason) next
    where j.workspace_id=${workspaceId} and j.id=${jobId} and j.ended_at is null and j.test is null
      and (j.timer_at is distinct from next.at or j.timer_reason is distinct from next.reason)`;
}

export function pendingWakeups(tx: Tx, workspaceId: string, jobId: string) {
  return tx<AssignmentWakeup[]>`select ${wakeupColumns(tx)} from assignment_wakeups w
    where workspace_id=${workspaceId} and assignment_id=${jobId} and cancelled_at is null
      and fired_at is null order by at,id`;
}

/**
 * Sets a wake-up for the assignment of a lease. The caller admitted the lease
 * in this transaction, so the job row is locked. The same call asked again gets
 * the wake-up it set the first time.
 */
export async function setWakeup(
  tx: Tx,
  lease: AssignmentLease,
  input: { at: Date; reason: string; actionId: string },
): Promise<{ id: string; at: Date }> {
  const [job] = await tx<{ expires_at: Date; now: Date }[]>`select expires_at,
    clock_timestamp() as now from assignments where workspace_id=${lease.workspaceId} and id=${lease.jobId}`;
  if (!job) throw new Error('missing job for a wake-up');
  // Also one that fired since, or whose time could not be asked for any more.
  const [prior] = await tx<{ id: string; at: Date }[]>`select id,at from assignment_wakeups
    where workspace_id=${lease.workspaceId} and action_id=${input.actionId}`;
  if (prior) return prior;
  if (
    !Number.isFinite(input.at.getTime()) ||
    // A few seconds of slack: `inMinutes: 1` was added to an earlier reading of the clock.
    input.at.getTime() < job.now.getTime() + 55_000 ||
    input.at > job.expires_at
  )
    throw new AppError(
      422,
      'invalid_input',
      'A wake-up must be at least one minute away and before the assignment expires.',
      {
        earliest: new Date(job.now.getTime() + 60_000).toISOString(),
        latest: job.expires_at.toISOString(),
      },
    );
  const [made] = await tx<{ id: string; at: Date }[]>`
    insert into assignment_wakeups(workspace_id,assignment_id,at,reason,action_id)
    values(${lease.workspaceId},${lease.jobId},${input.at},${input.reason},${input.actionId})
    returning id,at`;
  if (!made) throw new Error('wake-up insert returned no row');
  await syncTimer(tx, lease.workspaceId, lease.jobId);
  return made;
}

/** Cancels a pending wake-up. False when it already fired, was cancelled or is not this job's. */
export async function cancelWakeup(tx: Tx, workspaceId: string, jobId: string, id: string) {
  const [row] = await tx`update assignment_wakeups set cancelled_at=clock_timestamp()
    where workspace_id=${workspaceId} and assignment_id=${jobId} and id=${id}
      and cancelled_at is null and fired_at is null returning id`;
  if (row) await syncTimer(tx, workspaceId, jobId);
  return !!row;
}

/**
 * Delivers every wake-up that has come due. The receipt is keyed by the
 * wake-up's row, so a second look at the same row appends nothing.
 */
export async function fireDueWakeups(tx: Tx, job: JobView, now: Date) {
  const due = await tx<AssignmentWakeup[]>`
    update assignment_wakeups w set fired_at=${now}
    where workspace_id=${job.workspace_id} and assignment_id=${job.id} and cancelled_at is null
      and fired_at is null and at<=${now} returning ${wakeupColumns(tx)}`;
  for (const wakeup of due.sort((a, b) => a.at.getTime() - b.at.getTime()))
    await routeJobDelivery(tx, job.workspace_id, {
      planId: job.agent_id,
      sourceKind: 'wakeup',
      sourceScope: job.id,
      sourceId: wakeup.id,
      kind: 'wakeup',
      payload: {
        wakeupId: wakeup.id,
        reason: wakeup.reason,
        at: wakeup.at.toISOString(),
        ...(wakeup.routine && { routine: wakeup.routine }),
      },
      jobIds: [job.id],
    });
  await syncTimer(tx, job.workspace_id, job.id);
  return due.length;
}
