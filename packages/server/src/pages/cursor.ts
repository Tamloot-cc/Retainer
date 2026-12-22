import { createHash } from 'node:crypto';
import type { PagesPage } from '@retainer/shared';
import { z } from 'zod';
import { stampSchema } from '../db/pagination.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { stableJson } from '../stable-json.js';

const cursorSchema = z.tuple([stampSchema, z.uuid(), z.string()]);
const digest = (filters: unknown) =>
  createHash('sha256').update(stableJson(filters)).digest('base64url').slice(0, 16);

/** The position after which a page of a list starts, refused when the filters changed. */
export function readCursor(raw: string | undefined, filters: unknown) {
  if (!raw) return undefined;
  let cursor: z.infer<typeof cursorSchema>;
  try {
    cursor = cursorSchema.parse(JSON.parse(Buffer.from(raw, 'base64url').toString()));
  } catch {
    throw new AppError(400, 'invalid_cursor', 'pass nextCursor from the previous page');
  }
  if (cursor[2] !== digest(filters))
    throw new AppError(
      400,
      'invalid_cursor',
      'this cursor belongs to a list with other filters; keep them the same, or start again without a cursor',
    );
  return { stamp: cursor[0], id: cursor[1] };
}

/** The newest-first condition of the page after `cursor`. */
export const before = (tx: Tx, stamp: string, id: string, cursor: ReturnType<typeof readCursor>) =>
  cursor
    ? tx`and (${tx.unsafe(stamp)}, ${tx.unsafe(id)}) < (${cursor.stamp}::timestamptz, ${cursor.id}::uuid)`
    : tx``;

/** `rows` holds one more than `limit` when there is a next page. */
export function pageOf<Row extends { id: string; stamp: string }, T>(
  rows: Row[],
  limit: number,
  filters: unknown,
  present: (row: Row) => T,
): PagesPage<T> {
  const shown = rows.slice(0, limit);
  const last = shown.at(-1);
  return {
    items: shown.map(present),
    nextCursor:
      rows.length > limit && last
        ? Buffer.from(JSON.stringify([last.stamp, last.id, digest(filters)])).toString('base64url')
        : null,
  };
}
