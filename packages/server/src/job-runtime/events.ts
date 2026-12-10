import type { Tx } from '../db/tx.js';
import { requestHash } from '../idempotency.js';
import {
  causeLoops,
  findReceipt,
  lockPlanRouting,
  routeJobDelivery,
  saveReceipt,
} from './delivery.js';
import { liveJobStates } from './types.js';

/** Merged records are followed to their survivor at most this many hops. */
const MERGE_HOPS = 16;

type EventRoute = {
  planId: string;
  source: { sourceKind: 'record_event' | 'gmail'; sourceScope: string; sourceId: string };
  eventId: string;
  objectTypeId: string;
  /** The event's participants and the records it is about. */
  linkedRecordIds: readonly string[];
  cause?: readonly string[];
  causeDepth?: number;
  /** The change-feed position of the event, so a start trigger enabled later skips it. */
  position?: string;
};

type StartTrigger = {
  id: string;
  version_id: string;
  focus_type: string;
};

/**
 * Routes one new message or event to one plan (jobs-upgrade §8.2). A live
 * job of the plan on a linked record gets an event delivery. With none, an
 * enabled start trigger on this event type captures one occurrence per
 * linked record of its focus object; the start path then checks the filter
 * and the stop rule against the record as it is, and starts the job.
 */
export async function routeJobEvent(tx: Tx, workspaceId: string, route: EventRoute) {
  await lockPlanRouting(tx, workspaceId, route.planId);
  const linked = [...new Set(route.linkedRecordIds)];
  const focus = await tx<{ id: string; object_type_id: string }[]>`
    with recursive focus as (
      select id,merged_into_id,deleted_at,object_type_id,0 as hops from records where workspace_id=${workspaceId}
        and id=any(${linked}::uuid[]) and private_to_user is null
      union all
      select r.id,r.merged_into_id,r.deleted_at,r.object_type_id,focus.hops+1 from focus
      join records r on r.workspace_id=${workspaceId} and r.id=focus.merged_into_id
      where focus.hops<${MERGE_HOPS} and r.private_to_user is null
    )
    select distinct id,object_type_id from focus where merged_into_id is null and deleted_at is null
    order by id`;
  const ids = focus.map((row) => row.id);
  // Locked, so a job finishing now is either seen ended or sees this delivery.
  const recipients = await tx<{ id: string }[]>`
    select id from jobs where workspace_id=${workspaceId} and plan_id=${route.planId}
      and focus_record_id=any(${ids}::uuid[]) and state=any(${[...liveJobStates]}::text[])
    order by id for update`;
  const delivery = {
    ...route.source,
    planId: route.planId,
    kind: 'event' as const,
    payload: { recordId: route.eventId },
    jobIds: recipients.map(({ id }) => id),
    cause: route.cause ?? [],
    causeDepth: route.causeDepth ?? 0,
  };
  const ownCause = causeLoops(route.planId, route.cause, route.causeDepth);
  // Every enabled start trigger counts: each linked record is captured once,
  // with every trigger on its object, and the start path tries them in turn.
  const triggers =
    recipients.length || ownCause
      ? []
      : await tx<StartTrigger[]>`
        select t.id,v.id as version_id,t.source_spec->'focus'->>'objectTypeId' as focus_type
        from job_triggers t join job_plans p on p.workspace_id=t.workspace_id and p.id=t.plan_id
        join job_plan_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
        where t.workspace_id=${workspaceId} and t.plan_id=${route.planId} and t.status='enabled'
          and t.source_kind='record_event' and t.mode='start'
          and t.source_spec->>'objectTypeId'=${route.objectTypeId}
          and (${route.position ?? null}::bigint is null or coalesce(t.after_position,0)<${route.position ?? null}::bigint)
          and p.status in ('active','paused') and v.approved_at is not null and v.withdrawn_at is null
        order by t.id`;
  const starts = focus.flatMap((record) => {
    const eligible = triggers.filter((candidate) => candidate.focus_type === record.object_type_id);
    const [first] = eligible;
    return first ? [{ record, first, eligible }] : [];
  });
  if (!starts.length) return routeJobDelivery(tx, workspaceId, delivery);
  const hash = requestHash({ kind: delivery.kind, payload: delivery.payload });
  const prior = await findReceipt(tx, workspaceId, delivery, hash);
  if (prior) return prior;
  for (const { record, first, eligible } of starts)
    await tx`insert into job_trigger_occurrences(workspace_id,plan_id,version_id,trigger_id,trigger_ids,
        focus_record_id,key_mode,event_id,cause,cause_depth)
      values(${workspaceId},${route.planId},${first.version_id},${first.id},
        ${eligible.map(({ id }) => id)}::uuid[],${record.id},'record',
        ${route.eventId},${tx.json([...delivery.cause])},${delivery.causeDepth})`;
  return saveReceipt(tx, workspaceId, delivery, hash, 'started');
}
