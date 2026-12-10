import type { Tx } from '../db/tx.js';

/**
 * The lock and tombstone of a recorder LinkedIn thread
 * (companion-linkedin-sync.md §5). Imports and deletion both take the thread
 * lock before reading the thread's events, so a deletion plan always includes
 * every committed delta and no import lands in a deleted thread.
 */

const LINKEDIN_LOCK_CLASS = 0x524c; // "RL"

export type LinkedInThreadIdentity = {
  workspaceId: string;
  userId: string;
  providerThreadId: string;
};

export async function lockLinkedInThread(tx: Tx, identity: LinkedInThreadIdentity) {
  const key = JSON.stringify([identity.workspaceId, identity.userId, identity.providerThreadId]);
  await tx`select pg_advisory_xact_lock(${LINKEDIN_LOCK_CLASS}::int4, hashtext(${key}))`;
}

/**
 * Locks the LinkedIn threads any of `eventIds` belong to, in a fixed order.
 * Returns whether there were any, so the caller can plan its deletion again.
 */
export async function lockLinkedInThreadsOf(
  tx: Tx,
  workspaceId: string,
  eventIds: readonly string[],
): Promise<boolean> {
  if (eventIds.length === 0) return false;
  const threads = await tx<{ user_id: string; provider_thread_id: string }[]>`
    select distinct t.user_id, t.provider_thread_id from linkedin_deltas d
    join linkedin_threads t on t.workspace_id = d.workspace_id and t.id = d.thread_id
    where d.workspace_id = ${workspaceId} and d.event_id = any(${[...eventIds]}::uuid[])
    order by t.user_id, t.provider_thread_id`;
  for (const thread of threads)
    await lockLinkedInThread(tx, {
      workspaceId,
      userId: thread.user_id,
      providerThreadId: thread.provider_thread_id,
    });
  return threads.length > 0;
}

/** Tombstones the LinkedIn threads of deleted events: they never import again. */
export async function retractLinkedInThreadsOf(
  tx: Tx,
  workspaceId: string,
  eventIds: readonly string[],
) {
  if (eventIds.length === 0) return;
  await tx`
    update linkedin_threads t set retracted_at = clock_timestamp(), updated_at = clock_timestamp()
    from linkedin_deltas d
    where d.workspace_id = ${workspaceId} and d.event_id = any(${[...eventIds]}::uuid[])
      and t.workspace_id = d.workspace_id and t.id = d.thread_id and t.retracted_at is null`;
}
