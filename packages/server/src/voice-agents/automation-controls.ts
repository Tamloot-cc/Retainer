import type { Tx } from '../db/tx.js';
import { requestHash } from '../idempotency.js';
import { liveJobStates } from '../job-runtime/types.js';
import { voiceAutomationImpact } from './automation-impact.js';
import { loadAgent } from './service.js';

export async function voiceControlImpact(tx: Tx, workspace: string, id: string, owner: string) {
  // Ingress and outbound reservations lock this row before inserting conversations.
  await loadAgent(tx, id, true);
  const voice = await voiceAutomationImpact(tx, workspace, id);
  const plans = await tx<
    {
      id: string;
      version_id: string;
      owner_user_id: string | null;
      current: boolean;
      own: boolean;
      live: boolean;
    }[]
  >`
    select p.id,v.id as version_id,p.owner_user_id,p.agent_id is not distinct from ${id}::uuid as own,
      (p.active_version_id is not distinct from v.id and p.status in ('active','paused')
        and v.withdrawn_at is null) as current,
      exists(select 1 from jobs j where j.workspace_id=v.workspace_id and j.plan_id=p.id
        and j.state=any(${[...liveJobStates]}::text[]) and
          (j.authority->'calls'->>'agentId'=${id} or j.version_id=v.id)) as live
    from job_plan_versions v join job_plans p on p.workspace_id=v.workspace_id and p.id=v.plan_id
    where v.workspace_id=${workspace} and (v.grant_ceiling->'calls'->>'agentId'=${id} or p.agent_id=${id}::uuid)
    order by p.id,v.id`;
  const [references] = await tx<
    {
      conversations: number;
      active: number;
      unsettled: number;
      triggerRefs: number;
      retainedLines: number;
      whatsapp: boolean;
      versions: string[];
      proposals: string[];
      drafts: string[];
    }[]
  >`
    select
      (select count(*) from customer_conversations where workspace_id=${workspace} and agent_id=${id})::int as conversations,
      (select count(*) from customer_conversations where workspace_id=${workspace} and agent_id=${id}
        and status in ('waiting','ringing','open'))::int as active,
      (select count(*) from customer_action_calls a join customer_conversations c
        on a.workspace_id=c.workspace_id and c.id=a.conversation_id
        where c.workspace_id=${workspace} and c.agent_id=${id}
          and a.result is null)::int as unsettled,
      ((select count(*) from job_triggers where workspace_id=${workspace} and source_spec->>'agentId'=${id})
       + (select count(*) from job_drafts d cross join lateral jsonb_array_elements(d.proposed_triggers) s
          where d.workspace_id=${workspace} and s->'source'->>'agentId'=${id}))::int as "triggerRefs",
      (select count(*) from voice_agent_lines where workspace_id=${workspace} and agent_id=${id})::int as "retainedLines",
      exists(select 1 from voice_agent_lines l join customer_numbers n
        on n.workspace_id=l.workspace_id and n.id=l.number_id
        where l.workspace_id=${workspace} and l.agent_id=${id} and l.detached_at is null
          and n.unassigned_at is null and n.whatsapp) as whatsapp,
      array(select id from voice_agent_versions where workspace_id=${workspace} and agent_id=${id} order by id) as versions,
      array(select id from voice_agent_proposals where workspace_id=${workspace} and agent_id=${id} order by id) as proposals,
      array(select id from feature_build_drafts d where d.workspace_id=${workspace} and d.feature='voice_agent'
        and (d.target->>'id'=${id} or d.receipt->>'savedId'=${id}) order by id) as drafts`;
  if (!references) throw new Error('Voice impact query returned no row');
  const dependent = plans.filter((p) => !p.own && (p.current || p.live));
  const hidden = (entries: readonly (typeof plans)[number][]) =>
    entries.some((p) => p.owner_user_id && p.owner_user_id !== owner);
  const inventory = {
    versions: references.versions.length,
    proposals: references.proposals.length,
    drafts: references.drafts.length,
    detachedLines: references.retainedLines - voice.lines.length,
  };
  return {
    voice,
    dependent: dependent.length > 0,
    hiddenImpact: hidden(dependent),
    hiddenHistory: hidden(plans),
    references,
    hasPlanHistory: plans.length > 0 || references.triggerRefs > 0,
    revision: requestHash([voice.revision, dependent, references.whatsapp]),
    inventory,
    inventoryDigest: requestHash(references),
  };
}
