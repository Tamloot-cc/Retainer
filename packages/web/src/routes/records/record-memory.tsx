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
import {
  CalendarClock,
  ChevronDown,
  Lightbulb,
  Link2,
  Mail,
  MessageCircle,
  PencilLine,
  Phone,
  Undo2,
  Video,
} from 'lucide-react';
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
  EventLink,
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
import { ApiLabel, useAgentView, useDeveloper } from '../developer.js';
import { REASONS, ViaLabel } from '../events/event-details.js';
import {
  byCursor,
  eventTitle,
  objectByName,
  objectLabel,
  QueryError,
  recordTitle,
  useView,
} from '../state.js';
import { AgentContextPanel } from './agent-context.js';
import { CommentsPanel } from './comments.js';
import { CandidateRecord } from './record-actions.js';
import { RecordHistory } from './record-history.js';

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
export type MemoryState = { tab?: string; fields?: string; fact?: string };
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
    set: (change) =>
      void setSearch(change, {
        resetScroll: false,
        state: (previous) => ({ ...previous, recordMemoryFirst: first }),
      }),
  };
}

/** What each tab holds, in plain words, for its info button. */
const TAB_HINTS = {
  comments: 'Team notes. Agents can read comments but never cite them.',
  facts: 'What is known about this record, in plain words. Each fact shows where it came from.',
  calendar: 'Scheduled meetings linked to this record.',
  events: 'Meetings, calls, emails and other events linked to this record.',
  linked: 'Records connected to this one through a relation field in either direction.',
  claims:
    'What came out of this event: field values and facts saved on other records because of it. A value that is no longer current is marked.',
  history: 'Values set on these fields over time, and who set them.',
  json: 'This record’s raw data, as the API returns it.',
  context:
    'What Retainer sends an agent that reads this record with get_context: its values, linked records, facts and recent events, fitted to a size budget.',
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
export function memoryTabs({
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
}) {
  const comments = {
    value: 'comments' as const,
    label: 'Comments',
  };
  const tabs: MemoryTab[] = isEvent
    ? [
        comments,
        { value: 'claims', label: 'Claims' },
        { value: 'history', label: 'History' },
        ...(counts?.facts ? [{ value: 'facts' as const, label: 'Facts' }] : []),
      ]
    : calendarEntry
      ? [comments, { value: 'history', label: 'History' }]
      : [
          { value: 'events', label: 'Timeline' },
          comments,
          { value: 'facts', label: 'Facts' },
          { value: 'linked', label: 'Linked' },
        ];
  const all: MemoryTab[] = developer ? [...tabs, { value: 'json', label: 'JSON' }] : tabs;
  if (agent && !isEvent) all.push({ value: 'context', label: 'Agent context' });
  return all.map((t) => ({ ...t, hint: TAB_HINTS[t.value] }));
}

export const defaultMemoryTab = (standalone: boolean) => (standalone ? 'comments' : 'events');

const views = [
  ['events', 'Events'],
  ['calendar', 'Calendar'],
  ['history', 'History'],
] as const;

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
  const { schema } = useWorkspace(),
    developer = useDeveloper(),
    agent = useAgentView();
  const isEvent = !!record.event;
  const tabs = memoryTabs({
    isEvent,
    counts: record.counts,
    developer,
    agent,
    calendarEntry: !!record.calendar,
  });
  const entity = !isEvent && !record.calendar;
  const inTimeline = entity && views.some(([key]) => key === nav.tab);
  const tab =
    nav.tab && (inTimeline || tabs.some((t) => t.value === nav.tab))
      ? nav.tab
      : defaultMemoryTab(!entity);
  const section = entity && views.some(([key]) => key === tab) ? 'events' : tab;
  const select = (next: string) => nav.set({ tab: next, fields: undefined, fact: undefined });
  const [channel, setChannel] = useState('');
  const [sources, setSources] = useState<string[]>([]);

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

      {section === 'events' ? (
        <div className="flex shrink-0 items-center gap-2 py-2.5 @max-[21rem]:flex-wrap">
          <fieldset
            className="inline-flex shrink-0 rounded-lg bg-muted p-0.5"
            aria-label="Timeline view"
          >
            {views.map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-current={tab === key ? 'page' : undefined}
                onClick={() => select(key)}
                className="rounded-md px-2 @sm:px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground aria-[current=page]:bg-background aria-[current=page]:text-foreground aria-[current=page]:shadow-sm pointer-coarse:min-h-11"
              >
                {label}
              </button>
            ))}
          </fieldset>
          {tab === 'events' && (sources.length > 1 || channel) ? (
            <span className="relative ms-auto min-w-0 max-w-full basis-[8.75rem] @max-[21rem]:basis-full">
              <select
                aria-label="Filter by source"
                className="block w-full min-w-0 max-w-full appearance-none truncate rounded-md border border-input bg-background ps-3 pe-9 py-1.5 text-xs pointer-coarse:min-h-11 forced-colors:appearance-auto"
                value={channel}
                onChange={(e) => setChannel(e.target.value)}
              >
                <option value="">All sources</option>
                {sources.map((source) => (
                  <option key={source} value={source}>
                    {sourceLabel(source)}
                  </option>
                ))}
              </select>
              <ChevronDown
                size={14}
                aria-hidden
                className="pointer-events-none absolute end-3 top-1/2 -translate-y-1/2 text-muted-foreground forced-colors:hidden"
              />
            </span>
          ) : null}
        </div>
      ) : null}
      {tab === 'comments' ? (
        <CommentsPanel recordId={rid} />
      ) : (
        <section
          key={tab}
          aria-label="Record activity"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard scrolling for long lists
          tabIndex={0}
          className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overflow-x-hidden [&>section:first-child]:pt-3 [&>div:first-child>section:first-child]:pt-3 [scrollbar-width:thin] focus-visible:outline-ring [&>*]:shrink-0"
        >
          {tab === 'facts' ? <FactsPanel recordId={rid} targetFact={nav.fact} /> : null}
          {tab === 'events' ? (
            <ActivityPanel record={record} channel={channel} setSources={setSources} />
          ) : null}
          {tab === 'calendar' ? <RecordCalendar recordId={rid} /> : null}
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
            <JsonBlock value={record} label={isEvent ? 'Event JSON' : 'Record JSON'} />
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
  retractLabel = 'Retract fact',
  children,
  focused,
}: {
  fact: PresentedFact;
  focused?: boolean;
  onRetract?: () => void;
  retractLabel?: string;
  children?: React.ReactNode;
}) {
  return (
    <Entry
      icon={Lightbulb}
      title={
        <>
          <ActorBadge actor={fact.writtenBy} />
          {fact.kind === 'inferred' ? <Badge>Inferred</Badge> : null}
          {fact.status && fact.status !== 'current' ? <Badge>{fact.status}</Badge> : null}
        </>
      }
      time={<EntryTime at={fact.validFrom} label="Valid from" />}
      actions={
        onRetract ? (
          <Button
            variant="ghost"
            size="iconSmall"
            aria-label={retractLabel}
            title={retractLabel}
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

const RECORD_FACT_WORDS: FactsWords = {
  list: 'Facts',
  empty: {
    title: 'No facts yet',
    description: 'What agents learn about this record appears here, with where they read it.',
  },
  retract: 'Retract fact',
  confirm: {
    title: 'Retract this fact?',
    description: 'It will disappear from current memory. Its history remains stored.',
  },
  done: 'Fact retracted',
};

/**
 * The current facts of a record, or of `workspace` or `me`, with retraction
 * for whoever may retract them (people with `write` by default).
 */
export function FactsPanel({
  recordId,
  canRetract,
  words = RECORD_FACT_WORDS,
  targetFact,
}: {
  recordId: string;
  canRetract?: boolean;
  words?: FactsWords;
  targetFact?: string;
}) {
  const { session } = useWorkspace(),
    client = useQueryClient();
  const facts = useInfiniteQuery({
    queryKey: [session.workspace.id, 'facts', recordId],
    queryFn: ({ signal, pageParam }) => api.facts(recordId, { cursor: pageParam, signal }),
    ...byCursor,
  });
  const [retract, setRetract] = useState<string | null>(null),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState('');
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
      setMessage(words.done);
      await client.invalidateQueries({ queryKey: [session.workspace.id] });
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {message ? <Notice>{message}</Notice> : null}
      {facts.error ? (
        <QueryError
          error={facts.error}
          title="Couldn’t load facts"
          retry={() => void facts.refetch()}
          retrying={facts.isFetching}
        />
      ) : null}
      {facts.isPending ? <EntryLoading label="Loading facts…" /> : null}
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

const sourceNames = new Map([
  ['gmail', 'Gmail'],
  ['zoom', 'Zoom'],
  ['voice_agent', 'Voice agent'],
  ['whatsapp', 'WhatsApp'],
  ['linkedin', 'LinkedIn'],
]);
const sourceLabel = (channel: string) => sourceNames.get(channel) ?? channel;

function ActivityPanel({
  record,
  channel,
  setSources,
}: {
  record: PresentedRecord;
  channel: string;
  setSources: (values: string[]) => void;
}) {
  const { session, schema } = useWorkspace(),
    developer = useDeveloper();
  const events = useInfiniteQuery({
    queryKey: [session.workspace.id, 'recordEvents', record.id, channel],
    queryFn: ({ signal, pageParam }) =>
      api.recordEvents(record.id, {
        include: channel || pageParam ? undefined : 'channels',
        channel: channel || undefined,
        cursor: pageParam,
        signal,
      }),
    ...byCursor,
  });
  const items = events.data?.pages.flatMap((p) => p.items) ?? [];
  const available = events.data?.pages[0]?.channels;
  useEffect(() => {
    if (available && !channel) setSources(available);
  }, [available, channel, setSources]);
  // Every record the events name, so no link fetches its own label.
  const references = Object.assign({}, ...(events.data?.pages.map((p) => p.references) ?? []));
  const object = objectByName(schema, record.object);
  return (
    <>
      {events.error ? (
        <QueryError
          error={events.error}
          title="Couldn’t load linked events"
          retry={() => void events.refetch()}
          retrying={events.isFetching}
        />
      ) : null}
      {events.isPending ? <EntryLoading label="Loading activity…" /> : null}
      {events.data && !items.length ? (
        <Empty
          quiet
          title={channel ? 'No matching events' : 'No activity yet'}
          description={
            channel
              ? 'Choose All sources to see the full timeline.'
              : 'Calls, messages and meetings linked to this record appear here.'
          }
        />
      ) : null}
      {items.length ? (
        <EntryList label="Events" timeline>
          {items.map((e) => {
            const event = e.event;
            const source = event.channel?.toLowerCase();
            const Icon =
              event.conversation?.channel === 'text' || source === 'whatsapp' || source === 'sms'
                ? MessageCircle
                : source === 'voice_agent' || source === 'phone'
                  ? Phone
                  : source === 'gmail' || source === 'email'
                    ? Mail
                    : source === 'zoom' || source === 'meet'
                      ? Video
                      : CalendarClock;
            const others = event.participants.matched.filter((p) => p.recordId !== record.id);
            return (
              <li key={e.id} className="relative flex gap-3 py-3">
                <span className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border bg-background text-muted-foreground">
                  <Icon size={14} aria-hidden />
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-1 text-sm">
                  <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-2 text-xs text-muted-foreground">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 [overflow-wrap:anywhere]">
                      <bdi className="font-medium">
                        {event.channel ? sourceLabel(event.channel) : objectLabel(schema, e.object)}
                      </bdi>
                      {event.conversation ? (
                        <span>
                          {event.conversation.direction}{' '}
                          {event.conversation.channel === 'voice' ? 'call' : 'chat'}
                        </span>
                      ) : null}
                      {e.via.kind === 'participant' ? (
                        <span className="before:me-2 before:content-['·']">Participant</span>
                      ) : (
                        <ViaLabel
                          via={e.via}
                          eventObject={objectByName(schema, e.object)}
                          recordObject={object}
                          references={references}
                        />
                      )}
                    </div>
                    <EntryTime at={event.occurredAt} />
                  </div>
                  <div className="font-medium">
                    <EventLink id={e.id} title>
                      <bdi>{eventTitle(event)}</bdi>
                    </EventLink>
                  </div>
                  {event.summary ? <EntryText clamp={3}>{event.summary}</EntryText> : null}
                  {others.length || event.participants.unmatched.length ? (
                    <Row>
                      {others.map((p) => (
                        <CandidateRecord key={p.id} id={p.recordId} references={references} />
                      ))}
                      {event.participants.unmatched.map((p) => (
                        <Badge key={p.id}>
                          {p.handle || 'Unknown'} · {REASONS[p.reason] ?? p.reason}
                        </Badge>
                      ))}
                    </Row>
                  ) : null}
                  {developer ? (
                    <Stack gap="small">
                      <Code>via {JSON.stringify(e.via)}</Code>
                      <Code>externalId {JSON.stringify(event.externalId)}</Code>
                    </Stack>
                  ) : null}
                </div>
              </li>
            );
          })}
        </EntryList>
      ) : null}
      {events.hasNextPage ? (
        <LoadMore loading={events.isFetchingNextPage} onClick={() => void events.fetchNextPage()} />
      ) : null}
    </>
  );
}

/** The same linked-record pages agents read, grouped for display. */
function LinkedPanel({ recordId, anchorObject }: { recordId: string; anchorObject?: ObjectView }) {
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
          title="Couldn’t load linked records"
          retry={() => void linked.refetch()}
          retrying={linked.isFetching}
        />
      ) : null}
      {linked.isPending ? <EntryLoading label="Loading linked records…" /> : null}
      {linked.data && !groups.size ? <Empty quiet title="No linked records" /> : null}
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
                          Via {relation?.label ?? 'relation field'} on{' '}
                          {item.via.on === 'anchor' ? 'this record' : 'the linked record'}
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
          {assertion.status === 'active' ? null : <Badge>{assertion.status}</Badge>}
        </>
      }
      time={<EntryTime at={assertion.observedAt} />}
      footer={<ActorBadge actor={assertion.actor} />}
    >
      <Row>
        <Muted small>{field?.label ?? assertion.field} set to</Muted>
        {field && Display ? (
          <Display
            field={field}
            value={assertion.value}
            references={assertion.relationReferences}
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
          title="Couldn’t load claims"
          retry={() => {
            void values.refetch();
            void facts.refetch();
          }}
        />
      ) : null}
      {values.isPending || facts.isPending ? <EntryLoading label="Loading claims…" /> : null}
      {values.data && facts.data && !assertions.length && !cited.length ? (
        <Empty
          quiet
          title="No claims yet"
          description="Values and facts on other records that cite this event appear here."
        />
      ) : null}
      {assertions.length ? (
        <Section title="Values">
          <EntryList label="Values citing this event">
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
        <Section title="Facts">
          <EntryList label="Facts citing this event">
            {cited.map((f) => (
              <FactRow key={f.id} fact={f}>
                {f.sources
                  .filter((s) => s.event === eventId && s.quote)
                  .map((s) => (
                    <EntryQuote key={`${s.event}:${s.quote}`}>{s.quote}</EntryQuote>
                  ))}
                {f.record ? (
                  <div>
                    <RecordLink id={f.record}>View record</RecordLink>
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
