import type { AgentDefinition } from '@retainer/shared';
import { nextInZone } from '../assignment-runtime/cron.js';
import { type JobTest, type JobView, liveJobStates } from '../assignment-runtime/types.js';
import { pendingWakeups } from '../assignment-runtime/wakeups.js';
import type { Tx } from '../db/tx.js';

/**
 * Every row a schedule has had. A changed `on` makes a new row, but a trigger
 * is its name: it keeps its standing assignment and what it worked on.
 */
export const scheduleIds = (
  tx: Tx,
  workspaceId: string,
  { agent_id: planId, name }: { agent_id: string; name: string },
) => tx`(select id::text from agent_triggers where workspace_id=${workspaceId}
  and agent_id=${planId} and name=${name} and source_kind='schedule')`;

/**
 * The one live assignment that each tick of a schedule with `key: 'trigger'` wakes. One in its
 * last run takes no more: it would end without the tick, so the next assignment gets it.
 */
export async function standingAssignment(
  tx: Tx,
  workspaceId: string,
  trigger: { agent_id: string; name: string },
  lock = false,
) {
  const [job] = await tx<JobView[]>`select * from assignments where workspace_id=${workspaceId}
    and agent_id=${trigger.agent_id} and about_id is null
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
    { id: string; agent_id: string; name: string; at: Date | null; routine: string | null }[]
  >`select t.id,t.agent_id,t.name,t.next_tick_at as at,t.action->'do'->>'routine' as routine
    from assignments j join agent_triggers began on began.workspace_id=j.workspace_id
        and began.agent_id=j.agent_id and began.id::text=j.input->>'triggerId'
        and began.source_kind='schedule'
      join agent_triggers t on t.workspace_id=j.workspace_id and t.agent_id=j.agent_id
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
  const sampled = await sampledSchedule(tx, workspaceId, jobId);
  if (sampled) wakes.push(sampled);
  return wakes;
}

/**
 * The next tick a test's own assignment would stand for. It is read from the definition: a
 * draft has no trigger rows, and a paused agent's do not tick.
 */
async function sampledSchedule(
  tx: Tx,
  workspaceId: string,
  jobId: string,
): Promise<ComingWake | undefined> {
  const [test] = await tx<
    { name: string; definition: AgentDefinition; zone: string; now: Date; expires_at: Date }[]
  >`select j.test->>'trigger' as name,v.definition,coalesce(w.settings->>'timeZone','UTC') as zone,
      clock_timestamp() as now,j.expires_at
    from assignments j join agent_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
      join workspaces w on w.id=j.workspace_id
    where j.workspace_id=${workspaceId} and j.id=${jobId} and j.test->>'trigger' is not null`;
  const trigger = test?.definition.triggers?.find(({ name }) => name === test.name);
  if (!test || trigger?.on.kind !== 'schedule' || trigger.key !== 'trigger') return;
  const at = nextInZone(trigger.on.cron, test.now, test.zone);
  if (!at || at >= test.expires_at) return;
  return {
    kind: 'schedule',
    id: test.name,
    at,
    reason: test.name,
    routine: 'routine' in trigger.do ? trigger.do.routine : null,
  };
}

/**
 * The routine that will still be called on an assignment: what comes calls it, its delivery
 * already waits, or its call waits for a step.
 */
export async function routineDue(tx: Tx, workspaceId: string, jobId: string, coming: ComingWake[]) {
  const next = coming.find((wake) => wake.routine)?.routine;
  if (next) return next;
  const [row] = await tx<{ name: string }[]>`
    select coalesce(payload->'routine'->>'name',payload->>'routine') as name from assignment_inbox
      where workspace_id=${workspaceId} and assignment_id=${jobId} and handled_at is null
        and run_id is null and payload ? 'routine'
    union all select operation from assignment_actions
      where workspace_id=${workspaceId} and assignment_id=${jobId} and kind='function'
        and request->'operation'->>'role'='routine' and status in ('pending','unknown') limit 1`;
  return row?.name;
}

/** Whether a test was given an email, made up or real: whoever wrote it may write again. */
export const answersEmail = (test: JobTest | undefined) =>
  (test?.sample.incoming as { channel?: string } | undefined)?.channel === 'email';

/** Whether a send that a test held is one that its receiver could have answered. */
export const heldForReply = (tx: Tx) =>
  tx`held and (kind='whatsapp' or tool in ('email_send','email_reply'))`;
