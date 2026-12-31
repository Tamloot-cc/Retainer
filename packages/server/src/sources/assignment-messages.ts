import {
  captureIncomingEmail,
  findJobThreadOwner,
  lockJobThread,
  routeJobDelivery,
} from '../assignment-runtime/delivery.js';
import { type JobThreadIdentity, jobThreadAccount } from '../assignment-runtime/types.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';

type Owner = Awaited<ReturnType<typeof findJobThreadOwner>>;

/** The provider IDs of the messages a threaded source has listed in one thread. */
export async function threadMessages(
  tx: Tx,
  workspaceId: string,
  sourceAccountId: string,
  threadId: string,
) {
  const items = await tx<{ external_id: string }[]>`select external_id from source_items
    where workspace_id=${workspaceId} and account_id=${sourceAccountId} and thread_id=${threadId}`;
  return items.map((item) => item.external_id.slice(threadId.length + 1));
}

/** Who owns a thread now, by its row or by a message known to be in it. The caller holds the thread. */
export const claimedThreadOwner = async (
  tx: Tx,
  workspaceId: string,
  identity: JobThreadIdentity,
  sourceAccountId: string,
) =>
  findJobThreadOwner(
    tx,
    workspaceId,
    identity,
    await threadMessages(tx, workspaceId, sourceAccountId, identity.providerThreadId),
  );

/** The focus record of a thread's job, when an event can still link to it. */
export async function liveThreadFocus(tx: Tx, workspaceId: string, owner: Owner) {
  if (!owner?.focusRecordId) return;
  const [record] = await tx<{ id: string }[]>`
    select r.id from records r join object_types o on o.id=r.object_type_id
    where r.workspace_id=${workspaceId} and r.id=${owner.focusRecordId} and r.deleted_at is null
      and r.merged_into_id is null and r.private_to_user is null and o.status='active'`;
  return record?.id;
}

/**
 * Finds who owns the thread of a message a threaded source is importing, and
 * holds the thread until the import commits. A message in a thread a live job
 * owns is a reply to that job only, whoever sent it. Outbound mail wakes
 * nobody. Any other message reaches the event triggers through the change feed.
 */
export async function claimedMessageThread(
  tx: Tx,
  workspaceId: string,
  message: {
    provider: string;
    installationId: string;
    connectionId: string | null;
    sourceAccountId: string;
    threadId: string;
    outbound: boolean;
  },
) {
  const identity: JobThreadIdentity = {
    provider: message.provider,
    accountId: jobThreadAccount(message),
    providerThreadId: message.threadId,
  };
  await lockJobThread(tx, workspaceId, identity);
  const messageIds = await threadMessages(
    tx,
    workspaceId,
    message.sourceAccountId,
    message.threadId,
  );
  // Read before the owner: a send that settles in between is then found as the owner.
  const sending =
    !message.outbound &&
    messageIds.length > 1 &&
    (await newThreadSendInFlight(tx, workspaceId, identity));
  const owner = await findJobThreadOwner(tx, workspaceId, identity, messageIds);
  // The thread may be the one that send just started. The import retries once it settles.
  if (sending && !owner)
    throw new AppError(
      503,
      'job_send_in_flight',
      'a job is sending from this account; retry once its message ID is known',
    );
  return {
    owner,
    /**
     * Delivers a reply to the owner, or keeps a new email for the agent that
     * answers them. False leaves the event to the change feed. `first` is false
     * for a corrected copy of a message imported before.
     */
    async settle(eventId: string, { first, receivedAt }: { first: boolean; receivedAt: Date }) {
      if (message.outbound) return true;
      let delivered = false;
      if (owner?.live) {
        const { disposition } = await routeJobDelivery(tx, workspaceId, {
          planId: owner.planId,
          sourceKind: 'source_message',
          sourceScope: `source/${message.sourceAccountId}`,
          sourceId: eventId,
          // An assignment reads a customer's word as a message, a job as a reply.
          kind: owner.agent ? 'message' : 'reply',
          payload: owner.agent
            ? { eventId, address: identity }
            : { eventId, connectionId: message.connectionId, threadId: message.threadId },
          jobIds: [owner.jobId],
        });
        // The job may have ended since the owner was read.
        delivered = disposition === 'delivered';
      }
      // Outside correspondence is private to this assignment even after it ends.
      if (delivered || owner?.outside) return true;
      return (
        first &&
        message.connectionId === null &&
        captureIncomingEmail(tx, workspaceId, {
          installationId: message.installationId,
          eventId,
          receivedAt,
        })
      );
    },
  };
}

/** Whether a job's send that starts a thread has gone out without its message ID recorded yet. */
async function newThreadSendInFlight(
  tx: Tx,
  workspaceId: string,
  { provider, accountId }: JobThreadIdentity,
) {
  const [send] = await tx`select 1 from assignment_actions where workspace_id=${workspaceId}
    and status='pending' and dispatch_state='submitted' and effect_class='send'
    and provider_thread_id is null and dispatch_at>clock_timestamp()-interval '10 minutes'
    and account_binding->>'provider'=${provider}
    and coalesce(account_binding->>'connectionId',account_binding->>'installationId')=${accountId}
    limit 1`;
  return !!send;
}
