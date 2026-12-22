import { msg, t } from '@lingui/core/macro';
import {
  type CalendarAvailability,
  type CalendarObjectItem,
  type CalendarQuery,
  type CalendarResponse,
  type CalendarResult,
  calendarDayStart,
  type MemberReferences,
} from '@retainer/shared';
import { queryOptions } from '@tanstack/react-query';
import { api } from '../../api/client.js';
import { readWithStaleData } from '../../api/read-errors.js';
import { formatFor, uiLocaleOf, wordsLocale } from '../../locales/format.js';
import { calendarEntryLabel } from '../../ui/calendar.js';
import { CALENDAR_COLORS, type CalendarColor, identityHash, objectColor } from '../../ui/colors.js';
import { englishI18n } from '../records/words.js';
import { calendarLayer, objectLayer } from './layers.js';

export type CalendarPeriod = 'month' | 'week' | 'day' | 'agenda';
export type Calendar = CalendarResult['calendars'][number];
export type Meeting = {
  key: string;
  id?: string;
  label: string;
  calendars: Calendar[];
  objectLabel?: string;
  blocking?: string;
  from: string;
  to: string;
  allDay?: boolean;
  dates?: [string, string];
  /** The colour of its first calendar; Busy blocks have none. */
  color?: CalendarColor;
  /** The member's response on the calendar the meeting is coloured by; none draws as accepted. */
  response?: Extract<CalendarResponse, 'tentative' | 'needs_action'>;
};
export type CalendarDayData = { date: string; start: number; end: number; items: Meeting[] };
export type Slot = { start: string; end: string };

export const MINUTE = 60_000;
export const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
export const utcDate = (date: string) => new Date(`${date}T00:00:00Z`);
export const stepDay = (date: string, days: number) =>
  new Date(+utcDate(date) + days * 86_400_000).toISOString().slice(0, 10);
const labelFormatters = new Map<string, Intl.DateTimeFormat>();
function labelFormatter(options: Intl.DateTimeFormatOptions, i18n = englishI18n()) {
  const locale = wordsLocale(uiLocaleOf(i18n), navigator.language);
  const key = JSON.stringify([locale, options]);
  let formatter = labelFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' });
    labelFormatters.set(key, formatter);
  }
  return formatter;
}
export function dateLabel(date: string, options: Intl.DateTimeFormatOptions, i18n = englishI18n()) {
  return labelFormatter(options, i18n).format(utcDate(date));
}
/** A range of civil dates, such as "Dec 6 – 12, 2026". */
export function dateRangeLabel(
  first: string,
  last: string,
  options: Intl.DateTimeFormatOptions,
  i18n = englishI18n(),
) {
  return labelFormatter(options, i18n).formatRange(utcDate(first), utcDate(last));
}
/** Whole days from one civil date to another. */
export const daysBetween = (from: string, to: string) =>
  Math.round((+utcDate(to) - +utcDate(from)) / 86_400_000);

const dateFormatters = new Map<string, Intl.DateTimeFormat>();
const localFormatters = new Map<string, Intl.DateTimeFormat>();
const timeFormatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(
  cache: Map<string, Intl.DateTimeFormat>,
  zone: string,
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions,
) {
  const cached = cache.get(zone);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat(locale, { ...options, timeZone: zone });
  cache.set(zone, formatter);
  return formatter;
}

function localParts(value: Date | string, timeZone: string, includeTime = false) {
  const formatter = formatterFor(
    includeTime ? localFormatters : dateFormatters,
    timeZone,
    'en-CA',
    {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      ...(includeTime ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } : {}),
    },
  );
  const parts = formatter.formatToParts(new Date(value));
  return Object.fromEntries(parts.map(({ type, value }) => [type, value]));
}

export function civil(value: Date | string, zone: string) {
  const { year, month, day } = localParts(value, zone);
  return `${year}-${month}-${day}`;
}

export function localDateTime(value: Date | string, zone: string) {
  const { year, month, day, hour, minute } = localParts(value, zone, true);
  return `${year}-${month}-${day}T${hour}:${minute}`;
}

/** Weeks start on Sunday. */
const firstOfWeek = (date: string) => stepDay(date, -utcDate(date).getUTCDay());
const monthAt = (date: string, offset: number, day = 1) =>
  new Date(Date.UTC(utcDate(date).getUTCFullYear(), utcDate(date).getUTCMonth() + offset, day))
    .toISOString()
    .slice(0, 10);

export function moveDate(date: string, period: CalendarPeriod, direction: number) {
  if (period !== 'month') return stepDay(date, direction * (period === 'day' ? 1 : 7));
  const last = Number(monthAt(date, direction + 1, 0).slice(-2));
  return monthAt(date, direction, Math.min(last, Number(date.slice(-2))));
}

export function visibleDates(date: string, period: CalendarPeriod) {
  if (period === 'day') return [date];
  const start = firstOfWeek(period === 'month' ? monthAt(date, 0) : date);
  const end = period === 'month' ? stepDay(firstOfWeek(monthAt(date, 1, 0)), 7) : stepDay(start, 7);
  const days: string[] = [];
  for (let day = start; day < end; day = stepDay(day, 1)) days.push(day);
  return days;
}

export function dayBounds(date: string, zone: string) {
  return {
    start: Date.parse(calendarDayStart(date, zone)),
    end: Date.parse(calendarDayStart(stepDay(date, 1), zone)),
  };
}

export function calendarQuery(
  workspace: string,
  days: string[],
  zone: string,
  members: string[],
  objects = false,
) {
  const input: CalendarQuery = {
    from: calendarDayStart(days[0] as string, zone),
    to: calendarDayStart(stepDay(days.at(-1) as string, 1), zone),
    ...(members.length ? { members } : {}),
    ...(objects && { objectTimeZone: zone, includeLinkedObjects: true }),
  };
  return queryOptions({
    queryKey: [workspace, 'calendars', input],
    queryFn: (context) => readWithStaleData(context, () => api.getCalendar(input, context.signal)),
    staleTime: 60_000,
    refetchInterval: 60_000,
  });
}

/** The member's own calendar comes first, so a shared meeting takes its colour. */
export function calendarItems(
  calendars: Calendar[],
  member?: string,
  i18n = englishI18n(),
  records: CalendarObjectItem[] = [],
  members: MemberReferences = {},
  display: { hidden?: ReadonlySet<string>; selectedMembers?: readonly string[] } = {},
): Meeting[] {
  const meetings = new Map<string, Meeting>();
  const busy: Meeting[] = [];
  const colors = calendarColors(calendars, member);
  const ordered = [...calendars].sort(
    (a, b) => Number(b.owner === member) - Number(a.owner === member) || a.id.localeCompare(b.id),
  );
  for (const calendar of ordered) {
    if (display.hidden?.has(calendarLayer(calendar.id))) continue;
    for (const entry of calendar.entries ?? []) {
      const existing = meetings.get(entry.id);
      if (existing) {
        existing.calendars.push(calendar);
        continue;
      }
      meetings.set(entry.id, {
        key: entry.id,
        id: entry.id,
        label: entry.title,
        calendars: [calendar],
        color: colors.get(calendar.id),
        from: entry.startsAt,
        to: entry.endsAt,
        allDay: entry.allDay,
        ...(entry.response === 'tentative' || entry.response === 'needs_action'
          ? { response: entry.response }
          : {}),
        dates: entry.allDay
          ? [
              civil(entry.startsAt, entry.timeZone ?? 'UTC'),
              civil(entry.endsAt, entry.timeZone ?? 'UTC'),
            ]
          : undefined,
      });
    }
    for (const block of calendar.busyBlocks ?? []) {
      busy.push({
        key: `${calendar.id}:busy:${block.start}`,
        label: t(i18n)`Busy`,
        calendars: [calendar],
        from: block.start,
        to: block.end,
      });
    }
  }
  const overlays: Meeting[] = records
    .filter(
      (record) =>
        (!record.linkedEntryId || !meetings.has(record.linkedEntryId)) &&
        !display.hidden?.has(objectLayer(record.object)) &&
        (!display.selectedMembers ||
          !record.assignedMembers?.length ||
          record.assignedMembers.some((id) => display.selectedMembers?.includes(id))),
    )
    .map((record) => ({
      key: record.id,
      id: record.id,
      label: record.title,
      calendars: [],
      objectLabel: record.objectLabel,
      ...(record.blocks && { blocking: blockingLabel(record, members, i18n) }),
      color: objectColor(record.object),
      from: record.startsAt,
      to: record.endsAt,
      ...(record.dates && { allDay: true, dates: record.dates }),
    }));
  return [...meetings.values(), ...busy, ...overlays].sort(
    (a, b) => Number(!!b.allDay) - Number(!!a.allDay) || Date.parse(a.from) - Date.parse(b.from),
  );
}

/** The connection prompt already explains missing coverage for the signed-in person. */
export function availabilityWarnings(availability: CalendarAvailability[], member?: string) {
  return availability
    .filter((item) => item.coverage === 'unknown')
    .filter((item) => !(item.kind === 'member' && item.id === member && item.reason === 'missing'));
}

export function calendarDays(dates: string[], zone: string, items: Meeting[]): CalendarDayData[] {
  return dates.map((date) => {
    const { start, end } = dayBounds(date, zone);
    return { date, start, end, items: meetingsOn(date, start, end, items) };
  });
}

export function meetingsOn(day: string, start: number, end: number, items: Meeting[]) {
  return items.filter((item) => {
    if (item.dates) return item.dates[0] <= day && item.dates[1] > day;
    const from = Date.parse(item.from);
    const to = Date.parse(item.to);
    return from < end && (to > start || (from === to && from >= start));
  });
}

// `isDayItem` and `daySpan` are ported from CalendarKit Pro's `isDayEvent` and
// `dayEventSpan` (src/core/allDay.ts, https://github.com/Zesor/calendarkit-pro).
// Copyright (c) 2024 Zesor, MIT License; see packages/web/THIRD_PARTY.md.

/** Timed items lasting at least this long go to the all-day row, as in Google Calendar. */
const DAY_ITEM_MIN_MS = 24 * 60 * MINUTE;

/** Whether an item belongs in the all-day row: all-day, or timed and 24 hours or more. */
export function isDayItem(item: Meeting) {
  return !!item.allDay || Date.parse(item.to) - Date.parse(item.from) >= DAY_ITEM_MIN_MS;
}

/**
 * The first and last date a day item covers. All-day items keep their calendar
 * dates; a long timed item follows the display zone and its last day is the date
 * of `to - 1 ms`, so ending at midnight doesn't spill into the next day.
 */
export function daySpan(item: Meeting, zone: string): { first: string; last: string } {
  if (item.dates) {
    const [first, end] = item.dates;
    return { first, last: laterDate(first, stepDay(end, -1)) };
  }
  const first = civil(item.from, zone);
  const last = civil(new Date(Math.max(Date.parse(item.from), Date.parse(item.to) - 1)), zone);
  return { first, last: laterDate(first, last) };
}

const laterDate = (a: string, b: string) => [a, b].sort()[1] as string;

/** A long timed item that doesn't start at midnight shows its start before the title. */
export function dayItemLabel(item: Meeting, zone: string) {
  if (item.allDay || localDateTime(item.from, zone).endsWith('T00:00')) return item.label;
  return `${meetingStart(item.from, zone)} ${item.label}`;
}

export function timedBlocks(items: Meeting[], start: number, end: number) {
  const total = (end - start) / MINUTE;
  return items
    .filter((item) => !isDayItem(item))
    .map((item) => {
      const top = Math.max(0, (Date.parse(item.from) - start) / MINUTE);
      const bottom = Math.min(total, (Date.parse(item.to) - start) / MINUTE);
      return { item, top, bottom };
    });
}

function clockFormat(zone: string) {
  return formatterFor(timeFormatters, zone, undefined, { timeStyle: 'short' });
}

export function meetingStart(from: string, zone: string) {
  return clockFormat(zone).format(new Date(from));
}

export function meetingTime(from: string, to: string, zone: string, i18n = englishI18n()) {
  const format = clockFormat(zone);
  const start = new Date(from);
  const end = new Date(to);
  if (+start === +end) return format.format(start);
  const localStart = localDateTime(start, zone);
  const localEnd = localDateTime(end, zone);
  const elapsedMinutes = Math.floor(+end / MINUTE) - Math.floor(+start / MINUTE);
  const wallMinutes = (Date.parse(`${localEnd}Z`) - Date.parse(`${localStart}Z`)) / MINUTE;
  if (localStart.slice(0, 10) === localEnd.slice(0, 10) && elapsedMinutes === wallMinutes)
    return format.formatRange(start, end);
  const full = formatFor(i18n);
  const stamp = (date: Date) =>
    full.timestamp(
      date,
      { month: 'short', day: 'numeric', timeZone: zone },
      { hour: 'numeric', minute: '2-digit', timeZoneName: 'short', timeZone: zone },
    );
  return `${stamp(start)} – ${stamp(end)}`;
}

export function meetingTimeLabel(item: Meeting, zone: string, i18n = englishI18n()) {
  if (!item.allDay) return meetingTime(item.from, item.to, zone, i18n);
  const { first, last } = daySpan(item, zone);
  if (first === last) return t(i18n)`All day`;
  return t(i18n)`All day, ${dateRangeLabel(first, last, { month: 'short', day: 'numeric' }, i18n)}`;
}

/** How a response is named, where it changes how a meeting is drawn (§8). */
export const responseLabels = {
  tentative: msg`Tentative`,
  needs_action: msg`No response`,
} as const;

/** Where an item comes from: its object, or the calendars it is on. */
export const meetingSource = (item: Meeting) =>
  item.objectLabel ?? item.calendars.map(({ name }) => name).join(', ');

export function meetingTitle(item: Meeting, time: string, i18n = englishI18n()) {
  const label = calendarEntryLabel(item.label, time, meetingSource(item));
  return item.response ? `${label}, ${i18n._(responseLabels[item.response])}` : label;
}

/** A Busy block's accessible name: its time and calendar, never its details. */
export function busyTitle(item: Meeting, time: string, i18n = englishI18n()) {
  return t(
    i18n,
  )`Busy, ${time}, from ${item.calendars.map(({ name }) => name).join(', ')}. Only the time is shared.`;
}

/** Other calendars start on one of these (coral, teal, violet, amber), never a green. */
const FIRST_PICKS = 4;

/**
 * One colour per calendar, used everywhere it appears. The member's own
 * calendar is blue. Every other calendar starts from a hash of its ID over the
 * four colours after blue and, when a calendar with a lower ID (or the
 * member's own) already took that colour, moves to the next free one in
 * `CALENDAR_COLORS` order. Past eight calendars, colours repeat.
 */
export function calendarColors(calendars: Calendar[], member?: string) {
  const colors = new Map<string, CalendarColor>();
  const taken = new Set<CalendarColor>();
  const own = CALENDAR_COLORS[0];
  const mine = (calendar: Calendar) => !!member && calendar.owner === member;
  // The member's own calendars first, then by ID: a lower ID keeps its colour.
  const ordered = [...calendars].sort(
    (a, b) => Number(mine(b)) - Number(mine(a)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  for (const calendar of ordered) {
    if (colors.has(calendar.id)) continue;
    // One own calendar is blue; any other own calendar takes a colour like a teammate's.
    const start =
      mine(calendar) && !taken.has(own) ? 0 : 1 + (identityHash(calendar.id) % FIRST_PICKS);
    const rotated = CALENDAR_COLORS.map(
      (_, step) => CALENDAR_COLORS[(start + step) % CALENDAR_COLORS.length] as CalendarColor,
    );
    const color =
      rotated.find((candidate) => !taken.has(candidate)) ?? (rotated[0] as CalendarColor);
    colors.set(calendar.id, color);
    taken.add(color);
  }
  return colors;
}

export function slotDefaults(instant: number, zone: string): Slot {
  return {
    start: localDateTime(new Date(instant), zone),
    end: localDateTime(new Date(instant + 30 * MINUTE), zone),
  };
}

/** A wall time can occur zero, one or two times on a transition day. */
function matchingInstants(local: string, zone: string) {
  const { start, end } = dayBounds(local.slice(0, 10), zone);
  if (start >= end) return [];
  const target = Date.parse(`${local}Z`);
  const naive = (instant: number) => Date.parse(`${localDateTime(new Date(instant), zone)}Z`);
  const offsets = new Set([naive(start) - start, naive(end - MINUTE) - (end - MINUTE)]);
  return [...offsets]
    .map((offset) => target - offset)
    .filter(
      (instant) =>
        Number.isFinite(instant) && instant >= start && instant < end && naive(instant) === target,
    );
}

export function scheduleDraft(start: string, end: string, zone: string, i18n = englishI18n()) {
  if (!start || !end)
    return {
      error: t(i18n)`Choose a start and end time.`,
      errorCode: 'missing_time' as const,
      field: start ? ('end' as const) : ('start' as const),
    };
  const from = matchingInstants(start, zone);
  const to = matchingInstants(end, zone);
  if (from.length !== 1 || to.length !== 1)
    return {
      error: t(i18n)`This time is skipped or repeated in this time zone. Choose another time.`,
      errorCode: 'invalid_local_time' as const,
      field: from.length !== 1 ? ('start' as const) : ('end' as const),
    };
  if (Number(to[0]) <= Number(from[0]))
    return {
      error: t(i18n)`Choose an end time after the start.`,
      errorCode: 'end_before_start' as const,
      field: 'end' as const,
    };
  return {
    text: `Help me schedule a meeting from ${start.replace('T', ' ')} to ${end.replace('T', ' ')} (${zone}).`,
  };
}

export function blockingLabel(
  item: CalendarObjectItem,
  members: MemberReferences,
  i18n = englishI18n(),
) {
  const names = item.blocks?.map((id) => members[id]?.name ?? t(i18n)`Unknown member`).join(', ');
  if (names) return t(i18n)`Blocks ${names}'s time`;
  if (item.notBlocking === 'no_member') return t(i18n)`Does not block time: nobody is assigned.`;
  if (item.notBlocking === 'member_left')
    return t(i18n)`Does not block time: the assigned member has no access.`;
  if (item.notBlocking === 'no_length')
    return t(i18n)`Does not block time: it has no end or duration.`;
  if (item.blocks) return t(i18n)`Time is determined by the linked meeting.`;
}
