import { isRecordId, type WorkspaceFeedInput } from '@retainer/shared';
import { addDays, format, isValid, parse } from 'date-fns';
import { joined, list, type ViewSearch } from '../state.js';
import { DAY } from '../views/views-state.js';

// The activity feed's state (5.2): its filters live in the URL only, and
// its activity is read by day.

/** What the feed shows: every filter is optional, and they are ANDed. */
export type FeedFilters = {
  /** Entity or event type API names; none means every type. */
  types: string[];
  /** One source (`channel`). */
  channel?: string;
  /** First day shown, `yyyy-MM-dd`, the viewer's local day. */
  from?: string;
  /** Last day shown, `yyyy-MM-dd`, included. */
  to?: string;
  /** The record to show, alongside events attached to it. */
  linked?: string;
};

const validDay = (raw: string | undefined) =>
  raw && /^\d{4}-\d{2}-\d{2}$/.test(raw) && isValid(parse(raw, DAY, new Date())) ? raw : undefined;
const nonEmpty = (raw: string | undefined) => (raw?.trim() ? raw.trim() : undefined);
/** A record ID, validated as the server's `linked.record` is; anything else is ignored. */
const recordId = (raw: string | undefined) => {
  const id = nonEmpty(raw);
  return isRecordId(id) ? id : undefined;
};

/**
 * The feed's filters from the address; malformed parts are ignored. With
 * `eventTypes` (the workspace's event type names), a type the address names
 * but the schema no longer has, after a rename or deletion, is ignored too,
 * since the server rejects an unknown type.
 */
export function parseFeedSearch(
  search: Pick<ViewSearch, 'eventTypes' | 'channel' | 'from' | 'to' | 'linked'>,
  eventTypes?: readonly string[],
): FeedFilters {
  const types = list(search.eventTypes)
    .map((t) => t.trim())
    .filter((t, i, all) => t && all.indexOf(t) === i && (!eventTypes || eventTypes.includes(t)));
  const filters: FeedFilters = { types };
  const channel = nonEmpty(search.channel),
    from = validDay(search.from),
    to = validDay(search.to),
    linked = recordId(search.linked);
  if (channel) filters.channel = channel;
  if (from) filters.from = from;
  if (to) filters.to = to;
  if (linked) filters.linked = linked;
  return filters;
}

/** The address parameters for some filters; an absent one clears its parameter. */
export function feedSearch(
  filters: FeedFilters,
): Pick<ViewSearch, 'eventTypes' | 'channel' | 'from' | 'to' | 'linked'> {
  return {
    eventTypes: joined(filters.types),
    channel: filters.channel,
    from: filters.from,
    to: filters.to,
    linked: filters.linked,
  };
}

/** Local midnight at the start of a `yyyy-MM-dd` day, as an instant. */
const startOf = (day: string) => parse(day, DAY, new Date());

/** Home filters use added time, from local midnight through the last included day. */
export function feedQuery(filters: FeedFilters, limit = 30): WorkspaceFeedInput {
  return {
    limit,
    ...(filters.types.length ? { types: filters.types } : {}),
    ...(filters.channel ? { channel: filters.channel } : {}),
    ...(filters.from ? { from: startOf(filters.from).toISOString() } : {}),
    ...(filters.to ? { to: addDays(startOf(filters.to), 1).toISOString() } : {}),
    ...(filters.linked ? { linked: filters.linked } : {}),
  };
}

/** How many filters are set besides the scope (what kinds of activity show). */
export const filterCount = (f: FeedFilters) =>
  (f.channel ? 1 : 0) + (f.from || f.to ? 1 : 0) + (f.linked ? 1 : 0);

/**
 * What kinds of activity the feed shows: everything, one of its two halves
 * (conversations and notes, or changes to records), or chosen types. Types
 * and a half never combine: the types already say which half they are in.
 */
export type FeedScope = { mode: 'all' | 'events' | 'records'; types: string[] };

/** The scope option values that are not type names. */
export const SCOPE_ALL = ':all',
  SCOPE_EVENTS = ':events',
  SCOPE_RECORDS = ':records';

/** The scope from the address: `tab` holds the half, `eventTypes` the types. */
export function feedScope(tab: string | undefined, types: string[]): FeedScope {
  if (types.length) return { mode: 'all', types };
  return { mode: tab === 'events' || tab === 'records' ? tab : 'all', types: [] };
}

/** The scope after picking an option in the scope menu. */
export function pickScope(scope: FeedScope, value: string): FeedScope {
  if (value === SCOPE_ALL) return { mode: 'all', types: [] };
  if (value === SCOPE_EVENTS) return { mode: 'events', types: [] };
  if (value === SCOPE_RECORDS) return { mode: 'records', types: [] };
  const types = scope.types.includes(value)
    ? scope.types.filter((t) => t !== value)
    : [...scope.types, value];
  return { mode: 'all', types };
}

/** The options the scope menu shows as chosen. */
export function scopeSelected(scope: FeedScope): string[] {
  if (scope.types.length) return scope.types;
  return [
    scope.mode === 'events' ? SCOPE_EVENTS : scope.mode === 'records' ? SCOPE_RECORDS : SCOPE_ALL,
  ];
}

/** The scope in words, for the menu's button. */
export function scopeText(scope: FeedScope, typeLabel: (type: string) => string): string {
  if (scope.types.length === 1) return typeLabel(scope.types[0] as string);
  if (scope.types.length) return `${scope.types.length} types`;
  return scope.mode === 'events'
    ? 'Conversations & notes'
    : scope.mode === 'records'
      ? 'Record changes'
      : 'All activity';
}

/** "Nov 1 – Nov 5", "From Nov 1", "Until Nov 5": a date range in words. */
export function rangeText(from: string | undefined, to: string | undefined): string {
  const day = (d: string) =>
    startOf(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  if (from && to) return from === to ? day(from) : `${day(from)} – ${day(to)}`;
  if (from) return `from ${day(from)}`;
  if (to) return `until ${day(to)}`;
  return '';
}

/** The viewer's local day of an instant, `yyyy-MM-dd`. */
export const localDay = (iso: string) => format(new Date(iso), DAY);

/** "Today", "Yesterday", or the date ("Monday, November 3", with the year when not this one). */
export function dayHeading(day: string, now: Date = new Date()): string {
  const today = format(now, DAY);
  if (day === today) return 'Today';
  if (day === format(addDays(now, -1), DAY)) return 'Yesterday';
  const date = startOf(day);
  return date.toLocaleDateString(undefined, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
}

/**
 * Items grouped by the local day they were added, in the order given (the
 * feed is newest first, so days come out newest first too).
 */
export function groupByDay<T extends { at: string }>(
  items: T[],
  now: Date = new Date(),
): { day: string; heading: string; items: T[] }[] {
  const groups: { day: string; heading: string; items: T[] }[] = [];
  for (const e of items) {
    const day = localDay(e.at);
    const last = groups[groups.length - 1];
    if (last?.day === day) last.items.push(e);
    else {
      const earlier = groups.find((g) => g.day === day);
      if (earlier) earlier.items.push(e);
      else groups.push({ day, heading: dayHeading(day, now), items: [e] });
    }
  }
  return groups;
}
