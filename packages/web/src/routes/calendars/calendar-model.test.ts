import type { CalendarAvailability, CalendarObjectItem } from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import { CALENDAR_COLORS } from '../../ui/colors.js';
import { layoutDayRow } from './all-day.js';
import {
  availabilityWarnings,
  type Calendar,
  calendarColors,
  calendarItems,
  calendarQuery,
  civil,
  dayBounds,
  dayItemLabel,
  daySpan,
  isDayItem,
  type Meeting,
  meetingsOn,
  meetingTime,
  meetingTimeLabel,
  meetingTitle,
  moveDate,
  scheduleDraft,
  timedBlocks,
  visibleDates,
} from './calendar-model.js';
import { calendarLayer, objectLayer } from './layers.js';
import { layoutColumns } from './overlap.js';

const ny = 'America/New_York';
const hour = 3_600_000;
const meeting = (id: string, startsAt: string, endsAt: string) => ({
  id,
  title: id,
  startsAt,
  endsAt,
  allDay: false,
  timeZone: null,
  status: 'confirmed',
});
const calendar = (id: string, entries: Calendar['entries']): Calendar => ({
  id,
  entries,
  name: id,
  kind: 'member',
  connected: true,
  freshness: 'fresh',
  timeZone: null,
  syncedAt: null,
  coveredFrom: null,
  coveredTo: null,
});

describe('workspace calendar', () => {
  it('shares the Week request with Agenda and computes local range boundaries', () => {
    const zone = 'Asia/Jerusalem';
    const date = '2026-11-30';
    expect(civil('2026-11-29T23:00:00Z', zone)).toBe(date);
    const week = calendarQuery('w', visibleDates(date, 'week'), zone, ['me']);
    const agenda = calendarQuery('w', visibleDates(date, 'agenda'), zone, ['me']);
    expect(week.queryKey).toEqual(agenda.queryKey);
    // Weeks start on Sunday.
    expect(visibleDates(date, 'week')[0]).toBe('2026-11-29');
    expect(visibleDates(date, 'month')[0]).toBe('2026-11-01');
    expect(week.queryKey.at(-1)).toEqual({
      from: '2026-11-28T22:00:00.000Z',
      to: '2026-12-05T22:00:00.000Z',
      members: ['me'],
    });
    expect(moveDate('2028-01-31', 'month', 1)).toBe('2028-02-29');
  });

  it('keeps all-day dates in the source zone through a 23-hour day', () => {
    const date = '2026-03-08';
    const { start, end } = dayBounds(date, ny);
    expect(end - start).toBe(23 * hour);
    const event = {
      ...meeting('All day', new Date(start).toISOString(), new Date(end).toISOString()),
      allDay: true,
      timeZone: ny,
    };
    const items = calendarItems([calendar('Team', [event])]);
    for (const [day, expected] of [
      ['2026-03-07', 0],
      [date, 1],
      ['2026-03-09', 0],
    ] as const) {
      const bounds = dayBounds(day, 'America/Los_Angeles');
      expect(meetingsOn(day, bounds.start, bounds.end, items)).toHaveLength(expected);
    }
  });

  it('spans a multi-day meeting in one lane and reuses a lane after it ends', () => {
    const entries = [
      { ...meeting('Offsite', '2026-12-01T00:00:00Z', '2026-12-03T00:00:00Z'), allDay: true },
      { ...meeting('Holiday', '2026-12-02T00:00:00Z', '2026-12-03T00:00:00Z'), allDay: true },
      { ...meeting('Workshop', '2026-12-03T00:00:00Z', '2026-12-04T00:00:00Z'), allDay: true },
    ];
    const items = calendarItems([calendar('Mine', entries)]);
    const dates = ['2026-12-01', '2026-12-02', '2026-12-03'];
    expect(
      layoutDayRow(dates, items, 'UTC').segments.map(({ item, start, span, lane }) => [
        item.id,
        start,
        start + span - 1,
        lane,
      ]),
    ).toEqual([
      ['Offsite', 0, 1, 0],
      ['Holiday', 1, 1, 1],
      ['Workshop', 2, 2, 0],
    ]);
  });

  it('gives repeated hours distinct positions during the fall transition', () => {
    const { start, end } = dayBounds('2026-11-01', ny);
    expect(end - start).toBe(25 * hour);
    const events = calendarItems([
      calendar('Team', [
        meeting('Early', '2026-11-01T05:30:00Z', '2026-11-01T05:50:00Z'),
        meeting('Late', '2026-11-01T06:30:00Z', '2026-11-01T06:50:00Z'),
      ]),
    ]);
    expect(timedBlocks(events, start, end).map(({ top }) => top)).toEqual([90, 150]);
    const range = meetingTime('2026-11-01T05:30:00Z', '2026-11-01T06:50:00Z', ny);
    expect(range).toContain('EDT');
    expect(range).toContain('EST');
  });

  it('renders shared meetings once and sizes only true clusters of overlapping cards', () => {
    const { start, end } = dayBounds('2026-12-01', 'UTC');
    const first = meeting('First', '2026-12-01T08:00:00Z', '2026-12-01T09:30:00Z');
    const second = meeting('Second', '2026-12-01T09:00:00Z', '2026-12-01T10:00:00Z');
    const third = meeting('Third', '2026-12-01T11:00:00Z', '2026-12-01T12:00:00Z');
    const privateBlock = { start: first.startsAt, end: second.endsAt };
    const items = calendarItems([
      {
        ...calendar('Mine', [first, second, third]),
        busyBlocks: [privateBlock],
      },
      calendar('Theirs', [first]),
    ]);
    expect(
      items.filter((item) => item.id === 'First').map((item) => item.calendars.map(({ id }) => id)),
    ).toEqual([['Mine', 'Theirs']]);
    expect(items.filter((item) => !item.id)).toHaveLength(1);
    const meetings = timedBlocks(items, start, end).filter(({ item }) => item.id);
    expect(
      layoutColumns(meetings).blocks.map(({ item, column, columns }) => [item.id, column, columns]),
    ).toEqual([
      ['First', 0, 2],
      ['Second', 1, 2],
      ['Third', 0, 1],
    ]);
  });

  it("lists the member's own calendar first on a shared meeting", () => {
    const shared = meeting('Shared', '2026-12-01T08:00:00Z', '2026-12-01T09:00:00Z');
    const items = calendarItems(
      [
        { ...calendar('Anna', [shared]), owner: 'anna' },
        { ...calendar('Zoe', [shared]), owner: 'zoe' },
      ],
      'zoe',
    );
    expect(items[0]?.calendars.map(({ id }) => id)).toEqual(['Zoe', 'Anna']);
  });

  it.each([
    ['2026-03-08T02:30', '2026-03-08T04:00'],
    ['2026-11-01T01:30', '2026-11-01T02:00'],
  ])('refuses to draft an ambiguous or missing time at %s', (start, end) => {
    expect(scheduleDraft(start, end, ny)).toHaveProperty('error');
  });

  it('writes both civil dates and the named zone to a draft, with an increasing range', () => {
    expect(scheduleDraft('2026-12-01T23:45', '2026-12-02T00:15', ny)).toEqual({
      text: 'Help me schedule a meeting from 2026-12-01 23:45 to 2026-12-02 00:15 (America/New_York).',
    });
    expect(scheduleDraft('2026-12-01T09:00', '2026-12-01T08:00', ny)).toHaveProperty('error');
  });
});

describe('long events and the all-day row', () => {
  const at = (from: string, to: string, allDay = false) =>
    calendarItems([
      calendar('Mine', [{ ...meeting('Item', from, to), allDay, timeZone: 'UTC' }]),
    ])[0];
  const item = (from: string, to: string) => at(from, to) as NonNullable<ReturnType<typeof at>>;

  it('sends 24 hours or more to the row and keeps shorter items in the grid', () => {
    expect(isDayItem(item('2026-12-06T09:00:00Z', '2026-12-07T09:00:00Z'))).toBe(true);
    expect(isDayItem(item('2026-12-06T09:00:00Z', '2026-12-07T08:59:00Z'))).toBe(false);
    expect(isDayItem(item('2026-12-06T22:00:00Z', '2026-12-07T02:00:00Z'))).toBe(false);
    const { start, end } = dayBounds('2026-12-06', 'UTC');
    const crossing = item('2026-12-06T22:00:00Z', '2026-12-07T02:00:00Z');
    expect(timedBlocks([crossing], start, end)).toHaveLength(1);
    expect(timedBlocks([item('2026-12-06T00:00:00Z', '2026-12-08T00:00:00Z')], start, end)).toEqual(
      [],
    );
  });

  it('covers the days of a long timed item in the display zone, not the day it ends at midnight', () => {
    // CityKids: 00:00 Dec 6 to 00:00 Dec 8.
    const cityKids = item('2026-12-06T00:00:00Z', '2026-12-08T00:00:00Z');
    expect(daySpan(cityKids, 'UTC')).toEqual({ first: '2026-12-06', last: '2026-12-07' });
    expect(dayItemLabel(cityKids, 'UTC')).toBe('Item');
    // In New York the same instants start on Dec 5 at 7 PM.
    expect(daySpan(cityKids, ny)).toEqual({ first: '2026-12-05', last: '2026-12-07' });
    const flight = item('2026-12-06T10:00:00Z', '2026-12-07T12:00:00Z');
    expect(daySpan(flight, 'UTC')).toEqual({ first: '2026-12-06', last: '2026-12-07' });
    expect(dayItemLabel(flight, 'UTC')).toMatch(/^10:00\sAM Item$/);
  });

  it('sends a long Busy block to the row', () => {
    const [trip] = calendarItems([
      {
        ...calendar('Theirs', []),
        busyBlocks: [{ start: '2026-12-06T00:00:00Z', end: '2026-12-09T00:00:00Z' }],
      },
    ]);
    expect(trip?.id).toBeUndefined();
    expect(isDayItem(trip as NonNullable<typeof trip>)).toBe(true);
    expect(daySpan(trip as NonNullable<typeof trip>, 'UTC')).toEqual({
      first: '2026-12-06',
      last: '2026-12-08',
    });
  });

  it('names the dates of a multi-day all-day item, never shifted by the zone', () => {
    const holiday = at('2026-12-06T00:00:00Z', '2026-12-08T00:00:00Z', true);
    const single = at('2026-12-06T00:00:00Z', '2026-12-07T00:00:00Z', true);
    for (const zone of ['UTC', ny]) {
      expect(meetingTimeLabel(holiday as Meeting, zone)).toMatch(/^All day, Dec 6\s–\s7$/);
      expect(meetingTimeLabel(single as Meeting, zone)).toBe('All day');
    }
  });

  it('keeps all-day dates whatever the display zone', () => {
    const holiday = at('2026-12-06T00:00:00Z', '2026-12-08T00:00:00Z', true);
    for (const zone of ['UTC', ny, 'Asia/Tokyo'])
      expect(daySpan(holiday as NonNullable<typeof holiday>, zone)).toEqual({
        first: '2026-12-06',
        last: '2026-12-07',
      });
  });
});

describe('calendar colours', () => {
  const owned = (id: string, owner: string) => ({ ...calendar(id, []), owner });
  const ids = Array.from({ length: 8 }, (_, index) => `calendar-${index}-${index * 7919}`);

  it("gives the member's own calendar a fixed colour", () => {
    const colors = calendarColors([owned('zzz', 'me'), owned('aaa', 'eli')], 'me');
    expect(colors.get('zzz')).toBe(CALENDAR_COLORS[0]);
    expect(colors.get('aaa')).not.toBe(CALENDAR_COLORS[0]);
  });

  it('is stable for a calendar across reloads and teammate order', () => {
    const calendars = ids.map((id, index) => owned(id, `person-${index}`));
    const first = calendarColors(calendars, 'person-0');
    const reversed = calendarColors([...calendars].reverse(), 'person-0');
    expect([...reversed.entries()].sort()).toEqual([...first.entries()].sort());
    expect(calendarColors(calendars, 'person-0')).toEqual(first);
  });

  it('starts other calendars on the four colours after the fixed one', () => {
    const calendars = ids.slice(0, 3).map((id, index) => owned(id, `person-${index}`));
    for (const color of calendarColors(calendars, 'person-0').values())
      expect(CALENDAR_COLORS.slice(0, 5)).toContain(color);
  });

  it('gives only one of the member’s own calendars the fixed colour', () => {
    const colors = calendarColors([owned('own-b', 'me'), owned('own-a', 'me')], 'me');
    expect(colors.get('own-a')).toBe(CALENDAR_COLORS[0]);
    expect(colors.get('own-b')).not.toBe(CALENDAR_COLORS[0]);
  });

  it('never repeats a colour among up to eight calendars on screen', () => {
    for (let count = 1; count <= 8; count += 1) {
      const calendars = ids.slice(0, count).map((id, index) => owned(id, `person-${index}`));
      const colors = calendarColors(calendars, 'person-3');
      expect(new Set(colors.values()).size).toBe(count);
    }
  });

  it('colours a shared meeting by the member’s calendar and takes that calendar’s response', () => {
    const shared = meeting('Shared', '2026-12-01T08:00:00Z', '2026-12-01T09:00:00Z');
    const [item] = calendarItems(
      [
        { ...owned('Anna', 'anna'), entries: [{ ...shared, response: 'needs_action' }] },
        { ...owned('Zoe', 'zoe'), entries: [{ ...shared, response: 'tentative' }] },
      ],
      'zoe',
    );
    expect(item?.color).toBe(CALENDAR_COLORS[0]);
    expect(item?.response).toBe('tentative');
    expect(meetingTitle(item as NonNullable<typeof item>, '8:00 – 9:00 AM')).toBe(
      'Shared, 8:00 – 9:00 AM, Zoe, Anna, Tentative',
    );
  });

  it('draws accepted and organizer meetings the plain way and names each response', () => {
    const entries = (['accepted', undefined, 'needs_action', 'tentative'] as const).map(
      (response, index) => ({
        ...meeting(`M${index}`, `2026-12-01T0${index}:00:00Z`, `2026-12-01T0${index}:30:00Z`),
        ...(response ? { response } : {}),
      }),
    );
    const items = calendarItems([calendar('Mine', entries)]);
    expect(items.map(({ response }) => response)).toEqual([
      undefined,
      undefined,
      'needs_action',
      'tentative',
    ]);
    expect(items.map((item) => meetingTitle(item, 't').split(', ').at(-1))).toEqual([
      'Mine',
      'Mine',
      'No response',
      'Tentative',
    ]);
  });
});

it('shows a record marker at its actual time and names its object', () => {
  const startsAt = '2030-02-14T12:00:00.000Z';
  const items = calendarItems([], undefined, undefined, [
    {
      id: 'record',
      title: 'Send contract',
      objectId: 'object',
      object: 'task',
      objectLabel: 'Tasks',
      startsAt,
      endsAt: startsAt,
    },
  ]);
  const bounds = dayBounds('2030-02-14', 'UTC');
  expect(meetingsOn('2030-02-14', bounds.start, bounds.end, items)).toEqual(items);
  expect(meetingTitle(items[0]!, '12:00 PM')).toContain('Tasks');
});

describe('calendar layers', () => {
  const start = '2030-02-14T12:00:00Z';
  const end = '2030-02-14T13:00:00Z';
  const record = (id: string, assignedMembers?: string[]): CalendarObjectItem => ({
    id,
    title: id,
    objectId: 'object',
    object: 'appointment',
    objectLabel: 'Appointments',
    startsAt: start,
    endsAt: end,
    ...(assignedMembers && { assignedMembers, blocks: [] }),
  });

  it('scopes record layers by current assignment, including markers and linked records', () => {
    const records = [
      record('mine', ['me']),
      { ...record('linked', ['teammate']), blocks: [] },
      { ...record('marker', ['teammate']), endsAt: start, notBlocking: 'no_length' as const },
      record('shared', ['me', 'teammate']),
      record('unassigned', []),
      { ...record('former', []), notBlocking: 'member_left' as const },
      record('no setting'),
    ];
    const ids = (selectedMembers?: string[]) =>
      calendarItems([], 'me', undefined, records, {}, { selectedMembers }).map(({ id }) => id);
    expect(ids(['me'])).toEqual(['mine', 'shared', 'unassigned', 'former', 'no setting']);
    expect(ids(['me', 'teammate'])).toEqual(records.map(({ id }) => id));
    expect(ids()).toEqual(records.map(({ id }) => id));
  });

  it('hides objects, private busy blocks and calendar entries, preserving shared entries and colors', () => {
    const shared = meeting('shared', start, end);
    const calendars = [
      {
        ...calendar('mine', [shared, meeting('private to mine', start, end)]),
        owner: 'me',
        busyBlocks: [{ start, end }],
      },
      calendar('team', [shared]),
    ];
    const records = [record('appointment'), { ...record('task'), object: 'task' }];
    const visible = calendarItems(
      calendars,
      'me',
      undefined,
      records,
      {},
      {
        hidden: new Set([calendarLayer('mine'), objectLayer('appointment')]),
      },
    );
    expect(visible.map(({ id }) => id)).toEqual(['shared', 'task']);
    expect(visible[0]?.calendars.map(({ id }) => id)).toEqual(['team']);
    expect(visible[0]?.color).toBe(calendarColors(calendars, 'me').get('team'));
  });

  it('restores a linked record only when every calendar carrying the meeting is hidden', () => {
    const shared = meeting('shared', start, end);
    const calendars = [calendar('mine', [shared]), calendar('team', [shared])];
    const records = [{ ...record('linked'), linkedEntryId: shared.id }];
    const ids = (hidden: string[]) =>
      calendarItems(calendars, 'me', undefined, records, {}, { hidden: new Set(hidden) }).map(
        ({ id }) => id,
      );
    expect(ids([])).toEqual(['shared']);
    expect(ids([calendarLayer('mine')])).toEqual(['shared']);
    expect(ids([calendarLayer('mine'), calendarLayer('team')])).toEqual(['linked']);
    expect(ids([calendarLayer('mine'), calendarLayer('team'), objectLayer('appointment')])).toEqual(
      [],
    );
  });

  it('suppresses only the signed-in person’s missing coverage warning', () => {
    const unavailable = (
      id: string,
      reason: 'missing' | 'not_ready' | 'stale' | 'outside_window',
    ): CalendarAvailability => ({
      id,
      kind: 'member',
      busy: [],
      coverage: 'unknown',
      reason,
    });
    const own = unavailable('me', 'missing');
    const others = [
      unavailable('teammate', 'missing'),
      unavailable('me', 'not_ready'),
      unavailable('me', 'stale'),
      unavailable('me', 'outside_window'),
    ];
    expect(availabilityWarnings([own], 'me')).toEqual([]);
    expect(availabilityWarnings([own, ...others], 'me')).toEqual(others);
    expect(availabilityWarnings([own])).toEqual([own]);
  });
});
