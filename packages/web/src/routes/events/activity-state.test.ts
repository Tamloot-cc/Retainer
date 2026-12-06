import { describe, expect, it } from 'vitest';
import {
  dayHeading,
  type FeedFilters,
  feedQuery,
  feedSearch,
  filterCount,
  groupByDay,
  modeOption,
  narrowed,
  parseFeedSearch,
  pickScope,
  rangeText,
  scopeSelected,
  scopeText,
} from './activity-state.js';

/** Local midnight of a day, as the feed computes it, in ISO. */
const midnight = (y: number, m: number, d: number) => new Date(y, m - 1, d).toISOString();
const at = (y: number, m: number, d: number, h = 12) => ({
  at: new Date(y, m - 1, d, h).toISOString(),
});

describe('feed filters in the address', () => {
  it('reads types, source, days and a linked record, ignoring malformed parts', () => {
    expect(
      parseFeedSearch({
        eventTypes: 'conversation, note,conversation,,',
        channel: '  gmail ',
        from: '2026-11-01',
        to: '2026-02-30',
        linked: ' 0b1c2d3e-4f50-4a61-8b72-9c83d4e5f607 ',
      }),
    ).toEqual({
      mode: 'all',
      types: ['conversation', 'note'],
      channel: 'gmail',
      from: '2026-11-01',
      linked: '0b1c2d3e-4f50-4a61-8b72-9c83d4e5f607',
    });
    expect(parseFeedSearch({ channel: '   ', from: 'yesterday' })).toEqual({
      mode: 'all',
      types: [],
    });
    // A type the schema no longer has (renamed or deleted) is dropped too.
    expect(parseFeedSearch({ eventTypes: 'meeting,note' }, ['conversation', 'note'])).toEqual({
      mode: 'all',
      types: ['note'],
    });
    // A linked value that is not a record ID would fail the whole query; it is dropped.
    expect(parseFeedSearch({ linked: 'acme' })).toEqual({ mode: 'all', types: [] });
    // UUID-shaped is not enough: the server validates RFC 9562 versions and variants.
    expect(parseFeedSearch({ linked: '12345678-1234-1234-1234-123456789012' })).toEqual({
      mode: 'all',
      types: [],
    });
  });

  it('writes them back, clearing what is unset', () => {
    const filters: FeedFilters = { mode: 'all', types: ['note'], channel: 'web', to: '2026-11-05' };
    expect(feedSearch(filters)).toEqual({
      tab: undefined,
      eventTypes: 'note',
      channel: 'web',
      from: undefined,
      to: '2026-11-05',
      linked: undefined,
    });
    expect(parseFeedSearch(feedSearch(filters))).toEqual(filters);
    expect(feedSearch({ mode: 'all', types: [] }).eventTypes).toBeUndefined();
    expect(feedSearch({ mode: 'records', types: [] }).tab).toBe('records');
  });

  it('counts a date range once and leaves types to the scope', () => {
    expect(filterCount({ mode: 'events', types: ['a'] })).toBe(0);
    expect(
      filterCount({
        mode: 'all',
        types: ['a', 'b'],
        channel: 'zoom',
        from: '2026-11-01',
        to: '2026-11-02',
        linked: 'r',
      }),
    ).toBe(3);
  });

  it('says a range in words', () => {
    expect(rangeText('2026-11-01', undefined)).toMatch(/^from /);
    expect(rangeText(undefined, '2026-11-05')).toMatch(/^until /);
    expect(rangeText('2026-11-01', '2026-11-05')).toContain(' – ');
    expect(rangeText('2026-11-01', '2026-11-01')).not.toContain('–');
  });
});

describe('the feed scope', () => {
  const none: FeedFilters = { mode: 'all', types: [] };
  it('reads a half from the tab, and lets chosen types win over it', () => {
    expect(parseFeedSearch({ tab: 'events' }).mode).toBe('events');
    expect(parseFeedSearch({ tab: 'records' }).mode).toBe('records');
    expect(parseFeedSearch({ tab: 'facts' }).mode).toBe('facts');
    expect(feedSearch({ mode: 'facts', types: [] }).tab).toBe('facts');
    expect(parseFeedSearch({ tab: 'schema' }).mode).toBe('all');
    expect(parseFeedSearch({ tab: 'events', eventTypes: 'company' })).toEqual({
      mode: 'all',
      types: ['company'],
    });
  });

  it('switches between everything, a half and chosen types, keeping other filters', () => {
    const half = pickScope({ ...none, channel: 'zoom' }, modeOption('events'));
    expect(half).toEqual({ mode: 'events', types: [], channel: 'zoom' });
    const one = pickScope(half, 'company');
    expect(one).toEqual({ mode: 'all', types: ['company'], channel: 'zoom' });
    const two = pickScope(one, 'conversation');
    expect(two.types).toEqual(['company', 'conversation']);
    expect(pickScope(two, 'company').types).toEqual(['conversation']);
    expect(pickScope(two, modeOption('records'))).toMatchObject({ mode: 'records', types: [] });
    expect(pickScope(two, modeOption('all'))).toMatchObject({ mode: 'all', types: [] });
    expect(pickScope(two, modeOption('facts'))).toMatchObject({ mode: 'facts', types: [] });
  });

  it('marks what is chosen, says it in words, and knows when the feed is narrowed', () => {
    const label = (t: string) => ({ company: 'Companies' })[t] ?? t;
    expect(scopeSelected(none)).toEqual([modeOption('all')]);
    expect(scopeSelected({ mode: 'records', types: [] })).toEqual([modeOption('records')]);
    expect(scopeSelected({ mode: 'all', types: ['company'] })).toEqual(['company']);
    expect(scopeText(none, label)).toBe('Everything');
    expect(scopeText({ mode: 'events', types: [] }, label)).toBe('Events');
    expect(scopeText({ mode: 'records', types: [] }, label)).toBe('Record changes');
    expect(scopeText({ mode: 'facts', types: [] }, label)).toBe('Facts');
    expect(scopeText({ mode: 'all', types: ['company'] }, label)).toBe('Companies');
    expect(scopeText({ mode: 'all', types: ['company', 'deal'] }, label)).toBe('2 types');
    expect(narrowed(none)).toBe(false);
    expect(narrowed({ mode: 'events', types: [] })).toBe(true);
    expect(narrowed({ mode: 'all', types: ['deal'] })).toBe(true);
    expect(narrowed({ ...none, channel: 'zoom' })).toBe(true);
  });
});

describe('the feed query', () => {
  it('reads all record and event types with a bounded page', () => {
    expect(feedQuery({ mode: 'all', types: [] })).toEqual({ limit: 30, mode: 'all' });
    expect(feedQuery({ mode: 'records', types: [] }).mode).toBe('records');
    expect(feedQuery({ mode: 'all', types: ['person', 'conversation'] }).types).toEqual([
      'person',
      'conversation',
    ]);
  });

  it('runs an added-time range from local midnight to midnight after the last day', () => {
    expect(
      feedQuery({ mode: 'all', types: [], channel: 'zoom', from: '2026-11-01', to: '2026-11-05' }),
    ).toEqual({
      limit: 30,
      mode: 'all',
      channel: 'zoom',
      from: midnight(2026, 11, 1),
      to: midnight(2026, 11, 6),
    });
  });

  it('finds a record and its linked conversations', () => {
    expect(feedQuery({ mode: 'all', types: [], linked: 'c1' }).linked).toBe('c1');
  });
});

describe('grouping by day', () => {
  const now = new Date(2026, 10, 5, 15);

  it('names today and yesterday, and dates the rest, with the year only when it differs', () => {
    expect(dayHeading('2026-11-05', now)).toBe('Today');
    expect(dayHeading('2026-11-04', now)).toBe('Yesterday');
    const earlier = dayHeading('2026-11-01', now);
    expect(earlier).not.toMatch(/Today|Yesterday|2026/);
    expect(dayHeading('2025-11-01', now)).toContain('2025');
  });

  it('keeps the feed’s order and puts each event on its local day', () => {
    const groups = groupByDay(
      [at(2026, 11, 5, 14), at(2026, 11, 5, 9), at(2026, 11, 4, 23), at(2026, 10, 30)],
      now,
    );
    expect(groups.map((g) => [g.heading, g.items.length])).toEqual([
      ['Today', 2],
      ['Yesterday', 1],
      [dayHeading('2026-10-30', now), 1],
    ]);
    expect(groups[0]?.day).toBe('2026-11-05');
  });

  it('adds a later page’s events to a day already shown', () => {
    const groups = groupByDay([at(2026, 11, 5, 14), at(2026, 11, 4), at(2026, 11, 5, 8)], now);
    expect(groups.map((g) => g.items.length)).toEqual([2, 1]);
  });
});
