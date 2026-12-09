import type { Tx } from '../db/tx.js';
import { type findJobThreadOwner, routeJobDelivery } from '../job-runtime/delivery.js';

type Owner = Awaited<ReturnType<typeof findJobThreadOwner>>;

export async function routeJobGmailMessage(
  tx: Tx,
  workspaceId: string,
  input: {
    connectionId: string;
    messageId: string;
    threadId: string;
    sent?: boolean;
    eventId: string;
    objectTypeId: string;
    participantIds: string[];
    firstInThread: boolean;
    owner: Owner;
  },
) {
  if (input.sent) return;
  const [outbound] = await tx`select 1 from job_actions where workspace_id=${workspaceId}
    and account_binding->>'connectionId'=${input.connectionId}
    and provider_message_id=${input.messageId} limit 1`;
  if (outbound) return;

  const source = {
    sourceKind: 'gmail' as const,
    sourceScope: `gmail/${input.connectionId}`,
    sourceId: input.messageId,
  };
  if (input.owner) {
    await routeJobDelivery(tx, workspaceId, {
      ...source,
      planId: input.owner.planId,
      kind: 'reply',
      payload: {
        eventId: input.eventId,
        connectionId: input.connectionId,
        threadId: input.threadId,
      },
      jobIds: [input.owner.jobId],
    });
    return;
  }

  if (!input.firstInThread || !input.participantIds.length) return;
  const participants = [...new Set(input.participantIds)];
  const plans = await tx<{ plan_id: string; job_ids: string[] }[]>`
    select p.id as plan_id,coalesce(array_agg(j.id order by j.id) filter(where j.id is not null),'{}') as job_ids
    from job_plans p
    left join jobs j on j.workspace_id=p.workspace_id and j.plan_id=p.id
      and j.focus_record_id=any(${participants}::uuid[])
      and j.state in ('running','waiting','needs_you','stuck')
    where p.workspace_id=${workspaceId} and p.status in ('active','paused') and exists(
      select 1 from job_triggers t where t.workspace_id=p.workspace_id and t.plan_id=p.id
        and t.status='enabled' and t.source_kind='record_event' and t.mode='wake'
        and t.source_spec->>'objectTypeId'=${input.objectTypeId})
    group by p.id order by p.id`;
  for (const plan of plans)
    await routeJobDelivery(tx, workspaceId, {
      ...source,
      planId: plan.plan_id,
      kind: 'event',
      payload: { recordId: input.eventId },
      jobIds: plan.job_ids,
    });
}
