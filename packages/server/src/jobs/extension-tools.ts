import { extensionToolQueue } from '../agents/tool-queue.js';
import type { Tx } from '../db/tx.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import type { ExtensionQueue } from '../extension-runtime/queue.js';
import type { JobAction, JobEffect, JobLease } from '../job-runtime/types.js';
import type { JobActionGuard } from './action-broker.js';
import { jobGmailActions } from './gmail-actions.js';

/** The extension tools of a plan, with Gmail's own way of sending. */
export function jobExtensionTools(catalog: RuntimeCatalog, queue: ExtensionQueue) {
  const gmail = jobGmailActions(catalog, queue);
  const tools = extensionToolQueue(catalog, queue);
  return {
    enqueue: (tx: Tx, lease: JobLease, request: JobEffect, guard?: JobActionGuard) =>
      (request.operation === 'gmail_send_email' ? gmail : tools).enqueue(tx, lease, request, guard),
    retry: (tx: Tx, lease: JobLease, action: JobAction) => {
      const unsent = action.status === 'pending' && action.dispatch_state === 'reserved';
      const mail =
        action.account_binding?.provider === 'gmail' && action.operation === 'gmail_send_email';
      return (unsent && mail ? gmail : tools).retry(tx, lease, action);
    },
  };
}
