import { cappedScopes, type WorkspaceRole } from '@retainer/shared';
import { AppError } from '../errors.js';
import type { Sql } from './client.js';
import { lockMemberShared, type Tx } from './tx.js';

export const RECORDER_REDIRECT = 'http://127.0.0.1/callback';
export const RECORDER_SCOPE = 'recorder';
/** The actor name a recorder login writes as, before the person's name. */
export const RECORDER_ACTOR_PREFIX = 'Retainer Companion for ';

/** The person's name from a Companion actor name, or the name unchanged. */
export function recorderPersonName(actorName: string) {
  return actorName.startsWith(RECORDER_ACTOR_PREFIX)
    ? actorName.slice(RECORDER_ACTOR_PREFIX.length)
    : actorName;
}

export type RecorderIdentity = { loginId: string; userId: string };

export async function recorderAccess(sql: Sql | Tx, identity: RecorderIdentity, workspace: string) {
  const [row] = await sql<
    { user_name: string; workspace_name: string; role: WorkspaceRole | null }[]
  >`
    select * from retainer_recorder_access(${identity.userId}::uuid, ${workspace}::uuid, ${identity.loginId}::uuid)`;
  return row?.role ? { ...row, scopes: cappedScopes(['read', 'write'], row.role) } : null;
}

/** Recheck the owner and the live workspace role inside a recording transaction. */
export async function recheckRecorder(
  tx: Tx,
  caller: { workspaceId: string; recorder?: RecorderIdentity },
  write = false,
) {
  if (!caller.recorder) return;
  await lockMemberShared(tx, caller.workspaceId, caller.recorder.userId);
  const access = await recorderAccess(tx, caller.recorder, caller.workspaceId);
  if (!access)
    throw new AppError(401, 'unauthorized', 'This recorder login has ended; sign in again.');
  if (write && !access.scopes.includes('write'))
    throw new AppError(403, 'forbidden', 'Your workspace role cannot change recordings.');
  return access;
}
