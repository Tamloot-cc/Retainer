import { type Actor, PAGE_LIMITS, type PageDeletion } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';

export type DeletionRow = { deleted_at: Date | null; deleted_by: Actor | null };

/** What was deleted, and until when it can be put back. */
export function deletionOf(row: DeletionRow): PageDeletion | undefined {
  if (!row.deleted_at || !row.deleted_by) return undefined;
  return {
    deletedAt: row.deleted_at.toISOString(),
    deletedBy: row.deleted_by,
    restoreBy: new Date(
      row.deleted_at.getTime() + PAGE_LIMITS.restoreDays * 86_400_000,
    ).toISOString(),
  };
}

/** Deleted rows of `alias` that can still be restored, or the live ones. */
export const deletedFilter = (tx: Tx, alias: string, deleted: boolean) =>
  deleted
    ? tx`${tx.unsafe(alias)}.deleted_at > now() - make_interval(days => ${PAGE_LIMITS.restoreDays})`
    : tx`${tx.unsafe(alias)}.deleted_at is null`;

export function requireRestorable(deletion: PageDeletion, what: string) {
  if (Date.parse(deletion.restoreBy) <= Date.now())
    throw new AppError(
      410,
      'restore_expired',
      `this ${what} could be restored until ${deletion.restoreBy}`,
      deletion,
    );
}
