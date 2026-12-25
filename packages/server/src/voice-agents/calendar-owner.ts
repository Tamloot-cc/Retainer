import type { Actor } from '@retainer/shared';
import { memberCanWrite } from '../db/member-write.js';
import type { Tx } from '../db/tx.js';

export type CalendarOwner = { id: string; name: string; sourceAccountId: string };

export async function calendarOwnerConnection(
  tx: Tx,
  workspace: string,
  installation: string,
  member: string,
  sourceAccountId?: string,
) {
  if (!(await memberCanWrite(tx, workspace, member))) return undefined;
  const [connection] = await tx<
    { id: string; owner: Actor; source_account_id: string; generation: number }[]
  >`
    select id,owner,source_account_id,generation from extension_connections where workspace_id=${workspace}
      and installation_id=${installation} and owner_id=${member} and state='active'
      and source_account_id is not null and (${sourceAccountId ?? null}::uuid is null or source_account_id=${sourceAccountId ?? null}::uuid)`;
  return connection;
}
