import { z } from 'zod';
import { lockMemberShared, type Tx } from '../db/tx.js';
/** A member whose role can write: an admin or an editor. */
export async function memberCanWrite(tx: Tx, workspace: string, userId: string) {
  if (!z.uuid().safeParse(userId).success) return false;
  await lockMemberShared(tx, workspace, userId);
  const [writer] =
    await tx`select 1 from retainer_agent_access(${userId}::uuid,${workspace}::uuid,null)
    where role in ('admin','editor')`;
  return !!writer;
}
