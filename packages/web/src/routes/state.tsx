import type { I18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import type { AggregateGroup, FieldView, ObjectView, SchemaDescription } from '@retainer/shared';
import {
  EXTENSION_CHANNEL_PREFIX,
  isInverseRelation,
  relationTargets,
  UNNAMED_EXTENSION,
  WHATSAPP_TEMPLATE_CHANNEL,
} from '@retainer/shared';
import { useQuery } from '@tanstack/react-query';
import { type NavigateOptions, useNavigate, useSearch } from '@tanstack/react-router';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { api, useWorkspace } from '../api/client.js';
import { canRetryRead, isTransientReadError, readErrorMessage } from '../api/read-errors.js';
import { isolate } from '../locales/format.js';
import { Button, Notice, Stack } from '../ui/index.js';
import { extensionName } from './extensions/names.js';
export type ViewSearch = {
  /** Open the Activity tab explicitly, even when review items are waiting. */
  home?: string;
  tab?: string;
  /** Record activity kinds, comma-separated. */
  activity?: string;
  /** Home feed search. */
  q?: string;
  /** Extension page, after an OAuth return: what the Connections tab says about it. */
  connect?: string;
  cursor?: string;
  filter?: string;
  sort?: string;
  assertion?: string;
  /** Fact selected from workspace search. */
  fact?: string;
  /** A record open in the side sheet over an object list. */
  record?: string;
  /** Object list: the saved view shown; absent for all records. */
  view?: string;
  draft?: string;
  build?: string;
  /** Calendar view: the month shown, `yyyy-MM`. */
  month?: string;
  /** Schema page: the selected object (singular API name). */
  object?: string;
  /** Schema page: the field open in the side sheet. */
  field?: string;
  /** Schema page: the change-history status filter. */
  status?: string;
  /** Record history: field API names to show changes of, comma-separated. */
  fields?: string;
  /** Activity feed: event type API names to show, comma-separated. */
  eventTypes?: string;
  /** Activity feed: the one source (`channel`) shown. */
  channel?: string;
  /** Activity feed: the first day shown, `yyyy-MM-dd`. */
  from?: string;
  /** Activity feed: the last day shown, `yyyy-MM-dd`. */
  to?: string;
  /** Activity feed: the one record events are attached to. */
  linked?: string;
  /** Event type list without a saved view: `calendar` places events by when they happened. */
  layout?: string;
};
/** How a record is named on screen. */
export const recordTitle = (r: { label: string | null }, fallback = 'Untitled record') =>
  r.label || fallback;
/** "Record · Company" or "Event · Conversation": a record's class, then its object. */
export const classLabel = (
  object: Pick<ObjectView, 'class' | 'labelSingular'> | undefined,
  i18n?: I18n,
) => {
  if (!object) return undefined;
  const title = object.class === 'event' ? msg`Event` : msg`Record`;
  return i18n
    ? `${i18n._(title)} · ${isolate(object.labelSingular)}`
    : `${object.class === 'event' ? 'Event' : 'Record'} · ${object.labelSingular}`;
};
/** How an event is named on screen. */
export const eventTitle = (e: { title: string | null }, fallback = 'Untitled event') =>
  e.title || fallback;
const channelNames = new Map([
  ['gmail', 'Gmail'],
  ['zoom', 'Zoom'],
  ['whatsapp', 'WhatsApp'],
  // Template sends are WhatsApp to a reader.
  [WHATSAPP_TEMPLATE_CHANNEL, 'WhatsApp'],
  ['linkedin', 'LinkedIn'],
]);
/** Whether an extension logs to this channel, rather than an agent or Retainer itself. */
export const isExtensionChannel = (channel: string) => channel.startsWith(EXTENSION_CHANNEL_PREFIX);
/** An event's source channel on screen, by name: an extension's channel holds its ID. */
export const eventChannelLabel = (channel: string, i18n: I18n) => {
  if (channel === 'voice_agent') return i18n._(msg`Automation`);
  if (isExtensionChannel(channel))
    return extensionName(channel.slice(EXTENSION_CHANNEL_PREFIX.length), i18n._(msg`Integration`));
  return channelNames.get(channel) ?? channel;
};
/**
 * Stored channels as choices, for a menu or a chart. Several can share a name,
 * so those say what sets them apart: never an extension's ID. `name` is what
 * the server calls the channel.
 */
export function channelOptions(channels: { value: string; name?: string }[], i18n: I18n) {
  const integration = i18n._(msg`Integration`);
  const named = channels.map((channel) => ({
    ...channel,
    label: eventChannelLabel(channel.value, i18n),
  }));
  const detailOf = ({ value, name, label }: (typeof named)[number]) => {
    // An extension this app can't name goes by its installed name.
    if (isExtensionChannel(value) && label === integration)
      return name === UNNAMED_EXTENSION ? undefined : name;
    const twins = named.filter((other) => other.value !== value && other.label === label);
    if (!twins.length) return undefined;
    if (isExtensionChannel(value)) return integration;
    if (value === WHATSAPP_TEMPLATE_CHANNEL) return i18n._(msg`Templates`);
    // Logged under two spellings, such as `zoom` and `Zoom`: text an agent wrote, not an ID.
    return twins.some(
      (twin) => !isExtensionChannel(twin.value) && twin.value !== WHATSAPP_TEMPLATE_CHANNEL,
    )
      ? value
      : undefined;
  };
  const options = named.map((channel) => {
    const detail = detailOf(channel);
    return {
      value: channel.value,
      label: detail ? `${channel.label} · ${detail}` : channel.label,
    };
  });
  // Extensions nobody can name are numbered.
  return options.map((option) => {
    const same = options.filter(({ label }) => label === option.label);
    return same.length > 1
      ? { ...option, label: `${option.label} ${same.indexOf(option) + 1}` }
      : option;
  });
}
/** The sources of a `groupBy: "channel"` aggregate as choices. Events without one have no choice. */
export const sourceOptions = (groups: Pick<AggregateGroup, 'value' | 'label'>[], i18n: I18n) =>
  channelOptions(
    groups.flatMap(({ value, label }) => (value === null ? [] : [{ value, name: label }])),
    i18n,
  );
/** The object (or event type) by its singular API name. */
export const objectByName = (
  schema: Pick<SchemaDescription, 'objects'>,
  name: string | undefined,
): ObjectView | undefined => schema.objects.find((o) => o.nameSingular === name);
/** An object's (or event type's) singular name for people, falling back to its API name. */
export const objectLabel = (schema: Pick<SchemaDescription, 'objects'>, name: string) =>
  objectByName(schema, name)?.labelSingular ?? name;
/**
 * The owning relation fields among `fields` that may point at records of
 * `object` (a singular API name), polymorphic ones included. A record finds
 * what links to it by filtering on these.
 */
export const relationsTo = (fields: FieldView[], object: string) =>
  fields.filter(
    (f) => f.type === 'relation' && !isInverseRelation(f) && relationTargets(f).includes(object),
  );

export function recordSheetReturnFocus(id: string, opener: Element | null) {
  const selector = `[data-record-sheet-trigger~="${CSS.escape(id)}"]`;
  return opener instanceof HTMLElement && opener.isConnected && opener.matches(selector)
    ? opener
    : document.querySelector<HTMLElement>(selector);
}

/**
 * A record fetched only to name it (no relation references): one cached
 * query per record, shared by every place that labels it.
 */
export function useRecordLabel(id: string, enabled = true) {
  const { session } = useWorkspace();
  return useQuery({
    queryKey: [session.workspace.id, 'record', id, 'label'],
    queryFn: ({ signal }) => api.record(id, [], signal),
    enabled,
  });
}

/** `value` once it has stopped changing for `ms`, so typing is not a request per key. */
export function useDebounced<T>(value: T, ms = 200): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}
/** Standard (system) objects first, then the rest in schema order: the sidebar and schema page order. */
export function sortObjects(objects: ObjectView[]) {
  return [...objects].sort((a, b) => Number(b.owner === 'system') - Number(a.owner === 'system'));
}
export function useView() {
  const search = useSearch({ strict: false }) as ViewSearch;
  const navigate = useNavigate();
  // Stable, so it can be a dependency of memoized callbacks.
  // `replace` changes the address without a new history entry.
  const setSearch = useCallback(
    (
      change: Partial<ViewSearch>,
      options: Pick<NavigateOptions, 'replace' | 'state' | 'resetScroll'> = {},
    ) => navigate({ search: (prev) => ({ ...prev, ...change }) as never, ...options }),
    [navigate],
  );
  return { search, setSearch };
}
/** A comma list from the address, empty parts dropped. */
export const list = (raw: string | undefined) => (raw ? raw.split(',').filter(Boolean) : []);
/** Values as a comma list for the address; none clears the parameter. */
export const joined = (values: string[]) => (values.length ? values.join(',') : undefined);
/** `useInfiniteQuery` options for a list paged by `nextCursor`. */
export const byCursor = {
  initialPageParam: undefined as string | undefined,
  getNextPageParam: (last: { nextCursor: string | null }) => last.nextCursor ?? undefined,
};
/**
 * Whether a query has nothing to show because it failed: its first load, or a
 * retry with no data yet. A failed refetch (window focus, polling, after an
 * action) keeps the page that is showing, so a live turn, a form or a run's
 * progress isn't swapped for an error. Show `QueryError` beside the data for that.
 */
export function failedToLoad<T extends { error: unknown; data: unknown }>(
  query: T,
): query is T & { error: NonNullable<T['error']> } {
  return query.error != null && query.data === undefined;
}
export function QueryError({
  error,
  title,
  stale,
  retry,
  retrying,
  children,
  copy,
}: {
  error: Error;
  title: string;
  stale?: string;
  retry?: () => void;
  retrying?: boolean;
  children?: ReactNode;
  copy?: { detail: string; retrying: string; retry: string };
}) {
  const { t, i18n } = useLingui();
  const canRetry = retry && canRetryRead(error);
  const warning = !!stale && isTransientReadError(error);
  return (
    <Notice error={!warning} warning={warning}>
      <p className="font-semibold text-foreground">{title}</p>
      <p className="mt-1 text-muted-foreground">
        {warning ? stale : (copy?.detail ?? i18n._(readErrorMessage(error)))}
      </p>
      {canRetry || children ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {canRetry ? (
            <Button variant="primary" touch disabled={retrying} onClick={retry}>
              {retrying ? (copy?.retrying ?? t`Retrying…`) : (copy?.retry ?? t`Try again`)}
            </Button>
          ) : null}
          {children}
        </div>
      ) : null}
    </Notice>
  );
}

/** Keep pagination recovery by the results it extends and preserve the button's focus. */
export function ReadMore({
  query,
  label,
  failure,
  compact,
}: {
  query: {
    hasNextPage: boolean;
    isFetching: boolean;
    isFetchingNextPage: boolean;
    isFetchNextPageError: boolean;
    error: Error | null;
    fetchNextPage: () => unknown;
  };
  label: string;
  failure: string;
  compact?: boolean;
}) {
  const { t } = useLingui();
  const error = query.isFetchNextPageError ? query.error : null;
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (error && button.current === document.activeElement)
      button.current?.scrollIntoView({ block: 'nearest' });
  }, [error]);
  if (!query.hasNextPage && !error) return null;
  return (
    <Stack gap="small">
      {error ? <QueryError error={error} title={failure} /> : null}
      {!error || canRetryRead(error) ? (
        <Button
          ref={button}
          variant={compact ? 'ghost' : 'outline'}
          size={compact ? 'small' : 'default'}
          touch
          aria-disabled={query.isFetching}
          className="scroll-m-2 aria-disabled:opacity-50"
          onClick={() => {
            if (!query.isFetching) void query.fetchNextPage();
          }}
        >
          {query.isFetchingNextPage ? t`Loading…` : error ? t`Try again` : label}
        </Button>
      ) : null}
    </Stack>
  );
}

/**
 * Reports the outcome of an action, such as a deleted or merged record whose
 * screen goes away with it: the shell shows it as a toast over the page, which
 * leaves on its own. `error` keeps it until dismissed. `page` keeps it to that
 * page (the browser's pathname when the action started), for an outcome that
 * means nothing elsewhere.
 */
export type ReportFn = (report: ReactNode, options?: { page?: string; error?: boolean }) => void;
export const ReportContext = createContext<ReportFn>(() => {});
export const useReport = () => useContext(ReportContext);
