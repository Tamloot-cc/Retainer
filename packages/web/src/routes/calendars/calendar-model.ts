import { type CalendarQuery, type CalendarResult, calendarDayStart } from '@retainer/shared';
import { queryOptions } from '@tanstack/react-query';
import { api } from '../../api/client.js';
import { calendarEntryLabel } from '../../ui/calendar.js';

export type CalendarPeriod = 'month' | 'week' | 'day' | 'agenda';
export type Calendar = CalendarResult['calendars'][number];
export type Meeting = {
  key: string;
  id?: string;
  label: string;
  calendars: Calendar[];
  from: string;
  to: string;
  allDay?: boolean;
  dates?: [string, string];
};
export type CalendarDayData = { date: string; start: number; end: number; items: Meeting[] };
export type Slot = { start: string; end: string };

export const MINUTE = 60_000;
export const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
export const utcDate = (date: string) => new Date(`${date}T00:00:00Z`);
const stepDay = (date: string, days: number) =>
  new Date(+utcDate(date) + days * 86_400_000).toISOString().slice(0, 10);
const labelFormatters = new Map<string, Intl.DateTimeFormat>();
export function dateLabel(date: string, options: Intl.DateTimeFormatOptions) {
  const key = JSON.stringify(options);
  let formatter = labelFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(undefined, { ...options, timeZone: 'UTC' });
    labelFormatters.set(key, formatter);
  }
  return formatter.format(utcDate(date));
}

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

export function calendarQuery(workspace: string, days: string[], zone: string, members: string[]) {
  const input: CalendarQuery = {
    from: calendarDayStart(days[0] as string, zone),
    to: calendarDayStart(stepDay(days.at(-1) as string, 1), zone),
    ...(members.length ? { members } : {}),
  };
  return queryOptions({
    queryKey: [workspace, 'calendars', input],
    queryFn: ({ signal }) => api.getCalendar(input, signal),
    staleTime: 60_000,
    refetchInterval: 60_000,
  });
}

/** The member's own calendar comes first, so a shared meeting takes its colour. */
export function calendarItems(calendars: Calendar[], member?: string): Meeting[] {
  const meetings = new Map<string, Meeting>();
  const busy: Meeting[] = [];
  const ordered = [...calendars].sort(
    (a, b) => Number(b.owner === member) - Number(a.owner === member) || a.id.localeCompare(b.id),
  );
  for (const calendar of ordered) {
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
        from: entry.startsAt,
        to: entry.endsAt,
        allDay: entry.allDay,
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
        label: 'Busy',
        calendars: [calendar],
        from: block.start,
        to: block.end,
      });
    }
  }
  return [...meetings.values(), ...busy].sort(
    (a, b) => Number(!!b.allDay) - Number(!!a.allDay) || Date.parse(a.from) - Date.parse(b.from),
  );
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
    return from < end && (to > start || (from === to && from === start));
  });
}

/** Assign a lane across the visible dates so a multi-day item is one card. */
export function allDaySpans(days: { items: Meeting[] }[]) {
  const byId = new Map<string, { item: Meeting; first: number; last: number }>();
  days.forEach(({ items }, day) => {
    for (const item of items) {
      if (!item.allDay) continue;
      const span = byId.get(item.key);
      if (span) span.last = day;
      else byId.set(item.key, { item, first: day, last: day });
    }
  });
  const spans = [...byId.values()].sort((a, b) => a.first - b.first || b.last - a.last);
  const laneEnds: number[] = [];
  return spans.map((span) => {
    const free = laneEnds.findIndex((last) => last < span.first);
    const lane = free === -1 ? laneEnds.length : free;
    laneEnds[lane] = span.last;
    return { ...span, lane };
  });
}

export function timedBlocks(items: Meeting[], start: number, end: number) {
  const total = (end - start) / MINUTE;
  return items
    .filter((item) => !item.allDay)
    .map((item) => {
      const top = Math.max(0, (Date.parse(item.from) - start) / MINUTE);
      const bottom = Math.min(total, (Date.parse(item.to) - start) / MINUTE);
      return { item, top, bottom };
    });
}

export function placeMeetings(blocks: ReturnType<typeof timedBlocks>, total: number) {
  const result: (ReturnType<typeof timedBlocks>[number] & {
    lane: number;
    columns: number;
  })[] = [];
  let endOfLane: number[] = [];
  let firstInGroup = 0;
  let groupEnd = 0;
  for (const block of blocks) {
    if (!block.item.id) continue;
    const top = Math.min(block.top, Math.max(0, total - 28));
    const bottom = Math.min(total, Math.max(block.bottom, top + 28));
    if (top >= groupEnd) {
      for (const previous of result.slice(firstInGroup)) previous.columns = endOfLane.length;
      firstInGroup = result.length;
      endOfLane = [];
      groupEnd = 0;
    }
    let lane = endOfLane.findIndex((end) => end <= top);
    if (lane === -1) lane = endOfLane.length;
    endOfLane[lane] = bottom;
    groupEnd = Math.max(groupEnd, bottom);
    result.push({ ...block, top, bottom, lane, columns: 1 });
  }
  for (const previous of result.slice(firstInGroup)) previous.columns = endOfLane.length;
  return result;
}

function clockFormat(zone: string) {
  return formatterFor(timeFormatters, zone, undefined, { timeStyle: 'short' });
}

export function meetingStart(from: string, zone: string) {
  return clockFormat(zone).format(new Date(from));
}

export function meetingTime(from: string, to: string, zone: string) {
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
  const full = new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
    timeZone: zone,
  });
  return `${full.format(start)} – ${full.format(end)}`;
}

export function meetingTimeLabel(item: Meeting, zone: string) {
  return item.allDay ? 'All day' : meetingTime(item.from, item.to, zone);
}

export function meetingTitle(item: Meeting, time: string) {
  return calendarEntryLabel(item.label, time, item.calendars.map(({ name }) => name).join(', '));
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

export function scheduleDraft(start: string, end: string, zone: string) {
  if (!start || !end)
    return {
      error: 'Choose a start and end time.',
      field: start ? ('end' as const) : ('start' as const),
    };
  const from = matchingInstants(start, zone);
  const to = matchingInstants(end, zone);
  if (from.length !== 1 || to.length !== 1)
    return {
      error: 'This time is skipped or repeated in this time zone. Choose another time.',
      field: from.length !== 1 ? ('start' as const) : ('end' as const),
    };
  if (Number(to[0]) <= Number(from[0]))
    return { error: 'Choose an end time after the start.', field: 'end' as const };
  return {
    text: `Help me schedule a meeting from ${start.replace('T', ' ')} to ${end.replace('T', ' ')} (${zone}).`,
  };
}
