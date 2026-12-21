import { t } from '@lingui/core/macro';
// The free gaps between meetings (`freeGaps`) are ported from CalendarKit Pro's
// Flow layout, `selectFlowDay` in src/core/models/lists.ts
// (https://github.com/Zesor/calendarkit-pro, commit a7794fa).
// Copyright (c) 2024 Zesor, MIT License; see packages/web/THIRD_PARTY.md.
import type { CalendarInterval } from '@retainer/shared';
import { englishI18n } from '../records/words.js';
import { dayBounds, localDateTime, MINUTE } from './calendar-model.js';

export type FreeGap = { start: number; end: number };

/** Fixed: Retainer has no working hours, and none are planned (calendar-display.md §9.3). */
export const FREE_FROM_HOUR = 8;
export const FREE_TO_HOUR = 20;
export const MIN_FREE_MINUTES = 60;
const STEP = 15 * MINUTE;

/** The instant a wall time on `date` falls at in `zone`; a DST shift earlier that day is corrected for. */
export function wallInstant(date: string, minutes: number, zone: string) {
  const guess = dayBounds(date, zone).start + minutes * MINUTE;
  const target = Date.parse(`${date}T00:00Z`) + minutes * MINUTE;
  return guess + target - Date.parse(`${localDateTime(new Date(guess), zone)}Z`);
}

/**
 * Each date's free gaps: time when no calendar on the page is busy, of at
 * least an hour, between 8:00 and 20:00 in `zone`. Past time has none, and a
 * gap that is under way starts at the next quarter hour. The caller shows
 * gaps only when every calendar's availability is complete: an unknown
 * calendar is never free.
 */
export function freeGaps(
  dates: string[],
  busy: CalendarInterval[],
  zone: string,
  now: number,
): Map<string, FreeGap[]> {
  const intervals = busy
    .map(({ start, end }) => ({ start: Date.parse(start), end: Date.parse(end) }))
    .filter(({ start, end }) => end > start)
    .sort((a, b) => a.start - b.start);
  const gaps = new Map<string, FreeGap[]>();
  const minFree = MIN_FREE_MINUTES * MINUTE;
  for (const date of dates) {
    const open = wallInstant(date, FREE_FROM_HOUR * 60, zone);
    const close = wallInstant(date, FREE_TO_HOUR * 60, zone);
    const day: FreeGap[] = [];
    let cursor = Math.max(open, Math.ceil(now / STEP) * STEP);
    const free = (until: number) => {
      const end = Math.min(until, close);
      if (end - cursor >= minFree) day.push({ start: cursor, end });
    };
    for (const interval of intervals) {
      if (interval.end <= cursor) continue;
      if (interval.start >= close) break;
      free(interval.start);
      cursor = Math.max(cursor, interval.end);
    }
    free(close);
    gaps.set(date, day);
  }
  return gaps;
}

/** "2 hr", "45 min", "1 hr 30 min". */
export function durationLabel(milliseconds: number, i18n = englishI18n()) {
  const minutes = Math.round(milliseconds / MINUTE);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return t(i18n)`${rest} min`;
  return rest ? t(i18n)`${hours} hr ${rest} min` : t(i18n)`${hours} hr`;
}
