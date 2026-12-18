import type { AutomationRoutingRule, JobEditRouting } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { requestHash } from '../idempotency.js';

export type RoutingReview = {
  digest: string;
  kind: JobEditRouting['kind'];
  pending?: 'drain' | 'discard';
};

export async function currentRouting(tx: Tx, workspaceId: string, planId: string) {
  const triggers = await tx<
    AutomationRoutingRule[]
  >`select t.id,t.status,t.mode,t.source_spec as source,t.key_mode as "keyMode",
      t.blocked_code as "blockedCode",t.after_position::text as "afterPosition",
      to_char(t.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cutoff,
      a.active_version_id as "voiceVersionId",
      case when t.source_kind='inbound_call' then coalesce(l.detached_at is null
        and n.unassigned_at is null and n.provider='twilio',false) else null end as "lineAssigned"
    from job_triggers t
    left join voice_agent_lines l on l.workspace_id=t.workspace_id and l.id::text=t.source_spec->>'lineId'
      and l.agent_id::text=t.source_spec->>'agentId'
    left join voice_agents a on a.workspace_id=l.workspace_id and a.id=l.agent_id
    left join customer_numbers n on n.workspace_id=l.workspace_id and n.id=l.number_id
    where t.workspace_id=${workspaceId} and t.plan_id=${planId} and t.status<>'disabled'
    order by t.id`;
  const [plan] = await tx<{ status: string; feed_error: string | null; schema_version: number }[]>`
    select p.status,p.feed_error,w.schema_version from job_plans p
    join workspaces w on w.id=p.workspace_id where p.workspace_id=${workspaceId} and p.id=${planId}`;
  return { triggers, digest: requestHash({ plan, triggers }) };
}

export const staleRouting = () =>
  new AppError(409, 'job_routing_changed', 'Read the current rule and prepare a fresh review.');

export async function routingWork(tx: Tx, workspaceId: string, planId: string, triggerId?: string) {
  const [row] = await tx<
    { captured: number; sweeps: number; lateCalls: number; unread: boolean }[]
  >`
    select
      (select count(*)::int from job_trigger_occurrences o
        where o.workspace_id=p.workspace_id and o.plan_id=p.id and o.routed_at is null
          and (${triggerId ?? null}::uuid is null or o.trigger_id=${triggerId ?? null})) as captured,
      (select count(*)::int from job_sweeps s
        where s.workspace_id=p.workspace_id and s.plan_id=p.id and s.finished_at is null
          and (${triggerId ?? null}::uuid is null or s.trigger_id=${triggerId ?? null})) as sweeps,
      (select count(*)::int from customer_conversations c join job_triggers t
        on t.workspace_id=c.workspace_id and t.plan_id=p.id and t.source_kind='inbound_call' and t.status='enabled'
          and t.source_spec->>'lineId'=c.line_id::text and t.source_spec->>'agentId'=c.agent_id::text
        where c.workspace_id=p.workspace_id and c.created_at>t.created_at and c.preview_by is null
          and (${triggerId ?? null}::uuid is null or t.id=${triggerId ?? null})
          and c.direction='inbound' and c.channel='voice' and not c.settled_for_jobs
          and (c.status in ('waiting','ringing','open') or
            (c.status='ended' and c.event_id is null and c.outcome='answered'))) as "lateCalls",
      exists(select 1 from record_changes c
        join job_triggers t on t.workspace_id=c.workspace_id and t.plan_id=p.id
          and t.status='enabled' and t.source_kind in ('inbound_call','record_event')
          and c.object_type_id::text=t.source_spec->>'objectTypeId'
          and c.position>t.after_position
        where c.workspace_id=p.workspace_id and c.position>p.feed_position and c.operation='create'
          and (${triggerId ?? null}::uuid is null or t.id=${triggerId ?? null})
          and (t.source_kind='record_event' or exists(select 1 from customer_conversations v
            where v.workspace_id=c.workspace_id and v.event_id=c.record_id and v.outcome='answered'
            and v.line_id::text=t.source_spec->>'lineId' and v.created_at>t.created_at))) as unread
    from job_plans p where p.workspace_id=${workspaceId} and p.id=${planId}`;
  return row ?? { captured: 0, sweeps: 0, lateCalls: 0, unread: false };
}
