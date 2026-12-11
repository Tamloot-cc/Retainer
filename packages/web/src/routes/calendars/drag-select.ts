import { localDateTime, MINUTE, type Slot } from './calendar-model.js';

/** Selections snap to this many minutes. */
export const SNAP_MINUTES = 15;
/** A press that moves less than this many pixels is a click, not a drag. */
export const DRAG_THRESHOLD_PX = 4;

/** Where a pointer is in a day column, in minutes from the column's start. */
export function minuteAt(y: number, top: number, height: number, total: number) {
  if (height <= 0) return 0;
  return Math.max(0, Math.min(total, ((y - top) / height) * total));
}

/**
 * The range a drag covers, from the minute it was pressed at to the minute the
 * pointer is at now, in either direction. Both ends snap outwards to 15
 * minutes, so the slot pressed is always in it, and it stays in the day.
 */
export function dragRange(from: number, to: number, total: number) {
  const low = Math.min(from, to);
  const high = Math.max(from, to);
  let start = Math.floor(low / SNAP_MINUTES) * SNAP_MINUTES;
  let end = Math.ceil(high / SNAP_MINUTES) * SNAP_MINUTES;
  if (end === start) end += SNAP_MINUTES;
  if (end > total) {
    end = Math.floor(total / SNAP_MINUTES) * SNAP_MINUTES || total;
    start = Math.min(start, Math.max(0, end - SNAP_MINUTES));
  }
  return { start: Math.max(0, start), end };
}

/** Whether a press has moved far enough to be a drag. */
export const isDrag = (fromY: number, toY: number) => Math.abs(toY - fromY) >= DRAG_THRESHOLD_PX;

/** The schedule dialog's times for a dragged range of a day starting at `dayStart`. */
export function dragSlot(
  dayStart: number,
  range: { start: number; end: number },
  zone: string,
): Slot {
  return {
    start: localDateTime(new Date(dayStart + range.start * MINUTE), zone),
    end: localDateTime(new Date(dayStart + range.end * MINUTE), zone),
  };
}
