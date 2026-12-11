import { describe, expect, it } from 'vitest';
import { hiddenOn, layoutDayRow } from './all-day.js';
import type { Meeting } from './calendar-model.js';
import { monthDayRows } from './month.js';

const bar = (key: string, first: string, end: string): Meeting => ({
  key,
  id: key,
  label: key,
  calendars: [],
  from: `${first}T00:00:00Z`,
  to: `${end}T00:00:00Z`,
  allDay: true,
  dates: [first, end],
});
const timed = (key: string, hour: number): Meeting => ({
  key,
  id: key,
  label: key,
  calendars: [],
  from: `2026-12-09T${String(hour).padStart(2, '0')}:00:00Z`,
  to: `2026-12-09T${String(hour).padStart(2, '0')}:30:00Z`,
});
const week = ['06', '07', '08', '09', '10', '11', '12'].map((day) => `2026-12-${day}`);

describe('all-day lanes', () => {
  it('marks bars that continue before, after and both sides of the visible dates', () => {
    const items = [
      bar('before', '2026-12-04', '2026-12-08'),
      bar('after', '2026-12-11', '2026-12-15'),
      bar('both', '2026-12-01', '2026-12-20'),
      bar('inside', '2026-12-08', '2026-12-09'),
    ];
    const layout = layoutDayRow(week, items, 'UTC');
    expect(
      Object.fromEntries(
        layout.segments.map(({ item, start, span, continuesBefore, continuesAfter }) => [
          item.key,
          [start, span, continuesBefore, continuesAfter],
        ]),
      ),
    ).toEqual({
      before: [0, 2, true, false],
      after: [5, 2, false, true],
      both: [0, 7, true, true],
      inside: [2, 1, false, false],
    });
  });

  it('splits a bar crossing weeks into one segment per week', () => {
    const trip = bar('trip', '2026-12-10', '2026-12-16');
    const next = week.map((date) => `2026-12-${String(Number(date.slice(-2)) + 7)}`);
    const [first] = layoutDayRow(week, [trip], 'UTC').segments;
    const [second] = layoutDayRow(next, [trip], 'UTC').segments;
    expect([first?.start, first?.span, first?.continuesAfter]).toEqual([4, 3, true]);
    expect([second?.start, second?.span, second?.continuesBefore]).toEqual([0, 3, true]);
  });

  it('counts the bars hidden past a lane limit, per day', () => {
    const items = ['a', 'b', 'c', 'd'].map((key) => bar(key, '2026-12-08', '2026-12-10'));
    const layout = layoutDayRow(week, items, 'UTC');
    expect(layout.lanes).toBe(4);
    expect(layout.segments.filter(({ lane }) => lane >= 2)).toHaveLength(2);
    expect(hiddenOn(layout, 2, 2).map(({ item }) => item.key)).toEqual(['c', 'd']);
    expect(hiddenOn(layout, 4, 2)).toEqual([]);
  });
});

describe('Month days', () => {
  it('shows every row while four fit', () => {
    const items = [
      bar('a', '2026-12-09', '2026-12-10'),
      timed('t1', 9),
      timed('t2', 10),
      timed('t3', 11),
    ];
    const row = layoutDayRow(week, items.slice(0, 1), 'UTC');
    const day = monthDayRows(row, 3, items);
    expect(day.visible.map(({ key }) => key)).toEqual(['t1', 't2', 't3']);
    expect(day.hidden).toEqual([]);
  });

  it('counts hidden bars and timed rows together in "N more"', () => {
    const bars = ['a', 'b', 'c', 'd'].map((key) => bar(key, '2026-12-09', '2026-12-10'));
    const items = [...bars, timed('t1', 9), timed('t2', 10)];
    const row = layoutDayRow(week, bars, 'UTC');
    const day = monthDayRows(row, 3, items);
    expect(row.lanes).toBe(4);
    expect(day.visible).toEqual([]);
    expect(day.hidden.map(({ key }) => key)).toEqual(['d', 't1', 't2']);
    // A day of the same week with no bars still leaves room under the three lanes.
    const quiet = monthDayRows(row, 0, [timed('t3', 9), timed('t4', 10)]);
    expect(quiet.visible).toEqual([]);
    expect(quiet.hidden).toHaveLength(2);
  });
});
