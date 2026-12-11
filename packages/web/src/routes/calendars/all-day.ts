// The lane packing here (`layoutDayRow`) is ported from CalendarKit Pro's
// src/core/allDay.ts (https://github.com/Zesor/calendarkit-pro, commit a7794fa).
// Copyright (c) 2024 Zesor, MIT License; see packages/web/THIRD_PARTY.md.
// CalendarKit's lane-packing algorithm is ported from its PR #1 by @HannanSolo.
import { daySpan, type Meeting, utcDate } from './calendar-model.js';

export type DaySegment = {
  item: Meeting;
  /** First column (0-based) of the segment in the row. */
  start: number;
  /** Number of columns covered. */
  span: number;
  lane: number;
  /** The item started before this row. */
  continuesBefore: boolean;
  /** The item goes on after this row. */
  continuesAfter: boolean;
};

export type DayRowLayout = { segments: DaySegment[]; lanes: number };

const daysBetween = (from: string, to: string) =>
  Math.round((+utcDate(to) - +utcDate(from)) / 86_400_000);

/**
 * Lane-packed bars for day items (all-day, or timed and 24 hours or more) over a
 * row of consecutive dates: a week, or a single day. Earlier starts come first,
 * then longer bars; each bar takes the first lane free for its whole span.
 */
export function layoutDayRow(dates: string[], items: Meeting[], zone: string): DayRowLayout {
  const rowStart = dates[0];
  if (!rowStart) return { segments: [], lanes: 0 };
  const columns = dates.length;
  const unplaced: Omit<DaySegment, 'lane'>[] = [];
  for (const item of items) {
    const { first: firstDate, last: lastDate } = daySpan(item, zone);
    const first = daysBetween(rowStart, firstDate);
    const last = daysBetween(rowStart, lastDate);
    if (last < 0 || first >= columns) continue;
    const start = Math.max(first, 0);
    const end = Math.min(last, columns - 1);
    unplaced.push({
      item,
      start,
      span: end - start + 1,
      continuesBefore: first < 0,
      continuesAfter: last >= columns,
    });
  }
  unplaced.sort(
    (a, b) => a.start - b.start || b.span - a.span || a.item.key.localeCompare(b.item.key),
  );
  const occupied: boolean[][] = [];
  const segments: DaySegment[] = [];
  for (const segment of unplaced) {
    const cells = (row: boolean[]) => row.slice(segment.start, segment.start + segment.span);
    let lane = occupied.findIndex((row) => cells(row).every((taken) => !taken));
    if (lane === -1) {
      lane = occupied.length;
      occupied.push(new Array<boolean>(columns).fill(false));
    }
    const row = occupied[lane] as boolean[];
    for (let column = segment.start; column < segment.start + segment.span; column += 1)
      row[column] = true;
    segments.push({ ...segment, lane });
  }
  return { segments, lanes: occupied.length };
}

/** The bars a lane limit hides on one column of the row. */
export function hiddenOn(layout: DayRowLayout, column: number, maxLanes: number) {
  return layout.segments.filter(
    ({ lane, start, span }) => lane >= maxLanes && start <= column && start + span > column,
  );
}
