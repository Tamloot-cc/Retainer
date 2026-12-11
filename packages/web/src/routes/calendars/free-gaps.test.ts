import { describe, expect, it } from 'vitest';
import { durationLabel, freeGaps, wallInstant } from './free-gaps.js';

const ny = 'America/New_York';
const at = (iso: string) => Date.parse(iso);
const iso = (value: number) => new Date(value).toISOString();
const show = (gaps: Map<string, { start: number; end: number }[]>, date: string) =>
  (gaps.get(date) ?? []).map(({ start, end }) => `${iso(start)}/${iso(end)}`);
// Dec 8 2026 in New York is UTC-5: 8:00 is 13:00Z and 20:00 is 01:00Z next day.
const longAgo = at('2026-01-01T00:00:00Z');

describe('freeGaps', () => {
  it('finds gaps between several calendars’ busy times', () => {
    const gaps = freeGaps(
      ['2026-12-08'],
      [
        // Mine 9–10, a teammate's 10:30–12, a teammate's 11–14, mine 18–19.
        { start: '2026-12-08T14:00:00Z', end: '2026-12-08T15:00:00Z' },
        { start: '2026-12-08T15:30:00Z', end: '2026-12-08T17:00:00Z' },
        { start: '2026-12-08T16:00:00Z', end: '2026-12-08T19:00:00Z' },
        { start: '2026-12-08T23:00:00Z', end: '2026-12-09T00:00:00Z' },
      ],
      ny,
      longAgo,
    );
    expect(show(gaps, '2026-12-08')).toEqual([
      // 8–9 (1 hr). 10–10:30 is too short.
      '2026-12-08T13:00:00.000Z/2026-12-08T14:00:00.000Z',
      // 14–18.
      '2026-12-08T19:00:00.000Z/2026-12-08T23:00:00.000Z',
      // 19–20.
      '2026-12-09T00:00:00.000Z/2026-12-09T01:00:00.000Z',
    ]);
  });

  it('keeps only gaps of at least an hour', () => {
    const gaps = freeGaps(
      ['2026-12-08'],
      [
        { start: '2026-12-08T13:59:00Z', end: '2026-12-08T15:00:00Z' },
        { start: '2026-12-08T16:00:00Z', end: '2026-12-09T00:01:00Z' },
      ],
      ny,
      longAgo,
    );
    // 8:00–8:59 is a minute short; 10–11 is exactly an hour; 19:01–20 is short.
    expect(show(gaps, '2026-12-08')).toEqual(['2026-12-08T15:00:00.000Z/2026-12-08T16:00:00.000Z']);
  });

  it('counts only 8:00 to 20:00 in the display zone', () => {
    const empty = freeGaps(['2026-12-08'], [], ny, longAgo);
    expect(show(empty, '2026-12-08')).toEqual([
      '2026-12-08T13:00:00.000Z/2026-12-09T01:00:00.000Z',
    ]);
    const tokyo = freeGaps(['2026-12-08'], [], 'Asia/Tokyo', longAgo);
    expect(show(tokyo, '2026-12-08')).toEqual([
      '2026-12-07T23:00:00.000Z/2026-12-08T11:00:00.000Z',
    ]);
    // Busy time outside the window doesn't split it.
    const early = freeGaps(
      ['2026-12-08'],
      [{ start: '2026-12-08T10:00:00Z', end: '2026-12-08T13:00:00Z' }],
      ny,
      longAgo,
    );
    expect(show(early, '2026-12-08')).toHaveLength(1);
  });

  it('shows none in the past and starts today’s at the next quarter hour', () => {
    const now = at('2026-12-08T17:07:00Z'); // 12:07 in New York
    const gaps = freeGaps(['2026-12-07', '2026-12-08', '2026-12-09'], [], ny, now);
    expect(show(gaps, '2026-12-07')).toEqual([]);
    expect(show(gaps, '2026-12-08')).toEqual(['2026-12-08T17:15:00.000Z/2026-12-09T01:00:00.000Z']);
    expect(show(gaps, '2026-12-09')).toHaveLength(1);
    const late = freeGaps(['2026-12-08'], [], ny, at('2026-12-09T00:30:00Z'));
    expect(show(late, '2026-12-08')).toEqual([]);
  });

  it('keeps the wall hours on a daylight-saving day', () => {
    // Nov 1 2026: New York falls back at 2:00, so 8:00 is UTC-5.
    expect(iso(wallInstant('2026-11-01', 8 * 60, ny))).toBe('2026-11-01T13:00:00.000Z');
    // Mar 8 2026: springs forward at 2:00, so 8:00 is UTC-4.
    expect(iso(wallInstant('2026-03-08', 8 * 60, ny))).toBe('2026-03-08T12:00:00.000Z');
    expect(iso(wallInstant('2026-03-08', 20 * 60, ny))).toBe('2026-03-09T00:00:00.000Z');
  });
});

describe('durationLabel', () => {
  it('reads as hours and minutes', () => {
    expect(durationLabel(2 * 3_600_000)).toBe('2 hr');
    expect(durationLabel(45 * 60_000)).toBe('45 min');
    expect(durationLabel(90 * 60_000)).toBe('1 hr 30 min');
  });
});
