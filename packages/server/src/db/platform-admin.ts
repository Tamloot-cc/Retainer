import { AppError } from '../errors.js';
import type { Sql } from './client.js';
import type { Tx } from './tx.js';

export type StaffBinding = { userId: string; sessionId: string; grantId: string };

export const staffOwner = (userId: string) => `staff:${userId}`;
export const staffReviewScope = ({ userId, grantId }: StaffBinding) =>
  `${staffOwner(userId)}:${grantId}`;

export function staffAccessLost() {
  return new AppError(404, 'platform_access_lost', 'Staff workspace access is unavailable.');
}

export async function staffIdentity(
  sql: Sql | Tx,
  binding: StaffBinding,
  workspaceId: string | null,
  lock = false,
) {
  const [row] = await sql<{ user_name: string }[]>`
    select * from retainer_platform_admin_access(
      ${binding.userId}, ${binding.sessionId}, ${binding.grantId}, ${workspaceId}, ${lock})`;
  if (!row) throw staffAccessLost();
  return row.user_name;
}

/** Call within the transaction that makes the change, before domain writes. */
export async function admitStaff(
  tx: Tx,
  caller: { workspaceId: string; staff?: StaffBinding },
  lock = true,
) {
  if (caller.staff) await staffIdentity(tx, caller.staff, caller.workspaceId, lock);
}
