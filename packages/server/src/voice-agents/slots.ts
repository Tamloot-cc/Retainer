import { randomUUID } from 'node:crypto';
import type { CustomerAction } from '@retainer/shared';
import { queryCalendarInTransaction } from '../calendars/read.js';
import type { Caller } from '../caller.js';
import type { Tx } from '../db/tx.js';
import type { CompiledSchema } from '../schema/compiled.js';
import type { Slot } from './conversation.js';

type FindTimes = Extract<CustomerAction, { kind: 'find_times' }>;

export async function findCustomerTimes(
  tx: Tx,
  schema: CompiledSchema,
  caller: Caller,
  settings: FindTimes,
) {
  const now = Date.now();
  const start = now + settings.noticeMinutes * 60_000;
  const until = now + settings.daysAhead * 86_400_000;
  if (start >= until) return {};
  const result = await queryCalendarInTransaction(tx, schema, caller, {
    members: [settings.accountOwner],
    from: new Date(start).toISOString(),
    to: new Date(until).toISOString(),
    busyOnly: true,
  });
  if (result.availability.some(({ coverage }) => coverage !== 'complete')) return null;
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: settings.timeZone,
    hourCycle: 'h23',
    weekday: 'short',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  });
  const busy = result.calendars.flatMap(({ busy }) => busy);
  const duration = settings.durationMinutes * 60_000;
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const slots: Record<string, Slot> = {};
  // Walk real instants, deriving schedule offsets in the account's time zone.
  // This skips nonexistent local times and distinguishes repeated instants.
  for (let time = Math.ceil(start / 60_000) * 60_000; time + duration <= until; time += 60_000) {
    const local = Object.fromEntries(
      formatter.formatToParts(time).map(({ type, value }) => [type, value]),
    );
    const minute = Number(local.hour) * 60 + Number(local.minute);
    if (
      !settings.hours.some(
        (hours) =>
          hours.days.includes(weekdays.indexOf(local.weekday ?? '')) &&
          minute >= hours.start &&
          minute + settings.durationMinutes <= hours.end &&
          (minute - hours.start) % settings.stepMinutes === 0,
      )
    )
      continue;
    const end = time + duration;
    if (
      busy.some((interval) => Date.parse(interval.start) < end && Date.parse(interval.end) > time)
    )
      continue;
    slots[randomUUID()] = {
      start: new Date(time).toISOString(),
      end: new Date(end).toISOString(),
      accountOwner: settings.accountOwner,
    };
    if (Object.keys(slots).length === 5) break;
  }
  return slots;
}

export async function slotStillFree(tx: Tx, schema: CompiledSchema, caller: Caller, slot: Slot) {
  if (Date.parse(slot.start) < Date.now()) return false;
  const result = await queryCalendarInTransaction(tx, schema, caller, {
    members: [slot.accountOwner],
    from: slot.start,
    to: slot.end,
    busyOnly: true,
  });
  return (
    result.availability.every(({ coverage }) => coverage === 'complete') &&
    result.calendars.every(({ busy }) => busy.length === 0)
  );
}
