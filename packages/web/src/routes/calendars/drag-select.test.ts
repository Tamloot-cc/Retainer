import { describe, expect, it } from 'vitest';
import { dragRange, dragSlot, isDrag, minuteAt } from './drag-select.js';

const day = 24 * 60;

describe('drag-select', () => {
  it('maps a pointer to minutes in the column, kept inside it', () => {
    expect(minuteAt(150, 100, 1152, day)).toBeCloseTo(62.5);
    expect(minuteAt(50, 100, 1152, day)).toBe(0);
    expect(minuteAt(2000, 100, 1152, day)).toBe(day);
  });

  it('snaps both ends outwards to 15 minutes, dragging down or up', () => {
    expect(dragRange(9 * 60 + 7, 10 * 60 + 2, day)).toEqual({ start: 540, end: 615 });
    expect(dragRange(10 * 60 + 2, 9 * 60 + 7, day)).toEqual({ start: 540, end: 615 });
    expect(dragRange(540, 600, day)).toEqual({ start: 540, end: 600 });
  });

  it('is at least 15 minutes and stays in the day', () => {
    expect(dragRange(540, 540, day)).toEqual({ start: 540, end: 555 });
    expect(dragRange(day - 3, day, day)).toEqual({ start: day - 15, end: day });
    expect(dragRange(1430, day, day)).toEqual({ start: 1425, end: day });
    // A 23-hour daylight-saving day.
    expect(dragRange(1370, 1380, 23 * 60)).toEqual({ start: 1365, end: 1380 });
  });

  it('tells a drag from a click', () => {
    expect(isDrag(100, 103)).toBe(false);
    expect(isDrag(100, 96)).toBe(true);
  });

  it('turns a range into the schedule dialog’s wall times', () => {
    const start = Date.parse('2026-12-08T05:00:00Z'); // midnight in New York
    expect(dragSlot(start, { start: 540, end: 615 }, 'America/New_York')).toEqual({
      start: '2026-12-08T09:00',
      end: '2026-12-08T10:15',
    });
  });
});
