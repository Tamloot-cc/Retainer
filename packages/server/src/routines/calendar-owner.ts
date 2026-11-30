import type { Actor } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import type { InstalledTool } from '../extensions/tools.js';
import { calendarOwnerTool } from '../extensions/tools.js';
import { memberCanWrite } from '../routine-runtime/admission.js';

export type CalendarOwner = { id: string; name: string; sourceAccountId: string };

/** The installed Google Calendar send tools a routine lists. */
export function calendarTools<
  T extends Pick<InstalledTool, 'name' | 'registrationId' | 'connection' | 'effect'>,
>(installed: readonly T[], names: readonly string[]) {
  return installed.filter((tool) => names.includes(tool.name) && calendarOwnerTool(tool));
}

export async function calendarOwnerConnection(
  tx: Tx,
  workspace: string,
  installation: string,
  member: string,
  sourceAccountId?: string,
) {
  if (!(await memberCanWrite(tx, workspace, member))) return undefined;
  const [connection] = await tx<{ id: string; owner: Actor; source_account_id: string }[]>`
    select id,owner,source_account_id from extension_connections where workspace_id=${workspace}
      and installation_id=${installation} and owner_id=${member} and state='active'
      and source_account_id is not null and (${sourceAccountId ?? null}::uuid is null or source_account_id=${sourceAccountId ?? null}::uuid)`;
  return connection;
}

/** The routine's account owner's live connection, still the same Google account. */
export function ownerConnection(
  tx: Tx,
  workspace: string,
  installation: string,
  owner: CalendarOwner | null | undefined,
) {
  return owner
    ? calendarOwnerConnection(tx, workspace, installation, owner.id, owner.sourceAccountId)
    : Promise.resolve(undefined);
}
