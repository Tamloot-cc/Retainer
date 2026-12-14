import type { Tx } from '../db/tx.js';
import { requestHash } from '../idempotency.js';
import { log } from '../log.js';
import { getSchema } from '../schema/compiled.js';
import { readWorkspaceBindings } from '../schema/workspace-bindings.js';
import { causeLoops, findReceipt, saveReceipt } from './delivery.js';
import type { TriggerSource } from './types.js';

export type InboundCallSource = Extract<TriggerSource, { kind: 'inbound_call' }>;

export function inboundSource(triggers: readonly { source: TriggerSource }[] = []) {
  for (const { source } of triggers) if (source.kind === 'inbound_call') return source;
}

export async function inboundLineProblem(
  tx: Tx,
  workspaceId: string,
  source: InboundCallSource,
  exactVersion = false,
) {
  const [line] = await tx<
    { version_id: string | null; event: string | null; invalid: boolean }[]
  >`select a.active_version_id as version_id,v.definition->>'event' as event,
    (v.definition->'voice' is null or a.pause_reason='schema_changed') as invalid
    from voice_agent_lines l join customer_numbers n
      on n.workspace_id=l.workspace_id and n.id=l.number_id
    join voice_agents a on a.workspace_id=l.workspace_id and a.id=l.agent_id
    left join voice_agent_versions v on v.workspace_id=a.workspace_id and v.id=a.active_version_id
    where l.workspace_id=${workspaceId} and l.id=${source.lineId} and l.agent_id=${source.agentId}
      and l.detached_at is null and n.unassigned_at is null and n.provider='twilio'`;
  if (!line) return 'line_detached';
  if (!line.version_id || !line.event || line.invalid) return 'voice_changed';
  if (exactVersion && line.version_id !== source.voiceVersionId) return 'voice_changed';
  const schema = await getSchema(tx, workspaceId);
  const event = schema.objectsById.get(line.event) ?? schema.objectsByUniversalId.get(line.event);
  const bindings = await readWorkspaceBindings(tx, workspaceId);
  if (
    !event?.isEvent ||
    event.state.status !== 'active' ||
    !schema.visibleObjectIds.includes(event.id)
  )
    return 'schema_changed';
  if (event.id !== source.objectTypeId) return 'voice_changed';
  if (
    bindings?.contact.object !== source.focus.objectTypeId ||
    !schema.visibleObjectIds.includes(source.focus.objectTypeId)
  )
    return 'schema_changed';
}

export async function blockInboundTrigger(tx: Tx, workspaceId: string, id: string, reason: string) {
  await tx`update job_triggers set status='blocked',blocked_code=${reason},updated_at=clock_timestamp()
    where workspace_id=${workspaceId} and id=${id} and status='enabled'`;
}

type InboundEvent = { record_id: string; cause: string[]; cause_depth: number; position: string };

async function inboundFocus(
  tx: Tx,
  workspaceId: string,
  triggerId: string,
  source: InboundCallSource,
  eventId: string,
) {
  const [event] = await tx<
    { eligible: boolean; in_time: boolean; settled: boolean; focus: string | null }[]
  >`select
      coalesce(c.preview_by is null and c.direction='inbound' and c.channel='voice'
        and c.outcome='answered' and e.channel='voice_agent' and r.deleted_at is null
        and r.private_to_user is null and r.object_type_id=${source.objectTypeId},false) as eligible,
      c.created_at>t.created_at as in_time, c.settled_for_jobs as settled,
      (select (array_agg(contact.id))[1] from event_links l
        left join records original on original.workspace_id=l.workspace_id and original.id=l.record_id
          and original.private_to_user is null
        left join records contact on contact.workspace_id=original.workspace_id
          and contact.id=coalesce(original.merged_into_id,original.id) and contact.deleted_at is null
          and contact.private_to_user is null and contact.object_type_id=${source.focus.objectTypeId}
        where l.workspace_id=c.workspace_id and l.event_id=c.event_id and l.link='participant'
          and l.role='customer'
        having count(*)=1 and bool_and(l.id=c.customer_participant_link_id and l.private_to_user is null)
      ) as focus
    from customer_conversations c
    join job_triggers t on t.workspace_id=c.workspace_id and t.id=${triggerId}
    join event_records e on e.workspace_id=c.workspace_id and e.record_id=c.event_id
    join records r on r.workspace_id=e.workspace_id and r.id=e.record_id
    where c.workspace_id=${workspaceId} and c.event_id=${eventId}
      and c.agent_id=${source.agentId} and c.line_id=${source.lineId}`;
  if (event?.settled) return { reason: 'settled_for_jobs' } as const;
  if (!event?.eligible) return { reason: 'ineligible_call' } as const;
  if (!event.in_time) return { reason: 'call_before_enablement' } as const;
  if (!event.focus) return { reason: 'customer_unresolved' } as const;
  return { focus: event.focus } as const;
}

export async function ignoredInboundCall(
  tx: Tx,
  workspaceId: string,
  key: Parameters<typeof saveReceipt>[2],
  hash: string,
  reason: string,
) {
  await saveReceipt(tx, workspaceId, key, hash, 'ignored', null, null, null, reason);
  log.info('inbound follow-up skipped', { reason });
}

export type InboundTrigger = { id: string; source_spec: InboundCallSource };

export async function captureInboundCall(
  tx: Tx,
  workspaceId: string,
  planId: string,
  versionId: string,
  trigger: InboundTrigger,
  event: InboundEvent,
) {
  const key = {
    planId,
    sourceKind: 'inbound_call',
    sourceScope: 'record_changes',
    sourceId: event.position,
  };
  const hash = requestHash({ eventId: event.record_id });
  if (await findReceipt(tx, workspaceId, key, hash)) return;
  if (causeLoops(planId, event.cause, event.cause_depth))
    return ignoredInboundCall(tx, workspaceId, key, hash, 'cause_loop');
  const result = await inboundFocus(
    tx,
    workspaceId,
    trigger.id,
    trigger.source_spec,
    event.record_id,
  );
  if (result.reason) return ignoredInboundCall(tx, workspaceId, key, hash, result.reason);
  await tx`insert into job_trigger_occurrences(workspace_id,plan_id,version_id,trigger_id,
    focus_record_id,key_mode,event_id,cause,cause_depth)
    values(${workspaceId},${planId},${versionId},${trigger.id},${result.focus},
      'record',${event.record_id},${tx.json(event.cause)},${event.cause_depth})`;
  await saveReceipt(tx, workspaceId, key, hash, 'started');
}

export async function inboundDispatchProblem(
  tx: Tx,
  workspaceId: string,
  trigger: InboundTrigger,
  eventId: string | null | undefined,
  focus: string | null,
) {
  const source = trigger.source_spec;
  const invalid = await inboundLineProblem(tx, workspaceId, source);
  if (invalid) {
    await blockInboundTrigger(tx, workspaceId, trigger.id, invalid);
    return invalid;
  }
  if (!eventId) return 'ineligible_call';
  const result = await inboundFocus(tx, workspaceId, trigger.id, source, eventId);
  return result.reason ?? (result.focus !== focus ? 'customer_changed' : undefined);
}
