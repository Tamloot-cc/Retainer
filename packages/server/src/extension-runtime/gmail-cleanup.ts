import { GmailProviderError } from '@retainer/extension/gmail-provider';
import type { Sql } from '../db/client.js';
import { log } from '../log.js';
import { deleteGmailConnection, listGmailAttemptConnections } from './composio-gmail.js';

/** Discover grants even when a member never submits the OAuth completion. The
 * executor uses the attempt identifiers to list and delete only unbound connections. */
export async function cleanGmailAuthorizations(sql: Sql) {
  const apiKey = process.env.COMPOSIO_API_KEY;
  if (!apiKey) return;
  const due = await sql<
    {
      attempt_id: string;
      provider_user_id: string;
      auth_config_id: string;
      bound_connection_id: string | null;
      fence: number;
      final_check: boolean;
    }[]
  >`
    with due as (
      select attempt_id from gmail_authorization_cleanups
      where next_attempt_at<=statement_timestamp()
      order by next_attempt_at,attempt_id limit 4 for update skip locked
    )
    update gmail_authorization_cleanups c
    set fence=c.fence+1,next_attempt_at=clock_timestamp()+interval '5 minutes'
    from due where c.attempt_id=due.attempt_id
    returning c.attempt_id,c.provider_user_id,c.auth_config_id,
      c.bound_connection_id,c.fence,c.final_check_at<=clock_timestamp() as final_check`;

  await Promise.all(
    due.map(async (attempt) => {
      const signal = AbortSignal.timeout(20000);
      const config = { apiKey, authConfigId: attempt.auth_config_id };
      try {
        const connections = await listGmailAttemptConnections(
          config,
          attempt.provider_user_id,
          signal,
        );
        await Promise.all(
          connections
            .filter((id) => id !== attempt.bound_connection_id)
            .map((id) => deleteGmailConnection(apiKey, id, signal)),
        );
        if (attempt.final_check) {
          await sql`delete from gmail_authorization_cleanups
          where attempt_id=${attempt.attempt_id} and fence=${attempt.fence}`;
        } else {
          // Recheck after the provider session and ordinary OAuth callbacks
          // have had time to settle, even if the first lookup was empty.
          await sql`update gmail_authorization_cleanups set next_attempt_at=final_check_at
          where attempt_id=${attempt.attempt_id} and fence=${attempt.fence}`;
        }
      } catch (error) {
        if (!(error instanceof GmailProviderError)) throw error;
        log.warn('gmail_authorization_cleanup_pending', { code: error.code });
      }
    }),
  );
}
