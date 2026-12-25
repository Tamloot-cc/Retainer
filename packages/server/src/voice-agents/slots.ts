import { randomUUID } from 'node:crypto';
import {
  type CalendarInterval,
  type CustomerAction,
  customerTimeMembers,
  memberHandleIndex,
} from '@retainer/shared';
import { z } from 'zod';
import { readBlockedIntervals } from '../calendars/object-items.js';
import { queryCalendarInTransaction } from '../calendars/read.js';
import type { Caller } from '../caller.js';
import type { Tx } from '../db/tx.js';
import { hasBlockingObjects } from '../schema/calendar.js';
import type { CompiledSchema } from '../schema/compiled.js';
import type { Slot } from './conversation.js';

type FindTimes = Extract<CustomerAction, { kind: 'find_times' }>;

export const timePreference = z
  .strictObject({
    member: z.string().optional(),
    fromDate: z.iso.date().optional(),
    toDate: z.iso.date().optional(),
    timeOfDay: z.enum(['morning', 'afternoon', 'evening']).optional(),
  })
  .refine(({ fromDate, toDate }) => !fromDate || !toDate || fromDate <= toDate);

type TimePreference = z.infer<typeof timePreference>;

/** Each member's busy time, left out when their calendar's coverage is unknown. */
async function readSchedules(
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

export async function findCustomerTimes(
  tx: Tx,
  schema: CompiledSchema,
  caller: Caller,
  settings: FindTimes,
  preference: TimePreference,
  timeZone: string,
  candidates = customerTimeMembers(settings),
) {
  const now = Date.now();
  const start = now + settings.noticeMinutes * 60_000;
  const until = now + settings.daysAhead * 86_400_000;
  const unavailable: string[] = [];
  if (start >= until) return { slots: {}, status: 'no_available_times', unavailable };
  const busy = await readSchedules(
    tx,
    schema,
    caller,
    candidates,
    new Date(start),
    new Date(until),
  );
  const schedules = candidates.flatMap((candidate) => {
    const intervals = busy.get(candidate.member);
    if (intervals) return [{ ...candidate, busy: intervals }];
    unavailable.push(candidate.member);
    return [];
  });
  const selected =
    preference.member && settings.members
      ? settings.members[memberHandleIndex(settings.members, preference.member)]?.member
      : undefined;
  const found = selectCustomerTimes(
    settings,
    preference,
    timeZone,
    start,
    until,
    selected ? schedules.filter((s) => s.member === selected) : schedules,
  );
  return { ...found, unavailable };
}

/** Whether a whole appointment starting at this instant is one the settings offer. */
export function inHours(
  settings: Pick<FindTimes, 'timeZone' | 'hours' | 'durationMinutes' | 'stepMinutes'>,
) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: settings.timeZone,
    hourCycle: 'h23',
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
  });
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return (time: number) => {
    const local = Object.fromEntries(
      formatter.formatToParts(time).map(({ type, value }) => [type, value]),
    );
    const minute = Number(local.hour) * 60 + Number(local.minute);
    return (
      time % 60_000 === 0 &&
      settings.hours.some(
        (hours) =>
          hours.days.includes(weekdays.indexOf(local.weekday ?? '')) &&
          minute >= hours.start &&
          minute + settings.durationMinutes <= hours.end &&
          (minute - hours.start) % settings.stepMinutes === 0,
      )
    );
  };
}

export function selectCustomerTimes(
  settings: FindTimes,
  preference: TimePreference,
  timeZone: string,
  start: number,
  until: number,
  schedules: { member: string; calendar: boolean; busy: CalendarInterval[] }[],
) {
  const open = inHours(settings);
  const customerFormatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
  });
  const days = new Map<string, Slot[]>();
  let anyFree = false;
  const available = schedules.map((schedule) => ({
    ...schedule,
    intervals: schedule.busy.map(({ start, end }) => ({
      start: Date.parse(start),
      end: Date.parse(end),
    })),
  }));
  const duration = settings.durationMinutes * 60_000;
  const slots: Record<string, Slot> = {};
  // Walk real instants, deriving schedule offsets in the account's time zone.
  // This skips nonexistent local times and distinguishes repeated instants.
  for (let time = Math.ceil(start / 60_000) * 60_000; time + duration <= until; time += 60_000) {
    if (!open(time)) continue;
    const end = time + duration;
    const owner = available.find(
      (schedule) =>
        !schedule.intervals.some((interval) => interval.start < end && interval.end > time),
    );
    if (!owner) continue;
    anyFree = true;
    const customer = Object.fromEntries(
      customerFormatter.formatToParts(time).map(({ type, value }) => [type, value]),
    );
    const date = `${customer.year}-${customer.month}-${customer.day}`;
    const hour = Number(customer.hour);
    const part = hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening';
    if (
      (preference.fromDate && date < preference.fromDate) ||
      (preference.toDate && date > preference.toDate) ||
      (preference.timeOfDay && part !== preference.timeOfDay)
    )
      continue;
    const day = days.get(date) ?? [];
    if (day.length >= 5) continue;
    day.push({
      start: new Date(time).toISOString(),
      end: new Date(end).toISOString(),
      accountOwner: owner.member,
      calendar: owner.calendar,
    });
    days.set(date, day);
    if (days.size === 5) break;
  }
  // Offer one time per day first, then fill the remaining choices.
  for (let i = 0; i < 5; i++) {
    for (const day of days.values()) {
      const slot = day[i];
      if (slot) slots[randomUUID()] = slot;
      if (Object.keys(slots).length === 5) break;
    }
    if (Object.keys(slots).length === 5) break;
  }
  return {
    slots,
    status: Object.keys(slots).length
      ? 'available'
      : anyFree
        ? 'no_matching_times'
        : 'no_available_times',
  };
}

export async function slotStillFree(
  tx: Tx,
  schema: CompiledSchema,
  caller: Caller,
  slot: Slot,
  ignore: readonly string[] = [],
) {
  if (Date.parse(slot.start) < Date.now()) return false;
  const calendar = slot.calendar !== false;
  if (!calendar && !hasBlockingObjects(schema)) return false;
  const member = slot.accountOwner;
  const schedules = await readSchedules(
    tx,
    schema,
    caller,
    [{ member, calendar }],
    new Date(slot.start),
    new Date(slot.end),
    ignore,
  );
  return schedules.get(member)?.length === 0;
}
