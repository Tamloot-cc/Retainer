import type { Caller } from '../caller.js';
import type { Tx } from '../db/tx.js';
import { mapCalendarFields } from '../schema/calendar.js';
import type { CompiledObject, CompiledSchema } from '../schema/compiled.js';
import type { FieldState } from '../schema/types.js';
import { readBlockedIntervals, readRecordBlock } from './object-items.js';
import { CALENDAR_RANGE_MS, queryCalendarInTransaction } from './read.js';

/** Competing bookings for the same member wait until the checked write commits. */
export async function lockBookingMember(tx: Tx, workspace: string, member: string) {
  await tx`select pg_advisory_xact_lock(21058::int4, hashtext(${workspace + ':' + member}))`;
}

/** Each member's busy time, left out when their calendar's coverage is unknown. */
export async function readSchedules(
  tx: Tx,
  schema: CompiledSchema,
  caller: Caller,
  members: readonly { member: string; calendar: boolean }[],
  from: Date,
  to: Date,
  ignore: readonly string[] = [],
) {
  const synced = members.filter((m) => m.calendar).map((m) => m.member);
  const recordsOnly = members.filter((m) => !m.calendar).map((m) => m.member);
  // A records-only schedule never consults a linked meeting on the member's calendar.
  const schedules = await readBlockedIntervals(
    tx,
    schema,
    caller.workspaceId,
    from,
    to,
    recordsOnly,
    false,
    ignore,
  );
  if (synced.length) {
    const { availability } = await queryCalendarInTransaction(
      tx,
      schema,
      caller,
      { members: synced, from: from.toISOString(), to: to.toISOString(), busyOnly: true },
      ignore,
    );
    for (const { id, coverage, busy } of availability)
      if (coverage === 'complete') schedules.set(id, busy);
  }
  return schedules;
}

/**
 * Whether a record just written in this transaction takes time that is free for
 * every member it blocks. Unknown coverage is not free, nor is a time too long
 * for one calendar read. Time already past does not count, and a record that
 * blocks nobody always fits.
 */
export async function bookingFits(
  tx: Tx,
  schema: CompiledSchema,
  caller: Caller,
  record: { id: string; object: CompiledObject },
  /** Members whose time was offered from Retainer's records alone, whatever their calendar says. */
  recordsOnly: readonly string[] = [],
) {
  const block = await readRecordBlock(tx, schema, caller.workspaceId, record, recordsOnly);
  if (!block) return true;
  const from = new Date(Math.max(Date.parse(block.startsAt), Date.now()));
  if (Date.parse(block.endsAt) - +from > CALENDAR_RANGE_MS) return false;
  for (const member of block.members.toSorted())
    await lockBookingMember(tx, caller.workspaceId, member);
  const schedules = await readSchedules(
    tx,
    schema,
    caller,
    block.members.map((member) => ({ member, calendar: !recordsOnly.includes(member) })),
    from,
    new Date(block.endsAt),
    [record.id],
  );
  return block.members.every((member) => schedules.get(member)?.length === 0);
}

/** Whether a write can change when a record takes someone's time, or whose. */
export function touchesTime(
  object: CompiledObject,
  writes: ReadonlyMap<FieldState, unknown>,
  creates: boolean,
) {
  const calendar = object.state.calendar;
  if (!calendar?.blocks) return false;
  if (creates) return true;
  const ids = new Set<string>();
  mapCalendarFields(calendar, (id) => {
    ids.add(id);
    return id;
  });
  return [...writes.keys()].some((field) => ids.has(field.universalId));
}
