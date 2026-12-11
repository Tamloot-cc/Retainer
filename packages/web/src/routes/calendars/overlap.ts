// `layoutColumns` is ported from CalendarKit Pro's src/core/overlap.ts and its
// column placement from src/core/layout.ts (`layoutDayEvents`)
// (https://github.com/Zesor/calendarkit-pro, commit a7794fa).
// Copyright (c) 2024 Zesor, MIT License; see packages/web/THIRD_PARTY.md.
import type { Meeting } from './calendar-model.js';

/** A timed card's place in its day, in minutes from the day's start. */
export type TimedSegment = { item: Meeting; top: number; bottom: number };

/** A visible card: `column` and `span` count in `columns` (width = span / columns). */
export type ColumnBlock = TimedSegment & { column: number; span: number; columns: number };

/** The meetings of one overlap cluster that didn't fit: one "+N" button. */
export type MoreBlock = {
  segments: TimedSegment[];
  column: number;
  columns: number;
  top: number;
  bottom: number;
};

export type ColumnLayout = { blocks: ColumnBlock[]; more: MoreBlock[] };

const overlaps = (a: TimedSegment, b: TimedSegment) => a.top < b.bottom && b.top < a.bottom;

/**
 * Lays out a day's timed cards. Cards that overlap, even through another card,
 * form a cluster; each takes the first column free at its start. A card then
 * widens into the columns to its right while they are free for its whole
 * time. When a cluster needs more than `maxColumns` columns, the meetings past
 * the last visible column collapse into one "+N" block in that column.
 */
export function layoutColumns(segments: TimedSegment[], maxColumns = Infinity): ColumnLayout {
  const max = Math.max(2, maxColumns);
  const sorted = [...segments].sort(
    (a, b) => a.top - b.top || b.bottom - a.bottom || a.item.key.localeCompare(b.item.key),
  );
  const result: ColumnLayout = { blocks: [], more: [] };
  let cluster: (TimedSegment & { column: number })[] = [];
  let columnEnds: number[] = [];
  let clusterEnd = -Infinity;

  const flush = () => {
    if (!cluster.length) return;
    const columns = columnEnds.length;
    const capped = columns > max;
    const shown = capped ? max - 1 : columns;
    const hidden: TimedSegment[] = [];
    for (const placed of cluster) {
      const { column, ...segment } = placed;
      if (column >= shown) {
        hidden.push(segment);
        continue;
      }
      let span = 1;
      for (let next = column + 1; next < shown; next += 1) {
        if (cluster.some((other) => other.column === next && overlaps(other, placed))) break;
        span += 1;
      }
      result.blocks.push({ ...segment, column, span, columns: capped ? max : columns });
    }
    if (hidden.length)
      result.more.push({
        segments: hidden,
        column: shown,
        columns: max,
        top: Math.min(...hidden.map(({ top }) => top)),
        bottom: Math.max(...hidden.map(({ bottom }) => bottom)),
      });
    cluster = [];
    columnEnds = [];
  };

  for (const segment of sorted) {
    const end = Math.max(segment.bottom, segment.top + 1);
    if (segment.top >= clusterEnd) {
      flush();
      clusterEnd = -Infinity;
    }
    let column = columnEnds.findIndex((columnEnd) => columnEnd <= segment.top);
    if (column === -1) {
      column = columnEnds.length;
      columnEnds.push(end);
    } else columnEnds[column] = end;
    cluster.push({ ...segment, column });
    clusterEnd = Math.max(clusterEnd, end);
  }
  flush();
  return result;
}
