import type { Tx } from '../db/tx.js';
import { disconnectConnection } from './connections.js';

export async function clearInstallationReview(tx: Tx, installationId: string) {
  await tx`delete from extension_suggestions where installation_id=${installationId}`;
  await tx`delete from extension_access_approvals where installation_id=${installationId}`;
}

/** Retires shared installation state after its jobs have been fenced under the extension lock. */
export async function retireInstallation(
  tx: Tx,
  workspace: string,
  installationId: string,
  disconnect: (tx: Tx, workspace: string, id: string) => Promise<boolean> = disconnectConnection,
) {
  const connections = await tx<{ id: string }[]>`
    select id from extension_connections where installation_id=${installationId}
      and state<>'disconnected' order by id`;
  for (const { id } of connections) await disconnect(tx, workspace, id);
  await tx`update webhook_bindings set state='retired',updated_at=clock_timestamp()
    where installation_id=${installationId} and state<>'retired'`;
  await tx`select retainer_retire_extension_secrets(${installationId}::uuid)`;
  await clearInstallationReview(tx, installationId);
}
