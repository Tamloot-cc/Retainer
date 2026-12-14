import type { Sql } from '../db/client.js';
import { inWorkspace, lockSchemaShared } from '../db/tx.js';
import { log } from '../log.js';
import { logCustomerEvent } from '../memory/customer-event.js';
import { type ConversationRow, conversationVersion, customerActor } from './row.js';

/** The conversation commits before logging takes the Jobs lock. */
export function logMissedCustomerEvent(sql: Sql, workspace: string, id: string, quick = false) {
  return inWorkspace(sql, workspace, async (tx) => {
    if (quick) await tx`set local lock_timeout='250ms'`;
    await lockSchemaShared(tx, workspace);
    const [row] = await tx<ConversationRow[]>`select * from customer_conversations where id=${id}
      and status='ended' and outcome='missed' and event_id is null and preview_by is null
      for no key update skip locked`;
    if (!row) return;
    const { definition } = await conversationVersion(tx, row);
    await logCustomerEvent(tx, row, definition, customerActor(row, definition.name));
  });
}

export async function tryLogMissedCustomerEvent(sql: Sql, workspace: string, id: string) {
  try {
    await logMissedCustomerEvent(sql, workspace, id, true);
  } catch {
    // The voice worker retries from the saved conversation.
    log.info('missed conversation will be logged by the voice worker');
  }
}
