import type { Tx } from '../db/tx.js';
import { type findJobThreadOwner, routeJobDelivery } from '../job-runtime/delivery.js';
import { routeJobEvent } from '../job-runtime/events.js';

type Owner = Awaited<ReturnType<typeof findJobThreadOwner>>;

/**
 * Routes one imported Gmail message to Jobs (jobs-upgrade §8.2). A message in
 * a thread a live job owns is a reply to that job only. Any other inbound
 * message, including one in a thread whose job ended and one in a thread a
 * colleague started, goes to every plan with an event trigger on its type.
 */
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
    /** The records the message is linked to: its matched participants, or the owner's focus. */
    linkedRecordIds: string[];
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
  if (input.owner?.live) {
    await routeJobDelivery(tx, workspaceId, {
      ...source,
      planId: input.owner.planId,
      kind: input.owner.agent ? 'message' : 'reply',
      payload: input.owner.agent
        ? {
            eventId: input.eventId,
            address: {
              provider: 'gmail',
              accountId: input.connectionId,
              providerThreadId: input.threadId,
            },
          }
        : {
            eventId: input.eventId,
            connectionId: input.connectionId,
            threadId: input.threadId,
          },
      jobIds: [input.owner.jobId],
    });
    return;
  }

  // An ended outside thread must not start or wake a job on the contact.
  if (input.owner?.outside || !input.linkedRecordIds.length) return;
  const plans = await tx<{ id: string }[]>`
    select p.id from job_plans p
    where p.workspace_id=${workspaceId} and p.status in ('active','paused') and exists(
      select 1 from job_triggers t where t.workspace_id=p.workspace_id and t.plan_id=p.id
        and t.status='enabled' and t.source_kind='record_event'
        and t.source_spec->>'objectTypeId'=${input.objectTypeId})
    order by p.id`;
  for (const plan of plans)
    await routeJobEvent(tx, workspaceId, {
      planId: plan.id,
      source,
      eventId: input.eventId,
      objectTypeId: input.objectTypeId,
      linkedRecordIds: input.linkedRecordIds,
    });
}
