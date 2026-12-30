import type { Tx } from '../db/tx.js';
import { type JobView, liveJobStates } from '../job-runtime/types.js';
import { pendingWakeups } from '../job-runtime/wakeups.js';

/**
 * Every row a schedule has had. A changed `on` makes a new row, but a trigger
 * is its name: it keeps its standing assignment and what it worked on.
 */
export const scheduleIds = (
  tx: Tx,
  workspaceId: string,
  { plan_id: planId, name }: { plan_id: string; name: string },
) => tx`(select id::text from job_triggers where workspace_id=${workspaceId}
  and plan_id=${planId} and name=${name} and source_kind='schedule')`;

/**
 * The one live assignment that each tick of a schedule with `key: 'trigger'` wakes. One in its
 * last run takes no more: it would end without the tick, so the next assignment gets it.
 */
export async function standingAssignment(
  tx: Tx,
  workspaceId: string,
  trigger: { plan_id: string; name: string },
  lock = false,
) {
  const [job] = await tx<JobView[]>`select * from jobs where workspace_id=${workspaceId}
    and plan_id=${trigger.plan_id} and focus_record_id is null
    and input->>'triggerId' in ${scheduleIds(tx, workspaceId, trigger)}
    and state=any(${[...liveJobStates]}::text[])
    and expires_at>clock_timestamp() and final_run_id is null
    order by started_at limit 1 ${lock ? tx`for update` : tx``}`;
  return job;
}

export type ComingWake = {
  /** A pending wake-up, or a tick of the schedule that keeps this assignment. */
  kind: 'wakeup' | 'schedule';
  id: string;
  at: Date | null;
  reason: string;
  /** The routine it calls. Such a one does not wake the model. */
  routine: string | null;
};

/** What time will bring to an assignment: its own wake-ups, and the schedule it stands for. */
export async function comingWakes(tx: Tx, workspaceId: string, jobId: string) {
  const wakes = (await pendingWakeups(tx, workspaceId, jobId)).map(
    ({ id, at, reason, routine }): ComingWake => ({
      kind: 'wakeup',
      id,
      at,
      reason,
      routine: routine?.name ?? null,
    }),
  );
  const [schedule] = await tx<
    { id: string; plan_id: string; name: string; at: Date | null; routine: string | null }[]
  >`select t.id,t.plan_id,t.name,t.next_tick_at as at,t.action->'do'->>'routine' as routine
    from jobs j join job_triggers began on began.workspace_id=j.workspace_id
        and began.plan_id=j.plan_id and began.id::text=j.input->>'triggerId'
        and began.source_kind='schedule'
      join job_triggers t on t.workspace_id=j.workspace_id and t.plan_id=j.plan_id
        and t.name=began.name and t.source_kind='schedule' and t.status='enabled'
        and t.due_at<j.expires_at and t.action->>'key'='trigger'
    where j.workspace_id=${workspaceId} and j.id=${jobId} limit 1`;
  if (schedule && (await standingAssignment(tx, workspaceId, schedule))?.id === jobId)
    wakes.push({
      kind: 'schedule',
      id: schedule.id,
      at: schedule.at,
      reason: schedule.name,
      routine: schedule.routine,
    });
  return wakes;
}

/**
 * The routine that will still be called on an assignment: what comes calls it, its delivery
 * already waits, or its call waits for a step.
 */
export async function routineDue(tx: Tx, workspaceId: string, jobId: string, coming: ComingWake[]) {
  const next = coming.find((wake) => wake.routine)?.routine;
  if (next) return next;
  const [row] = await tx<{ name: string }[]>`
    select coalesce(payload->'routine'->>'name',payload->>'routine') as name from job_inbox
      where workspace_id=${workspaceId} and job_id=${jobId} and handled_at is null
        and run_id is null and payload ? 'routine'
    union all select operation from job_actions
      where workspace_id=${workspaceId} and job_id=${jobId} and kind='function'
        and request->'operation'->>'role'='routine' and status in ('pending','unknown') limit 1`;
  return row?.name;
}
