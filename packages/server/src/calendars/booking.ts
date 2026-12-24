import type { Caller } from '../caller.js';
import type { Tx } from '../db/tx.js';
import type { CompiledObject, CompiledSchema } from '../schema/compiled.js';
import { readRecordBlock } from './object-items.js';
import { queryCalendarInTransaction } from './read.js';

/** Competing bookings for the same member wait until the checked write commits. */
export async function lockBookingMember(tx: Tx, workspace: string, member: string) {
  await tx`select pg_advisory_xact_lock(21058::int4, hashtext(${workspace + ':' + member}))`;
}

/**
 * Whether a record just written in this transaction takes time that is free for
 * every member it blocks. Unknown coverage is not free. A record that blocks
 * nobody, or only past time, always fits.
 */
export async function bookingFits(
  tx: Tx,
  schema: CompiledSchema,
  caller: Caller,
  record: { id: string; object: CompiledObject },
) {
  const block = await readRecordBlock(tx, schema, caller.workspaceId, record);
  if (!block) return true;
  for (const member of block.members.toSorted())
    await lockBookingMember(tx, caller.workspaceId, member);
  const { availability } = await queryCalendarInTransaction(
    tx,
    schema,
    caller,
    { members: block.members, from: block.startsAt, to: block.endsAt, busyOnly: true },
    [record.id],
  );
  return availability.every(({ coverage, busy }) => coverage === 'complete' && !busy.length);
}
