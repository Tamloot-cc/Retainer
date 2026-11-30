import { describe, expect, it } from 'vitest';
import {
  allDaySpans,
  type Calendar,
  calendarItems,
  calendarQuery,
  civil,
  dayBounds,
  meetingsOn,
  meetingTime,
  moveDate,
  placeMeetings,
  scheduleDraft,
  timedBlocks,
  visibleDates,
} from './calendar-model.js';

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
  busy: [],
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
    const days = ['2026-12-01', '2026-12-02', '2026-12-03'].map((date) => {
      const { start, end } = dayBounds(date, 'UTC');
      return { items: meetingsOn(date, start, end, items) };
    });
    expect(
      allDaySpans(days).map(({ item, first, last, lane }) => [item.id, first, last, lane]),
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
        busy: [privateBlock],
        busyBlocks: [privateBlock],
      },
      { ...calendar('Theirs', [first]), busy: [privateBlock] },
    ]);
    expect(
      items.filter((item) => item.id === 'First').map((item) => item.calendars.map(({ id }) => id)),
    ).toEqual([['Mine', 'Theirs']]);
    expect(items.filter((item) => !item.id)).toHaveLength(1);
    expect(
      placeMeetings(timedBlocks(items, start, end), 1440).map(({ lane, columns }) => [
        lane,
        columns,
      ]),
    ).toEqual([
      [0, 2],
      [1, 2],
      [0, 1],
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
