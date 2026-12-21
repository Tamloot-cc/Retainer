import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import { isRecordId, type WorkspaceFeedInput } from '@retainer/shared';
import { addDays, format, isValid, parse } from 'date-fns';
import { uiFormat } from '../../locales/format.js';
import { createUiI18n } from '../../locales/i18n.js';
import { toggleValue } from '../../ui/picker.js';
import { joined, list, type ViewSearch } from '../state.js';
import { DAY } from '../views/views-state.js';

// The activity feed's state (5.2): its filters live in the URL only, and
// its activity is read by day.

/** Which part of the feed shows: everything, events, record changes, or facts. */
export type FeedMode = 'all' | 'events' | 'records' | 'facts';

/** The words for each half, on the Show button and as the menu's headings. */
export const MODE_LABEL: Record<FeedMode, MessageDescriptor> = {
  all: msg`Everything`,
  events: msg`Events`,
  records: msg`Record changes`,
  facts: msg`Facts`,
};
const MODES = Object.keys(MODE_LABEL) as FeedMode[];

/**
 * What the feed shows: every filter is optional, and they are ANDed. The
 * scope is a half (`mode`) or chosen `types`, never both: the types already
 * say which half they are in.
 */
export type FeedFilters = {
  mode: FeedMode;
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
  search: Pick<ViewSearch, 'tab' | 'eventTypes' | 'channel' | 'from' | 'to' | 'linked'>,
  eventTypes?: readonly string[],
): FeedFilters {
  const types = list(search.eventTypes)
    .map((t) => t.trim())
    .filter((t, i, all) => t && all.indexOf(t) === i && (!eventTypes || eventTypes.includes(t)));
  const half = MODES.find((mode) => mode !== 'all' && mode === search.tab) ?? 'all';
  const filters: FeedFilters = { mode: types.length ? 'all' : half, types };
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
): Pick<ViewSearch, 'tab' | 'eventTypes' | 'channel' | 'from' | 'to' | 'linked'> {
  return {
    tab: filters.mode === 'all' ? undefined : filters.mode,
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
    mode: filters.mode,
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

/** Whether the feed shows less than all activity. */
export const narrowed = (f: FeedFilters) =>
  filterCount(f) > 0 || f.types.length > 0 || f.mode !== 'all';

/** The Show menu's option for each half; type names never start with a colon. */
export const modeOption = (mode: FeedMode) => `:${mode}`;

/** The filters after picking an option in the Show menu: a half, or a type to toggle. */
export function pickScope(filters: FeedFilters, value: string): FeedFilters {
  const mode = MODES.find((m) => modeOption(m) === value);
  return mode
    ? { ...filters, mode, types: [] }
    : { ...filters, mode: 'all', types: toggleValue(filters.types, value) };
}

/** The options the Show menu marks as chosen. */
export const scopeSelected = (f: FeedFilters) => (f.types.length ? f.types : [modeOption(f.mode)]);

/** The scope in words, for the Show button. */
export function scopeText(
  f: FeedFilters,
  typeLabel: (type: string) => string,
  i18n: I18n = createUiI18n(),
): string {
  if (f.types.length === 1) return typeLabel(f.types[0] as string);
  if (f.types.length) return t(i18n)`${f.types.length} types`;
  return i18n._(MODE_LABEL[f.mode]);
}

/** "Nov 1 – Nov 5", "From Nov 1", "Until Nov 5": a date range in words. */
export function rangeText(
  from: string | undefined,
  to: string | undefined,
  i18n: I18n = createUiI18n(),
): string {
  const day = (d: string) =>
    uiFormat(i18n.locale === 'he' ? 'he' : 'en').date(startOf(d), {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  if (from && to) return from === to ? day(from) : `${day(from)} – ${day(to)}`;
  if (from) return t(i18n)`from ${day(from)}`;
  if (to) return t(i18n)`until ${day(to)}`;
  return '';
}

/** The viewer's local day of an instant, `yyyy-MM-dd`. */
export const localDay = (iso: string) => format(new Date(iso), DAY);

/** "Today", "Yesterday", or the date ("Monday, November 3", with the year when not this one). */
export function dayHeading(
  day: string,
  now: Date = new Date(),
  i18n: I18n = createUiI18n(),
): string {
  const today = format(now, DAY);
  if (day === today) return t(i18n)`Today`;
  if (day === format(addDays(now, -1), DAY)) return t(i18n)`Yesterday`;
  const date = startOf(day);
  return uiFormat(i18n.locale === 'he' ? 'he' : 'en').date(date, {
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
  i18n: I18n = createUiI18n(),
): { day: string; heading: string; items: T[] }[] {
  const groups: { day: string; heading: string; items: T[] }[] = [];
  for (const e of items) {
    const day = localDay(e.at);
    const last = groups[groups.length - 1];
    if (last?.day === day) last.items.push(e);
    else {
      const earlier = groups.find((g) => g.day === day);
      if (earlier) earlier.items.push(e);
      else groups.push({ day, heading: dayHeading(day, now, i18n), items: [e] });
    }
  }
  return groups;
}
