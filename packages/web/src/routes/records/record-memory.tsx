import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg, t as translate } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type {
  AssertionView,
  FieldView,
  LinkedRecord,
  ObjectView,
  PresentedFact,
  PresentedRecord,
  RecordCounts,
} from '@retainer/shared';
import { isCollectionRelation } from '@retainer/shared';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation } from '@tanstack/react-router';
import { ArrowLeft, Lightbulb, Link2, PencilLine, Undo2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { fields } from '../../fields/index.js';
import { ActorBadge, FactSources } from '../../provenance/index.js';
import {
  Badge,
  Button,
  Code,
  Dialog,
  Empty,
  Entry,
  EntryList,
  EntryLoading,
  EntryQuote,
  EntryText,
  EntryTime,
  JsonBlock,
  LoadMore,
  Muted,
  Notice,
  RecordLink,
  Row,
  Section,
  Stack,
  Tabs,
} from '../../ui/index.js';
import { RecordCalendar } from '../calendars/record-calendar.js';
import { ApiLabel, useAgentView, useDeveloper, useSimple } from '../developer.js';
import { byCursor, objectByName, QueryError, recordTitle, useView } from '../state.js';
import { AgentContextPanel } from './agent-context.js';
import { CommentsPanel } from './comments.js';
import { RecordActivity } from './record-activity.js';
import { RecordHistory } from './record-history.js';
import { recordSummary } from './record-summary.js';
import { englishI18n, recordStatus, recordWriteFailure } from './words.js';

/**
 * A filter condition for "this relation points at `id`": `eq` on a
 * single-record field, `containsAny` on a set. A many_to_many field, owning
 * or inverse, pairs with a set on the other side too.
 */
export const pointsAt = (field: FieldView, id: string) =>
  isCollectionRelation(field) ? { containsAny: [id] } : { eq: id };

/**
 * Where the memory tabs keep their tab and filters: the URL on a page, local
 * state in the sheet.
 */
export type MemoryState = {
  tab?: string;
  fields?: string;
  fact?: string;
  activity?: string;
  channel?: string;
};
export type MemoryNav = MemoryState & { first?: boolean; set: (change: MemoryState) => void };

/** The memory tabs' state in the address, for a page. */
export function useMemoryNav(): MemoryNav {
  const { search, setSearch } = useView();
  const arrival = useLocation({
    select: ({ state }) =>
      'recordMemoryFirst' in state && typeof state.recordMemoryFirst === 'boolean'
        ? state.recordMemoryFirst
        : undefined,
  });
  // An address saved when History was called Timeline still opens it.
  const tab = search.tab === 'timeline' ? 'history' : search.tab;
  const first = arrival ?? (tab === 'comments' || tab === 'history');
  return {
    tab,
    first,
    fields: search.fields,
    fact: search.fact,
    activity: search.activity,
    channel: search.channel,
    set: (change) =>
      void setSearch(change, {
        resetScroll: false,
        state: (previous) => ({ ...previous, recordMemoryFirst: first }),
      }),
  };
}

/** What each tab holds, in plain words, for its info button. */
const TAB_HINTS = {
  comments: msg`Team notes. Agents can read comments but never cite them.`,
  facts: msg`What is known about this record, in plain words. Each fact shows where it came from.`,
  calendar: msg`Scheduled meetings linked to this record.`,
  events: msg`Conversations, past appointments, automation outcomes, field changes and team comments. Filter by activity or source.`,
  linked: msg`Records connected to this one through a relation field in either direction.`,
  claims: msg`What came out of this event: field values and facts saved on other records because of it. A value that is no longer current is marked.`,
  history: msg`Values set on these fields over time, and who set them.`,
  json: msg`This record’s raw data, as the API returns it.`,
  context: msg`What Retainer sends an agent that reads this record with get_context: its values, linked records, facts and recent events, fitted to a size budget.`,
};

/** One tab of a record's memory. Its value must have a hint, so a new tab can't skip one. */
type MemoryTab = { value: keyof typeof TAB_HINTS; label: string };

/**
 * The tabs of a record's memory. An event's are what is written on it, what
 * cites it and how its fields changed; an event has no activity of its own (5.1).
 * `remember` can still store a fact on an event, so an event that has some keeps
 * a Facts tab: memory stays reachable, and the usual event doesn't show the tab.
 * The Timeline tab keeps existing links to events, calendar and history working.
 */
export function memoryTabs(
  {
    isEvent,
    counts,
    developer,
    agent = false,

    calendarEntry = false,
  }: {
    isEvent: boolean;

    calendarEntry?: boolean;
    counts?: RecordCounts;
    developer: boolean;
    /** Agent view: entity records add the Agent context tab after JSON (agent view spec §5). */
    agent?: boolean;
  },
  i18n: I18n = englishI18n(),
) {
  const comments = {
    value: 'comments' as const,
    label: translate(i18n)`Comments`,
  };
  const tabs: MemoryTab[] = isEvent
    ? [
        comments,
        { value: 'claims', label: translate(i18n)`Claims` },
        { value: 'history', label: translate(i18n)`History` },
        ...(counts?.facts ? [{ value: 'facts' as const, label: translate(i18n)`Facts` }] : []),
      ]
    : calendarEntry
      ? [comments, { value: 'history', label: translate(i18n)`History` }]
      : [
          { value: 'events', label: translate(i18n)`Timeline` },
          comments,
          { value: 'facts', label: translate(i18n)`Facts` },
          { value: 'linked', label: translate(i18n)`Linked` },
        ];
  const all: MemoryTab[] = developer
    ? [...tabs, { value: 'json', label: translate(i18n)`JSON` }]
    : tabs;
  if (agent && !isEvent) all.push({ value: 'context', label: translate(i18n)`Agent context` });
  return all.map((t) => ({ ...t, hint: i18n._(TAB_HINTS[t.value]) }));
}

export const defaultMemoryTab = (standalone: boolean) => (standalone ? 'comments' : 'events');

/** The tabbed bottom of a record or event: its comments and memory. */
export function MemoryTabs({
  record,
  nav,
  fill = false,
}: {
  record: PresentedRecord;
  nav: MemoryNav;
  fill?: boolean;
}) {
  const { t, i18n } = useLingui();
  const { schema } = useWorkspace(),
    developer = useDeveloper(),
    agent = useAgentView();
  const simple = useSimple();
  const isEvent = !!record.event;
  const allTabs = memoryTabs(
    {
      isEvent,
      counts: record.counts,
      developer,
      agent,
      calendarEntry: !!record.calendar,
    },
    i18n,
  );
  // Keep a directly linked or already selected tab available when switching levels.
  const tabs = simple
    ? allTabs.filter(
        ({ value }) => value === nav.tab || !['claims', 'facts', 'history'].includes(value),
      )
    : allTabs;
  const entity = !isEvent && !record.calendar;
  const inTimeline = entity && (nav.tab === 'calendar' || nav.tab === 'history');
  const tab =
    nav.tab && (inTimeline || tabs.some((t) => t.value === nav.tab))
      ? nav.tab
      : defaultMemoryTab(!entity);
  const section = inTimeline ? 'events' : tab;
  const select = (next: string) => nav.set({ tab: next, fields: undefined, fact: undefined });

  const object = objectByName(schema, record.object);
  const rid = record.id;
  return (
    <div
      className={
        fill
          ? '@container flex h-full min-w-0 flex-col px-3 pb-3 [overflow-anchor:none] @[46rem]/record:px-5 @[46rem]/record:pb-4 [&>div:has(>nav)]:min-h-11 [&_nav>button]:min-h-[43px]'
          : '@container flex h-[clamp(18rem,calc(100dvh-12rem),48rem)] min-w-0 flex-col rounded-xl border border-border px-3 pb-3 [overflow-anchor:none]'
      }
    >
      <Tabs wrapLabels={!developer && !agent} value={section} items={tabs} onChange={select} />

      {section === 'events' && tab !== 'calendar' ? (
        <RecordActivity
          record={record}
          nav={nav}
          headerSchedule={
            fill && !!record.upcoming?.length && !recordSummary(record, object).length
          }
        />
      ) : tab === 'comments' ? (
        <CommentsPanel recordId={rid} />
      ) : (
        <section
          key={tab}
          aria-label={t`Record activity`}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard scrolling for long lists
          tabIndex={0}
          className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overflow-x-hidden [&>section:first-child]:pt-3 [&>div:first-child>section:first-child]:pt-3 [scrollbar-width:thin] focus-visible:outline-ring [&>*]:shrink-0"
        >
          {tab === 'facts' ? <FactsPanel recordId={rid} targetFact={nav.fact} /> : null}
          {tab === 'calendar' ? (
            <>
              <div className="flex items-center gap-2 pt-2">
                <Button size="small" touch variant="ghost" onClick={() => select('events')}>
                  <ArrowLeft size={14} />
                  <Trans>Back to timeline</Trans>
                </Button>
              </div>
              <RecordCalendar recordId={rid} />
            </>
          ) : null}
          {tab === 'history' ? (
            <RecordHistory
              recordId={rid}
              object={object}
              fields={nav.fields}
              onFieldsChange={(fields) => nav.set({ fields })}
            />
          ) : null}
          {tab === 'linked' ? <LinkedPanel recordId={rid} anchorObject={object} /> : null}
          {tab === 'claims' ? <ClaimsPanel eventId={rid} /> : null}
          {tab === 'json' ? (
            <JsonBlock value={record} label={isEvent ? t`Event JSON` : t`Record JSON`} />
          ) : null}
          {tab === 'context' ? <AgentContextPanel record={record} /> : null}
        </section>
      )}
    </div>
  );
}

function FactRow({
  fact,
  onRetract,
  retractLabel,
  children,
  focused,
}: {
  fact: PresentedFact;
  focused?: boolean;
  onRetract?: () => void;
  retractLabel?: string;
  children?: React.ReactNode;
}) {
  const { t, i18n } = useLingui();
  return (
    <Entry
      icon={Lightbulb}
      title={
        <>
          <ActorBadge actor={fact.writtenBy} />
          {fact.kind === 'inferred' ? (
            <Badge>
              <Trans>Inferred</Trans>
            </Badge>
          ) : null}
          {fact.status && fact.status !== 'current' ? (
            <Badge>{recordStatus(fact.status, i18n)}</Badge>
          ) : null}
        </>
      }
      time={<EntryTime at={fact.validFrom} label={t`Valid from`} />}
      actions={
        onRetract ? (
          <Button
            variant="ghost"
            size="iconSmall"
            aria-label={retractLabel ?? t`Retract fact`}
            title={retractLabel ?? t`Retract fact`}
            onClick={onRetract}
          >
            <Undo2 size={13} />
          </Button>
        ) : null
      }
    >
      <div
        id={`fact-${fact.id}`}
        tabIndex={-1}
        className={
          focused ? 'rounded-md bg-selection p-2 outline-none ring-1 ring-ring' : undefined
        }
      >
        <EntryText clamp={4}>{fact.content}</EntryText>
      </div>
      {children}
    </Entry>
  );
}

/** What a facts list says: a record's facts by default, or a profile's (Settings → Memory). */
export type FactsWords = {
  list: string;
  /** A string shows as one plain line instead of the full empty state. */
  empty: string | { title: string; description: string };
  retract: string;
  confirm: { title: string; description: string };
  done: string;
};

function recordFactWords(i18n: I18n): FactsWords {
  return {
    list: translate(i18n)`Facts`,
    empty: {
      title: translate(i18n)`No facts yet`,
      description: translate(
        i18n,
      )`What agents learn about this record appears here, with where they read it.`,
    },
    retract: translate(i18n)`Retract fact`,
    confirm: {
      title: translate(i18n)`Retract this fact?`,
      description: translate(
        i18n,
      )`It will disappear from current memory. Its history remains stored.`,
    },
    done: translate(i18n)`Fact retracted`,
  };
}

/**
 * The current facts of a record, or of `workspace` or `me`, with retraction
 * for whoever may retract them (people with `write` by default).
 */
export function FactsPanel({
  recordId,
  canRetract,
  words: suppliedWords,
  targetFact,
}: {
  recordId: string;
  canRetract?: boolean;
  words?: FactsWords;
  targetFact?: string;
}) {
  const { t, i18n } = useLingui();
  const words = suppliedWords ?? recordFactWords(i18n);
  const { session } = useWorkspace(),
    client = useQueryClient();
  const facts = useInfiniteQuery({
    queryKey: [session.workspace.id, 'facts', recordId],
    queryFn: ({ signal, pageParam }) => api.facts(recordId, { cursor: pageParam, signal }),
    ...byCursor,
  });
  const [retract, setRetract] = useState<string | null>(null),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState<MessageDescriptor | 'done' | null>(null);
  const canWrite = canRetract ?? canMutate(session);
  const items = facts.data?.pages.flatMap((p) => p.facts) ?? [];
  const focused = useRef<string | undefined>(undefined);
  const targetLoaded = !!targetFact && items.some((f) => f.id === targetFact);
  useEffect(() => {
    if (!targetFact || focused.current === targetFact) return;
    if (targetLoaded) {
      const target = document.getElementById(`fact-${targetFact}`);
      target?.scrollIntoView({ block: 'center' });
      target?.focus({ preventScroll: true });
      focused.current = targetFact;
    } else if (facts.hasNextPage && !facts.isFetching && !facts.error) {
      void facts.fetchNextPage();
    }
  }, [
    targetFact,
    targetLoaded,
    facts.hasNextPage,
    facts.isFetching,
    facts.error,
    facts.fetchNextPage,
  ]);
  async function retractFact() {
    if (!retract) return;
    setBusy(true);
    try {
      await api.retractFact(retract);
      setRetract(null);
      setMessage('done');
      await client.invalidateQueries({ queryKey: [session.workspace.id] });
    } catch (e) {
      setMessage(recordWriteFailure(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {message ? <Notice>{message === 'done' ? words.done : i18n._(message)}</Notice> : null}
      {facts.error ? (
        <QueryError
          error={facts.error}
          title={t`Couldn’t load facts`}
          retry={() => void facts.refetch()}
          retrying={facts.isFetching}
        />
      ) : null}
      {facts.isPending ? <EntryLoading label={t`Loading facts…`} /> : null}
      {facts.data && !items.length ? (
        typeof words.empty === 'string' ? (
          <p className="text-sm text-muted-foreground">{words.empty}</p>
        ) : (
          <Empty quiet {...words.empty} />
        )
      ) : null}
      {items.length ? (
        <EntryList label={words.list}>
          {items.map((f) => (
            <FactRow
              key={f.id}
              fact={f}
              focused={f.id === targetFact}
              retractLabel={words.retract}
              {...(canWrite ? { onRetract: () => setRetract(f.id) } : {})}
            >
              <FactSources sources={f.sources} />
            </FactRow>
          ))}
        </EntryList>
      ) : null}
      {facts.hasNextPage ? (
        <LoadMore loading={facts.isFetchingNextPage} onClick={() => void facts.fetchNextPage()} />
      ) : null}
      <Dialog
        open={!!retract}
        onOpenChange={(open) => {
          if (!open && !busy) setRetract(null);
        }}
        {...words.confirm}
      >
        <Button variant="destructive" disabled={busy} onClick={() => void retractFact()}>
          {words.retract}
        </Button>
      </Dialog>
    </>
  );
}

/** The same linked-record pages agents read, grouped for display. */
function LinkedPanel({ recordId, anchorObject }: { recordId: string; anchorObject?: ObjectView }) {
  const { t, i18n } = useLingui();
  const { schema, session } = useWorkspace();
  const linked = useInfiniteQuery({
    queryKey: [session.workspace.id, 'linkedRecords', recordId],
    queryFn: ({ signal, pageParam }) => api.linkedRecords(recordId, { cursor: pageParam, signal }),
    ...byCursor,
  });
  const groups = new Map<string, Map<string, LinkedRecord>>();
  for (const item of linked.data?.pages.flatMap((page) => page.items) ?? []) {
    let group = groups.get(item.object);
    if (!group) {
      group = new Map();
      groups.set(item.object, group);
    }
    group.set(item.id, item);
  }
  const totals = linked.data?.pages.at(-1)?.totals;
  return (
    <Stack>
      {linked.error ? (
        <QueryError
          error={linked.error}
          title={t`Couldn’t load linked records`}
          retry={() => void linked.refetch()}
          retrying={linked.isFetching}
        />
      ) : null}
      {linked.isPending ? <EntryLoading label={t`Loading linked records…`} /> : null}
      {linked.data && !groups.size ? <Empty quiet title={t`No linked records`} /> : null}
      {[...groups].map(([name, items]) => {
        const object = objectByName(schema, name);
        const label = object?.labelPlural ?? name;
        return (
          <Section key={name} title={`${label} (${totals?.[name] ?? items.size})`}>
            <EntryList label={label}>
              {[...items.values()].map((item) => {
                const owner = item.via.on === 'anchor' ? anchorObject : object;
                const relation = owner?.fields.find((field) => field.name === item.via.field);
                return (
                  <Entry
                    key={item.id}
                    icon={Link2}
                    title={
                      <>
                        <RecordLink id={item.id}>{recordTitle({ label: item.title })}</RecordLink>
                        {Object.entries(item.selects).map(([name, value]) => {
                          const field = object?.fields.find((f) => f.name === name);
                          if (!field) return null;
                          const Display = fields[field.type].Display;
                          return <Display key={name} field={field} value={value} />;
                        })}
                      </>
                    }
                    footer={
                      <>
                        <Muted small>
                          <Trans>Via </Trans>
                          {relation?.label ?? t`relation field`}
                          <Trans> on </Trans>
                          {item.via.on === 'anchor' ? t`this record` : t`the linked record`}
                        </Muted>
                        <ApiLabel name={item.via.field} />
                      </>
                    }
                  />
                );
              })}
            </EntryList>
          </Section>
        );
      })}
      {linked.hasNextPage ? (
        <LoadMore loading={linked.isFetchingNextPage} onClick={() => void linked.fetchNextPage()} />
      ) : null}
    </Stack>
  );
}

/** A value another record's field took from this event. */
function ClaimRow({ assertion }: { assertion: AssertionView }) {
  const { i18n } = useLingui();
  const { schema } = useWorkspace();
  const field = objectByName(schema, assertion.object)?.fields.find(
    (f) => f.name === assertion.field,
  );
  const Display = field ? fields[field.type].Display : null;
  return (
    <Entry
      icon={PencilLine}
      title={
        <>
          <RecordLink id={assertion.recordId}>
            {recordTitle({ label: assertion.recordLabel })}
          </RecordLink>
          {assertion.status === 'active' ? null : (
            <Badge>{recordStatus(assertion.status, i18n)}</Badge>
          )}
        </>
      }
      time={<EntryTime at={assertion.observedAt} />}
      footer={<ActorBadge actor={assertion.actor} />}
    >
      <Row>
        <Muted small>
          {field?.label ?? assertion.field}
          <Trans> set to</Trans>
        </Muted>
        {field && Display ? (
          <Display
            field={field}
            value={assertion.value}
            references={assertion.relationReferences}
            members={assertion.members}
          />
        ) : (
          <Code>{JSON.stringify(assertion.value)}</Code>
        )}
      </Row>
    </Entry>
  );
}

/** What cites this event: values on other records, and facts. */
function ClaimsPanel({ eventId }: { eventId: string }) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const key = [session.workspace.id, 'claims', eventId];
  const values = useInfiniteQuery({
    queryKey: [...key, 'assertions'],
    queryFn: ({ signal, pageParam }) =>
      api.claims(eventId, { own: false, assertionsCursor: pageParam, signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursors.assertions ?? undefined,
  });
  const facts = useInfiniteQuery({
    queryKey: [...key, 'facts'],
    queryFn: ({ signal, pageParam }) =>
      api.claims(eventId, { own: false, factsCursor: pageParam, signal }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursors.facts ?? undefined,
  });
  const assertions = values.data?.pages.flatMap((p) => p.assertions) ?? [];
  const cited = facts.data?.pages.flatMap((p) => p.facts) ?? [];
  const error = values.error ?? facts.error;
  return (
    <>
      {error ? (
        <QueryError
          error={error}
          title={t`Couldn’t load claims`}
          retry={() => {
            void values.refetch();
            void facts.refetch();
          }}
        />
      ) : null}
      {values.isPending || facts.isPending ? <EntryLoading label={t`Loading claims…`} /> : null}
      {values.data && facts.data && !assertions.length && !cited.length ? (
        <Empty
          quiet
          title={t`No claims yet`}
          description={t`Values and facts on other records that cite this event appear here.`}
        />
      ) : null}
      {assertions.length ? (
        <Section title={t`Values`}>
          <EntryList label={t`Values citing this event`}>
            {assertions.map((a) => (
              <ClaimRow key={a.id} assertion={a} />
            ))}
          </EntryList>
          {values.hasNextPage ? (
            <LoadMore
              loading={values.isFetchingNextPage}
              onClick={() => void values.fetchNextPage()}
            />
          ) : null}
        </Section>
      ) : null}
      {cited.length ? (
        <Section title={t`Facts`}>
          <EntryList label={t`Facts citing this event`}>
            {cited.map((f) => (
              <FactRow key={f.id} fact={f}>
                {f.sources
                  .filter((s) => s.event === eventId && s.quote)
                  .map((s) => (
                    <EntryQuote key={`${s.event}:${s.quote}`}>{s.quote}</EntryQuote>
                  ))}
                {f.record ? (
                  <div>
                    <RecordLink id={f.record}>
                      <Trans>View record</Trans>
                    </RecordLink>
                  </div>
                ) : null}
              </FactRow>
            ))}
          </EntryList>
          {facts.hasNextPage ? (
            <LoadMore
              loading={facts.isFetchingNextPage}
              onClick={() => void facts.fetchNextPage()}
            />
          ) : null}
        </Section>
      ) : null}
    </>
  );
}
