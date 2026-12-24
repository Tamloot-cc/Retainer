import type { AutomationChannel, VoiceAgentDefinition } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';
import { requestHash } from '../idempotency.js';

export type VoiceEditTarget = {
  id: string;
  expectedVersionId: string | null;
  expectedImpact?: string;
};

/** A review made against an older Voice, or older uses of it, cannot go live. */
export async function requireVoiceImpact(
  tx: Tx,
  workspaceId: string,
  id: string,
  expected: string | null | undefined,
) {
  if (expected && (await voiceAutomationImpact(tx, workspaceId, id)).revision !== expected)
    throw new AppError(
      409,
      'voice_uses_changed',
      'Read the Voice and its current uses before preparing another review.',
    );
}

export async function voiceAutomationImpact(tx: Tx, workspaceId: string, id: string) {
  const [voice] = await tx<
    {
      name: string;
      active_version_id: string | null;
      pause_reason: string | null;
      channels_off: AutomationChannel[];
      definition: VoiceAgentDefinition | null;
      stamp: string;
    }[]
  >`select a.name,a.active_version_id,a.pause_reason,a.channels_off,v.definition,a.updated_at::text as stamp from voice_agents a
    left join voice_agent_versions v on v.workspace_id=a.workspace_id and v.id=a.active_version_id
    where a.workspace_id=${workspaceId} and a.id=${id}`;
  if (!voice) throw notFound('voice automation');
  const lines = await tx<
    {
      id: string;
      numberId: string | null;
      number: string | null;
      provider: string | null;
      slug: string | null;
    }[]
  >`select l.id,l.number_id as "numberId",n.number,n.provider,l.slug from voice_agent_lines l
    left join customer_numbers n on n.workspace_id=l.workspace_id and n.id=l.number_id
    where l.workspace_id=${workspaceId} and l.agent_id=${id} and l.detached_at is null
      and n.unassigned_at is null order by l.id`;
  const bindings = await tx<
    {
      planId: string;
      lineId: string;
      triggerId: string;
      status: string;
    }[]
  >`select plan_id as "planId",source_spec->>'lineId' as "lineId",t.id as "triggerId",t.status
    from job_triggers t join job_plans p on p.workspace_id=t.workspace_id and p.id=t.plan_id
    where t.workspace_id=${workspaceId} and t.source_kind='inbound_call'
      and t.source_spec->>'agentId'=${id} and t.status<>'disabled' and p.status<>'archived'
    order by (t.status='enabled') desc,t.created_at desc,t.id`;
  const [outbound] = await tx<
    { digest: string; count: number }[]
  >`select coalesce(string_agg(p.id::text||':'||v.id::text,',' order by p.id),'') as digest,count(*)::int as count
    from job_plans p join job_plan_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
    where p.workspace_id=${workspaceId} and p.status in ('active','paused')
      and v.grant_ceiling->'calls'->>'agentId'=${id}`;
  const [schema] = await tx<
    { schema_version: number }[]
  >`select schema_version from workspaces where id=${workspaceId}`;
  return {
    ...voice,
    lines,
    bindings,
    outbound: outbound?.digest ?? '',
    outboundCount: outbound?.count ?? 0,
    revision: requestHash([
      voice.active_version_id,
      voice.pause_reason,
      voice.stamp,
      lines,
      bindings,
      outbound?.digest,
      schema,
    ]),
  };
}
