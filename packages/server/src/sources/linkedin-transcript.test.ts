import { describe, expect, it } from 'vitest';
import { alignWindow, deltaTime, renderDelta, rowKey } from './linkedin-transcript.js';

const keys = (...texts: string[]) => texts.map((text) => rowKey({ text, sender: 'Dana' }));
const untimed = (n: number) => Array.from({ length: n }, () => false);

describe('rowKey', () => {
  it('ignores line endings, Unicode form, displayed labels and approximate times', () => {
    expect(rowKey({ text: 'a\r\nb', sender: 'René', displayedAt: 'Today' })).toBe(
      rowKey({ text: 'a\nb', sender: 'René', approximateOccurredAt: '2026-12-01T10:00:00Z' }),
    );
  });

  it('distinguishes sender and exact time', () => {
    expect(rowKey({ text: 'Hi', sender: 'Dana' })).not.toBe(rowKey({ text: 'Hi', sender: 'Lee' }));
    expect(rowKey({ text: 'Hi', occurredAt: '2026-12-01T10:00:00Z' })).toBe(
      rowKey({ text: 'Hi', occurredAt: '2026-12-01T12:00:00+02:00' }),
    );
    expect(rowKey({ text: 'Hi', occurredAt: '2026-12-01T10:00:00Z' })).not.toBe(
      rowKey({ text: 'Hi' }),
    );
  });
});

describe('alignWindow', () => {
  const stored = keys('B', 'C');

  it('seeds an empty transcript and keeps contained windows unchanged', () => {
    expect(alignWindow([], keys('A'), untimed(1))).toEqual({
      kind: 'extend',
      prefix: 0,
      suffix: 1,
    });
    expect(alignWindow(stored, keys('B', 'C'), untimed(2))).toEqual({ kind: 'contained' });
    expect(alignWindow(stored, keys('C'), untimed(1))).toEqual({ kind: 'contained' });
  });

  it('extends either end, or both, across a full overlap', () => {
    expect(alignWindow(stored, keys('A', 'B', 'C'), untimed(3))).toEqual({
      kind: 'extend',
      prefix: 1,
      suffix: 0,
    });
    expect(alignWindow(stored, keys('B', 'C', 'D', 'E'), untimed(4))).toEqual({
      kind: 'extend',
      prefix: 0,
      suffix: 2,
    });
    expect(alignWindow(stored, keys('A', 'B', 'C', 'D'), untimed(4))).toEqual({
      kind: 'extend',
      prefix: 1,
      suffix: 1,
    });
  });

  it('refuses disjoint windows, edits and one-row overlaps without an exact time', () => {
    expect(alignWindow(stored, keys('X', 'Y'), untimed(2))).toEqual({ kind: 'unresolved' });
    expect(alignWindow(stored, keys('B', 'Z', 'D'), untimed(3))).toEqual({ kind: 'unresolved' });
    expect(alignWindow(stored, keys('C', 'D'), untimed(2))).toEqual({ kind: 'unresolved' });
    expect(alignWindow(stored, keys('C', 'D'), [true, false])).toEqual({
      kind: 'extend',
      prefix: 0,
      suffix: 1,
    });
  });

  it('refuses an overlap made only of one repeated message', () => {
    const thanks = keys('Thanks', 'Thanks');
    expect(alignWindow(thanks, keys('Thanks', 'Thanks', 'Bye'), untimed(3))).toEqual({
      kind: 'unresolved',
    });
  });

  it('refuses a window that qualifies at two placements', () => {
    const repeated = keys('A', 'B', 'A', 'B');
    expect(alignWindow(repeated, keys('A', 'B', 'C'), untimed(3))).toEqual({
      kind: 'extend',
      prefix: 0,
      suffix: 1,
    });
    // P A B fits as a prepend before A B and as an append after P A.
    const looped = keys('A', 'B', 'P', 'A');
    expect(alignWindow(looped, keys('P', 'A', 'B'), untimed(3))).toEqual({ kind: 'unresolved' });
  });

  it('keeps repeated rows when they extend the transcript', () => {
    expect(alignWindow(keys('A', 'B'), keys('A', 'B', 'B', 'B'), untimed(4))).toEqual({
      kind: 'extend',
      prefix: 0,
      suffix: 2,
    });
  });
});

describe('renderDelta', () => {
  it('writes a header per row and keeps multiline and repeated text', () => {
    expect(
      renderDelta([
        { text: 'Hi\nthere', sender: 'Dana', displayedAt: 'Mon · 9:30 AM' },
        { text: 'Hi\nthere' },
      ]),
    ).toBe('Dana · Mon · 9:30 AM\nHi\nthere\n\nUnknown sender\nHi\nthere');
  });
});

describe('deltaTime', () => {
  const observedAt = '2026-12-10T12:00:00.000Z';

  it('prefers the last row’s exact, then approximate time, then observation', () => {
    expect(deltaTime([{ text: 'a', observedAt, occurredAt: '2026-12-09T08:00:00+02:00' }])).toEqual(
      {
        occurredAt: '2026-12-09T06:00:00.000Z',
        quality: 'exact',
      },
    );
    expect(
      deltaTime([{ text: 'a', observedAt, approximateOccurredAt: '2026-12-09T06:00:00Z' }]),
    ).toEqual({ occurredAt: '2026-12-09T06:00:00.000Z', quality: 'approximate' });
    expect(
      deltaTime([
        { text: 'a', observedAt, occurredAt: '2026-12-09T06:00:00Z' },
        { text: 'b', observedAt },
      ]),
    ).toEqual({ occurredAt: observedAt, quality: 'observed' });
  });

  it('holds a time ahead of the server clock at the observation time', () => {
    expect(deltaTime([{ text: 'a', observedAt, occurredAt: '2026-12-11T00:00:00Z' }])).toEqual({
      occurredAt: observedAt,
      quality: 'observed',
    });
  });
});
