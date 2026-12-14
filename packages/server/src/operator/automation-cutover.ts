import { z } from 'zod';
import { eraseAgentContent } from '../agent-runtime/erasure.js';
import type { Sql } from '../db/client.js';
import { inWorkspace } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';
import { lockJobConfiguration, lockPlanRouting } from '../job-runtime/delivery.js';
import { closeJob } from '../job-runtime/state.js';
import type { JobView } from '../job-runtime/types.js';
import { purgeJobPlanInTransaction } from '../jobs/purge.js';
import { lockPhoneIngress } from '../voice-agent-runtime/phone-lock.js';
import { OPERATOR } from './actor.js';

export const cutoverInventory = z.strictObject({
  workspaceId: z.uuid(),
  planIds: z.array(z.uuid()),
  voiceIds: z.array(z.uuid()),
  chatIds: z.array(z.uuid()),
  voiceDraftIds: z.array(z.uuid()),
});

/** One-time maintenance command. Stop admissions, workers and consumers before using it. */
export function resetTestAutomations(
  sql: Sql,
  inventory: z.infer<typeof cutoverInventory>,
  confirmWorkspace?: string,
) {
  const { workspaceId } = inventory;
  const planIds = [...new Set(inventory.planIds)].sort();
  const voiceIds = [...new Set(inventory.voiceIds)].sort();
  const chatIds = [...new Set(inventory.chatIds)].sort();
  const draftIds = [...new Set(inventory.voiceDraftIds)].sort();
  return inWorkspace(sql, workspaceId, async (tx) => {
    await lockJobConfiguration(tx, workspaceId, true);
    await lockPhoneIngress(tx);
    const [workspace] = await tx<{ id: string; name: string; slug: string }[]>`
      select id,name,slug from workspaces where id=${workspaceId} for share`;
    if (!workspace) throw notFound('workspace');
    const [counts] = await tx<{ plans: number; voices: number; chats: number; drafts: number }[]>`
      select
        (select count(*)::int from job_plans where workspace_id=${workspaceId} and id=any(${planIds}::uuid[])) as plans,
        (select count(*)::int from voice_agents where workspace_id=${workspaceId} and id=any(${voiceIds}::uuid[])) as voices,
        (select count(*)::int from agent_sessions where workspace_id=${workspaceId} and id=any(${chatIds}::uuid[]) and kind='chat') as chats,
        (select count(*)::int from feature_build_drafts where workspace_id=${workspaceId} and id=any(${draftIds}::uuid[]) and feature='voice_agent') as drafts`;
    if (
      !counts ||
      [counts.plans, counts.voices, counts.chats, counts.drafts].some(
        (n, i) => n !== [planIds.length, voiceIds.length, chatIds.length, draftIds.length][i],
      )
    )
      throw notFound('one or more inventory resources in this workspace');
    const [busy] = await tx`
      select 1 where exists (
        select 1 from customer_conversations c where c.workspace_id=${workspaceId} and
          (c.agent_id=any(${voiceIds}::uuid[]) or exists (
            select 1 from jobs j where j.workspace_id=c.workspace_id and j.id=c.job_id and j.plan_id=any(${planIds}::uuid[])))
          and (c.status in ('waiting','ringing','open') or (c.preview_by is null and c.status='ended' and c.event_id is null))
      ) or exists (
        select 1 from jobs j join job_actions a on a.workspace_id=j.workspace_id and a.job_id=j.id
        where j.workspace_id=${workspaceId} and j.plan_id=any(${planIds}::uuid[])
          and (a.status='unknown' or (a.status='pending' and a.dispatch_state='submitted'))
      ) or exists (
        select 1 from agent_turns t where t.workspace_id=${workspaceId}
          and t.session_id=any(${chatIds}::uuid[]) and t.status='running'
      ) or exists (
        select 1 from job_plans p join job_plan_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
        where p.workspace_id=${workspaceId} and not p.id=any(${planIds}::uuid[]) and p.status<>'archived'
          and v.grant_ceiling#>>'{calls,agentId}'=any(${voiceIds}::text[])
      ) or exists (
        select 1 from job_triggers t where t.workspace_id=${workspaceId} and t.status<>'disabled'
          and not t.plan_id=any(${planIds}::uuid[]) and t.source_kind='inbound_call'
          and t.source_spec->>'agentId'=any(${voiceIds}::text[])
      )`;
    if (busy)
      throw new AppError(
        409,
        'automation_cutover_busy',
        'Settle provider work and resolve uses outside this inventory before resetting.',
      );
    if (confirmWorkspace !== workspaceId) return { workspaceId, applied: false, ...counts };

    for (const planId of planIds) {
      await lockPlanRouting(tx, workspaceId, planId);
      const jobs = await tx<
        JobView[]
      >`select * from jobs where workspace_id=${workspaceId} and plan_id=${planId}
        and ended_at is null order by id for update`;
      for (const job of jobs) await closeJob(tx, job, 'stopped', 'automation_v1_cutover');
      await tx`delete from job_previews where workspace_id=${workspaceId} and plan_id=${planId} and status='queued'`;
      await tx`delete from automation_requests a using job_drafts d
        where a.workspace_id=${workspaceId} and d.workspace_id=a.workspace_id and d.id=a.job_draft_id and d.plan_id=${planId}`;
      await tx`delete from automation_requests a using job_bulk_reviews b
        where a.workspace_id=${workspaceId} and b.workspace_id=a.workspace_id
          and b.id=a.bulk_review_id and b.plan_id=${planId}`;
      await tx`update job_plans set status='archived', paused_reason=null, active_version_id=null
        where workspace_id=${workspaceId} and id=${planId}`;
      await purgeJobPlanInTransaction(tx, workspace, {
        plan: planId,
        confirmWorkspace: workspaceId,
      });
    }
    await tx`delete from automation_requests where workspace_id=${workspaceId} and
      (voice_draft_id=any(${draftIds}::uuid[]) or (target->>'kind'='voice_agent' and target->>'id'=any(${voiceIds}::text[])))`;
    await tx`update customer_numbers n set unassigned_at=clock_timestamp(),unassigned_by=${tx.json(OPERATOR)}
      where n.workspace_id=${workspaceId} and n.unassigned_at is null and exists (
        select 1 from voice_agent_lines l where l.workspace_id=n.workspace_id and l.number_id=n.id
          and l.agent_id=any(${voiceIds}::uuid[]) and l.detached_at is null)`;
    await tx`update voice_agent_lines set detached_at=clock_timestamp()
      where workspace_id=${workspaceId} and agent_id=any(${voiceIds}::uuid[]) and detached_at is null`;
    await tx`update voice_agents set active_version_id=null,pause_reason='admin',updated_at=clock_timestamp()
      where workspace_id=${workspaceId} and id=any(${voiceIds}::uuid[])`;
    await tx`update voice_agent_proposals set withdrawn_at=coalesce(withdrawn_at,clock_timestamp())
      where workspace_id=${workspaceId} and agent_id=any(${voiceIds}::uuid[]) and published_version_id is null`;
    await tx`delete from feature_build_drafts where workspace_id=${workspaceId} and id=any(${draftIds}::uuid[])`;
    if (chatIds.length) {
      await eraseAgentContent(tx, workspaceId, chatIds);
      await tx`delete from agent_sessions where workspace_id=${workspaceId} and id=any(${chatIds}::uuid[]) and kind='chat'`;
    }
    return { workspaceId, applied: true, ...counts };
  });
}
