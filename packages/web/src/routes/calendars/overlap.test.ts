import { describe, expect, it } from 'vitest';
import type { Meeting } from './calendar-model.js';
import { layoutColumns, type TimedSegment } from './overlap.js';

const segment = (key: string, top: number, bottom: number): TimedSegment => ({
  item: { key, id: key, label: key, calendars: [], from: '', to: '' } as Meeting,
  top,
  bottom,
});
const shape = (layout: ReturnType<typeof layoutColumns>) =>
  layout.blocks.map(({ item, column, span, columns }) => [item.key, column, span, columns]);

describe('overlapping meetings', () => {
  it('widens a card into a column that stays free for its whole time', () => {
    // A and B overlap; C starts when A ends, so C and D form a second cluster.
    const layout = layoutColumns([
      segment('A', 540, 600),
      segment('B', 540, 570),
      segment('C', 600, 660),
      segment('D', 630, 690),
    ]);
    expect(shape(layout)).toEqual([
      ['A', 0, 1, 2],
      ['B', 1, 1, 2],
      ['C', 0, 1, 2],
      ['D', 1, 1, 2],
    ]);
    const widened = layoutColumns([
      segment('A', 540, 660),
      segment('B', 540, 600),
      segment('C', 540, 570),
      segment('D', 600, 660),
    ]);
    // C ends at 9:30; D takes column 1 after B. Column 2 is free from 9:30, but
    // only C sits in it, so D widens into column 2.
    expect(shape(widened)).toEqual([
      ['A', 0, 1, 3],
      ['B', 1, 1, 3],
      ['C', 2, 1, 3],
      ['D', 1, 2, 3],
    ]);
    expect(widened.more).toEqual([]);
  });

  it('caps the columns and covers the hidden meetings with one "+N"', () => {
    const four = ['A', 'B', 'C', 'D'].map((key, index) => segment(key, 840 + index * 10, 900));
    const day = layoutColumns(four, 4);
    expect(day.more).toEqual([]);
    const week = layoutColumns(four, 3);
    expect(shape(week)).toEqual([
      ['A', 0, 1, 3],
      ['B', 1, 1, 3],
    ]);
    expect(week.more).toHaveLength(1);
    expect(week.more[0]).toMatchObject({ column: 2, columns: 3, top: 860, bottom: 900 });
    expect(week.more[0]?.segments.map(({ item }) => item.key)).toEqual(['C', 'D']);
    // Never fewer than two columns.
    expect(layoutColumns(four, 1).more[0]?.segments).toHaveLength(3);
  });
});
