import { expireCall } from '../agents/call-end.js';
import { isAgentCall } from '../agents/call-view.js';
import type { Sql } from '../db/client.js';
import { inWorkspace } from '../db/tx.js';
import { log } from '../log.js';

/**
 * Ends the calls of agents whose time is up (agents-rebuild-step-3 §6.5): a
 * ring nobody took, also one no assignment has yet, and a lost stream. It
 * needs only the database, so it runs also where agents are switched off.
 */
export async function sweepAgentCalls(sql: Sql, stopped?: () => boolean) {
  const workspaces = await sql<{ workspace_id: string }[]>`
    select workspace_id from retainer_voice_agents_due(100)`;
  for (const { workspace_id: workspace } of workspaces) {
    if (stopped?.()) return;
    const due = await inWorkspace(
      sql,
      workspace,
      (tx) => tx<{ id: string }[]>`select c.id from customer_conversations c
        where ${isAgentCall(tx, tx`c.`)}
          and ((c.status='ringing' and c.admission_expires_at<=now())
            or (c.status='open' and c.deadline+interval '1 minute'<=now()))
        order by c.created_at,c.id limit 100`,
    );
    for (const { id } of due) {
      if (stopped?.()) return;
      // Each ends in one transaction with everything that follows from it.
      await expireCall(sql, workspace, id).catch((error: unknown) =>
        log.error(`Ending the lost call ${id} failed: ${(error as Error).message}`),
      );
    }
  }
}
