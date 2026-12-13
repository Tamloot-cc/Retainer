import type { Tx } from './tx.js';

export async function lockRunningTurn(tx: Tx, sessionId: string) {
  await tx`select id from agent_turns where session_id = ${sessionId} and status = 'running' for update`;
}

/**
 * Fences a session's running turn (§6.5): a new generation, so its token
 * is refused from now on, and `cancelled` recorded at once. The runtime
 * notices within 5 seconds and closes, which only records that it stopped.
 * Returns whether a turn was running.
 */
export async function cancelTurn(tx: Tx, sessionId: string): Promise<boolean> {
  const cancelled = await tx`
    update agent_turns set status = 'cancelled', error_code = 'cancelled', finished_at = clock_timestamp()
    where session_id = ${sessionId} and status = 'running' returning id`;
  if (cancelled.length === 0) return false;
  await tx`update agent_sessions set generation = generation + 1 where id = ${sessionId}`;
  return true;
}

/** Cancels a task whose caller stopped waiting (§9.2): its running turn is fenced too. */
export async function cancelTask(tx: Tx, sessionId: string, code = 'cancelled') {
  // The caller already owns the Job or extension lock. Take the
  // session and turn before changing the task, as claim and completion do.
  await tx`select id from agent_sessions where id = ${sessionId} for update`;
  await lockRunningTurn(tx, sessionId);
  const ended = await tx`update agent_tasks set state = 'cancelled', code = ${code}, input = null,
      job_token_hash = null, lease_until = null, finished_at = clock_timestamp()
    where session_id = ${sessionId} and state in ('staged', 'queued', 'running') returning session_id`;
  if (ended.length > 0) await cancelTurn(tx, sessionId);
  return ended.length > 0;
}
