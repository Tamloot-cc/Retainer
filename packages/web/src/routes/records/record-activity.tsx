import type { I18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  type ActivityJob,
  isInverseRelation,
  type ObjectView,
  type PresentedRecord,
  RECORD_ACTIVITY_KINDS,
  type RecordActivityItem,
  type RecordActivityKind,
  type RecordReference,
  WHATSAPP_TEMPLATE_CHANNEL,
} from '@retainer/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { isToday, isYesterday } from 'date-fns';
import {
  BriefcaseBusiness,
  CalendarClock,
  CalendarDays,
  ChevronRight,
  Mail,
  MessageCircle,
  MessagesSquare,
  Phone,
  Search,
  Video,
  X,
} from 'lucide-react';
import { type ReactNode, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { api, useWorkspace } from '../../api/client.js';
import { useUiFormat } from '../../locales/format.js';
import {
  Badge,
  Button,
  Code,
  Empty,
  Entry,
  EntryDay,
  EntryIcon,
  EntryList,
  EntryLoading,
  EntryText,
  EventLink,
  LoadMore,
  RecordLink,
  Row,
  SelectMenu,
  Stack,
} from '../../ui/index.js';
import { composing } from '../../ui/keyboard.js';
import { useDeveloper, useSimple } from '../developer.js';
import { fieldLabel, REASONS, ViaLabel } from '../events/event-details.js';
import { JobStateBadge } from '../jobs/state.js';
import {
  byCursor,
  eventTitle,
  joined,
  LocalizedQueryError,
  list,
  objectByName,
  objectLabel,
  useDebounced,
} from '../state.js';
import { clockTime } from '../views/views-state.js';
import { authorName } from './comments.js';
import { CandidateRecord } from './record-actions.js';
import { FieldChange, groupByDay } from './record-history.js';
import type { MemoryNav } from './record-memory.js';

const sourceNames = new Map([
  ['gmail', 'Gmail'],
  ['zoom', 'Zoom'],
  ['whatsapp', 'WhatsApp'],
  [WHATSAPP_TEMPLATE_CHANNEL, 'WhatsApp'],
  ['linkedin', 'LinkedIn'],
]);
const sourceLabel = (channel: string, i18n: I18n) =>
  channel === 'voice_agent'
    ? i18n._(msg`Calling automation`)
    : (sourceNames.get(channel) ?? channel);

function JobLink({ job }: { job: ActivityJob }) {
  return (
    <Link
      className="font-medium underline decoration-dotted underline-offset-4 hover:text-accent"
      to="/jobs/$jobId"
      params={{ jobId: job.id }}
    >
      <bdi>{job.name}</bdi>
    </Link>
  );
}

function Communication({
  e,
  record,
  references,
}: {
  e: Extract<RecordActivityItem, { kind: 'event' }>;
  record: PresentedRecord;
  references: Record<string, RecordReference>;
}) {
  const { t, i18n } = useLingui();
  const _format = useUiFormat();
  const { schema } = useWorkspace(),
    developer = useDeveloper();
  const object = objectByName(schema, record.object);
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
    <li className="relative flex gap-3 py-3">
      <EntryIcon className="bg-background">
        <Icon size={14} aria-hidden />
      </EntryIcon>
      <div className="flex min-w-0 flex-1 flex-col gap-1 text-sm">
        <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-2 text-xs text-muted-foreground">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 [overflow-wrap:anywhere]">
            <bdi className="font-medium">
              {event.channel ? sourceLabel(event.channel, i18n) : objectLabel(schema, e.object)}
            </bdi>
            {event.conversation ? (
              <span>
                {event.conversation.channel === 'voice'
                  ? event.conversation.direction === 'inbound'
                    ? t`Incoming call`
                    : t`Outgoing call`
                  : event.conversation.direction === 'inbound'
                    ? t`Incoming chat`
                    : t`Outgoing chat`}
              </span>
            ) : null}
            {e.via.kind === 'participant' ? (
              event.conversation ? null : (
                <span className="before:me-2 before:content-['·']">
                  <Trans>Participant</Trans>
                </span>
              )
            ) : (
              <ViaLabel
                via={e.via}
                eventObject={objectByName(schema, e.object)}
                recordObject={object}
                references={references}
              />
            )}
          </div>
          <time dateTime={e.at}>{clockTime(e.at)}</time>
        </div>
        <div className="font-medium [overflow-wrap:anywhere]">
          <EventLink id={e.id} title>
            <bdi>{eventTitle(event)}</bdi>
          </EventLink>
        </div>
        {e.job ? (
          <div className="text-xs text-muted-foreground">
            <Trans>Via </Trans>
            <JobLink job={e.job} />
          </div>
        ) : null}
        {event.summary ? <EntryText clamp={3}>{event.summary}</EntryText> : null}
        {others.length || event.participants.unmatched.length ? (
          <Row>
            {others.map((p) => (
              <CandidateRecord key={p.id} id={p.recordId} references={references} />
            ))}
            {event.participants.unmatched.map((p) => (
              <Badge key={p.id}>
                {p.handle || t`Unknown`} ·{' '}
                {REASONS[p.reason] ? i18n._(REASONS[p.reason]) : p.reason}
              </Badge>
            ))}
          </Row>
        ) : null}
        {developer ? (
          <Stack gap="small">
            <Code>
              <Trans>via {JSON.stringify(e.via)}</Trans>
            </Code>
            <Code>
              <Trans>externalId {JSON.stringify(event.externalId)}</Trans>
            </Code>
          </Stack>
        ) : null}
      </div>
    </li>
  );
}

const labels: Record<RecordActivityKind, ReturnType<typeof msg>> = {
  event: msg`Communications`,
  entry: msg`Appointments`,
  job: msg`Jobs`,
  field_change: msg`Record changes`,
  comment: msg`Team comments`,
};
const dateLabel = (
  date: Date,
  i18n: ReturnType<typeof useLingui>['i18n'],
  format: ReturnType<typeof useUiFormat>,
) =>
  isToday(date)
    ? i18n._(msg`Today`)
    : isYesterday(date)
      ? i18n._(msg`Yesterday`)
      : format.date(date, {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
          ...(date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}),
        });
/** Only communications and Job results have a source. */
const hasSource = (types: string[]) =>
  !types.length || types.includes('event') || types.includes('job');

/** Keep adjacent bursts compact in the mixed view. A specific filter always shows every match. */
function activityGroups(items: RecordActivityItem[], compact: boolean) {
  const groups: RecordActivityItem[][] = [];
  for (const item of items) {
    const last = groups.at(-1),
      first = last?.[0];
    if (
      compact &&
      last &&
      first &&
      first.kind === item.kind &&
      (item.kind === 'field_change' || item.kind === 'comment') &&
      Date.parse(first.at) - Date.parse(item.at) < 5 * 60 * 1000
    ) {
      last.push(item);
    } else groups.push([item]);
  }
  return groups;
}

function batchPreview(items: RecordActivityItem[], object?: ObjectView) {
  const first = items[0];
  if (first?.kind === 'comment') return first.body;
  const fields = new Set<string>();
  for (const item of items) {
    if (item.kind === 'field_change') fields.add(fieldLabel(object, item.field));
  }
  return [...fields].join(', ');
}

function ActivityRow({
  item,
  record,
  references,
  nav,
}: {
  item: RecordActivityItem;
  record: PresentedRecord;
  references: Record<string, RecordReference>;
  nav: MemoryNav;
}) {
  const { t, i18n } = useLingui();
  const _format = useUiFormat();
  const { schema } = useWorkspace();
  const time = <time dateTime={item.at}>{clockTime(item.at)}</time>;
  switch (item.kind) {
    case 'event':
      return <Communication e={item} record={record} references={references} />;
    case 'entry':
      return (
        <Entry
          icon={CalendarDays}
          time={item.allDay ? t`All day` : time}
          title={
            <>
              <RecordLink id={item.id}>{item.title}</RecordLink>
              {item.status === 'cancelled' ? (
                <Badge>
                  <Trans>Cancelled</Trans>
                </Badge>
              ) : null}
            </>
          }
        >
          <span className="text-xs text-muted-foreground">
            <Trans>Appointment</Trans>
          </span>
        </Entry>
      );
    case 'field_change':
      return (
        <FieldChange
          item={item}
          recordId={record.id}
          object={objectByName(schema, record.object)}
        />
      );
    case 'job':
      return (
        <Entry
          icon={BriefcaseBusiness}
          time={time}
          title={
            <>
              <JobLink job={item.job} />
              <JobStateBadge state={item.state} />
            </>
          }
        >
          {item.summary ? <EntryText clamp={3}>{item.summary}</EntryText> : null}
        </Entry>
      );
    case 'comment':
      return (
        <Entry
          icon={MessagesSquare}
          time={time}
          title={
            <>
              <bdi className="font-medium">{authorName(item.author)}</bdi>
              <button
                type="button"
                onClick={() => nav.set({ tab: 'comments' })}
                className="text-xs text-muted-foreground hover:underline"
              >
                <Trans>Team comment</Trans>
              </button>
            </>
          }
        >
          <EntryText clamp={3}>{item.body}</EntryText>
        </Entry>
      );
  }
}

export function RecordActivity({
  record,
  nav,
  headerSchedule,
}: {
  record: PresentedRecord;
  nav: MemoryNav;
  headerSchedule: boolean;
}) {
  const { t, i18n } = useLingui();
  const format = useUiFormat();
  const simple = useSimple();
  const { schema, session } = useWorkspace();
  const channel = nav.channel ?? '';
  const [search, setSearch] = useState<string | null>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const q = useDebounced(search?.trim() || undefined);
  const types: RecordActivityKind[] =
    nav.tab === 'history'
      ? ['field_change']
      : RECORD_ACTIVITY_KINDS.filter((k) => list(nav.activity).includes(k));
  const onlyChanges = types.length === 1 && types[0] === 'field_change';
  const chosen = onlyChanges ? list(nav.fields) : [];
  const filters = {
    types: types.length ? types : undefined,
    channel: channel || undefined,
    q,
    // Sorted, so the same fields are the same query however they were ticked.
    fields: chosen.length ? [...chosen].sort() : undefined,
  };
  const activity = useInfiniteQuery({
    queryKey: [session.workspace.id, 'timeline', record.id, 'activity', filters],
    queryFn: ({ signal, pageParam }) =>
      api.recordActivity(record.id, { ...filters, cursor: pageParam, signal }),
    ...byCursor,
  });
  const sources = activity.data?.pages[0]?.channels ?? [];
  const items = activity.data?.pages.flatMap((p) => p.items) ?? [];
  const references = Object.assign({}, ...(activity.data?.pages.map((p) => p.references) ?? []));
  const filtered = !!(q || types.length || channel);
  function changeTypes(next: string[]) {
    nav.set({
      tab: 'events',
      activity: joined(next),
      channel: hasSource(next) ? channel || undefined : undefined,
      fields: undefined,
      fact: undefined,
    });
  }
  function reset() {
    setSearch(null);
    nav.set({
      tab: 'events',
      activity: undefined,
      channel: undefined,
      fields: undefined,
      fact: undefined,
    });
  }
  function closeSearch() {
    flushSync(() => setSearch(null));
    searchButton.current?.focus();
  }
  const object = objectByName(schema, record.object);
  return (
    <>
      <div className="flex shrink-0 items-center gap-2 py-2 @max-[22rem]:gap-1">
        {search === null ? (
          <>
            <SelectMenu
              label={t`Activity type`}
              size="small"
              multiple
              placeholder={t`All activity`}
              options={RECORD_ACTIVITY_KINDS.filter(
                (k) => k !== 'job' || session.jobsAvailable,
              ).map((value) => ({ value, label: i18n._(labels[value]) }))}
              value={types}
              selectionSummary={(n) => `${n} types`}
              onChange={changeTypes}
              className="h-8 gap-2 px-3 pointer-coarse:min-h-11"
            />
            {hasSource(types) && (sources.length > 1 || channel) ? (
              <SelectMenu
                size="small"
                label={t`Filter by source`}
                className="h-8 gap-2 px-3 pointer-coarse:min-h-11"
                options={[
                  { value: '', label: t`All sources` },
                  ...(channel && !sources.includes(channel) ? [channel, ...sources] : sources).map(
                    (value) => ({ value, label: sourceLabel(value, i18n) }),
                  ),
                ]}
                value={channel}
                onChange={(next) => nav.set({ channel: next || undefined })}
              />
            ) : null}
            {onlyChanges ? (
              <SelectMenu
                multiple
                label={t`Fields`}
                placeholder={t`All fields`}
                size="small"
                value={chosen}
                className="h-8 gap-2 px-3 pointer-coarse:min-h-11"
                selectionSummary={(n) => `${n} fields`}
                options={(object?.fields ?? [])
                  .filter((f) => !isInverseRelation(f))
                  .map((f) => ({ value: f.name, label: f.label }))}
                onChange={(next) => nav.set({ fields: joined(next) })}
              />
            ) : null}
            {filtered ? (
              <Button
                className={channel && !types.length ? '@max-[21rem]:hidden' : undefined}
                variant="ghost"
                size="icon"
                tooltip={t`Clear filters`}
                aria-label={t`Clear filters`}
                touch
                onClick={reset}
              >
                <X size={15} />
              </Button>
            ) : null}
            <span className="ms-auto flex items-center">
              <Button
                variant="ghost"
                size="icon"
                touch
                tooltip={t`Search timeline`}
                aria-label={t`Search timeline`}
                ref={searchButton}
                onClick={() => setSearch('')}
              >
                <Search size={16} />
              </Button>
              {!headerSchedule ? (
                <Button
                  variant="ghost"
                  size={simple ? 'small' : 'icon'}
                  touch
                  tooltip={t`Open schedule`}
                  aria-label={t`Open schedule`}
                  onClick={() => nav.set({ tab: 'calendar' })}
                >
                  <CalendarDays size={16} aria-hidden />
                  {simple && t`Schedule`}
                </Button>
              ) : null}
            </span>
          </>
        ) : (
          <>
            <Search size={16} className="shrink-0 text-muted-foreground" aria-hidden />
            <input
              type="search"
              ref={focusSearch}
              className="min-w-0 flex-1 rounded-sm bg-transparent px-1 py-1 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring pointer-coarse:text-base"
              placeholder={
                types.length || channel ? t`Search filtered activity…` : t`Search timeline…`
              }
              aria-label={t`Search timeline`}
              maxLength={200}
              dir="auto"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && !composing(e.nativeEvent)) {
                  e.preventDefault();
                  closeSearch();
                }
              }}
            />
            <Button size="small" touch variant="ghost" onClick={closeSearch}>
              <Trans>Cancel</Trans>
            </Button>
          </>
        )}
      </div>
      <section
        aria-label={t`Record activity`}
        key={JSON.stringify(filters)}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: allow keyboard scrolling
        tabIndex={0}
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden [scrollbar-width:thin] focus-visible:outline-ring"
      >
        {activity.error ? (
          <LocalizedQueryError
            error={activity.error}
            title={t`Couldn’t load activity`}
            retry={() => void activity.refetch()}
            retrying={activity.isFetching}
          />
        ) : null}
        {activity.isPending ? <EntryLoading label={t`Loading activity…`} /> : null}
        {activity.data && !items.length ? (
          <div className="flex flex-col items-center">
            <Empty
              quiet
              title={filtered ? t`No matching activity` : t`No activity yet`}
              description={
                filtered
                  ? t`Try another search or change the filters.`
                  : t`Conversations, appointments and updates will appear here.`
              }
            />
            {filtered ? (
              <Button size="small" variant="ghost" onClick={reset}>
                <Trans>Show all activity</Trans>
              </Button>
            ) : null}
          </div>
        ) : null}
        {groupByDay(items).map((group) => (
          <section key={group.day}>
            <EntryDay>{dateLabel(group.date, i18n, format)}</EntryDay>
            <EntryList timeline label={t`Activity for ${group.day}`}>
              {activityGroups(group.items, !filtered).map((batch) => {
                const first = batch[0];
                if (!first) return null;
                const rows = batch.map((item) => (
                  <ActivityRow
                    key={item.kind + item.id}
                    item={item}
                    record={record}
                    references={references}
                    nav={nav}
                  />
                ));
                if (batch.length === 1) return rows;
                return (
                  <ActivityBatch
                    key={first.id}
                    first={first}
                    count={batch.length}
                    preview={batchPreview(batch, object)}
                  >
                    {rows}
                  </ActivityBatch>
                );
              })}
            </EntryList>
          </section>
        ))}
        {activity.hasNextPage ? (
          <LoadMore
            loading={activity.isFetchingNextPage}
            onClick={() => void activity.fetchNextPage()}
          />
        ) : null}
      </section>
    </>
  );
}

function focusSearch(input: HTMLInputElement | null) {
  input?.focus({ preventScroll: true });
}

function ActivityBatch({
  first,
  count,
  preview,
  children,
}: {
  first: RecordActivityItem;
  count: number;
  preview: string;
  children: ReactNode;
}) {
  const { i18n } = useLingui();
  const [open, setOpen] = useState(false);
  return (
    <li className="relative py-2">
      <details className="group/batch" onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary className="flex min-h-8 items-center gap-3 cursor-pointer rounded-md text-sm hover:bg-hover pointer-coarse:min-h-11">
          <EntryIcon className="relative z-10 bg-background">
            <ChevronRight size={14} aria-hidden className="group-open/batch:rotate-90" />
          </EntryIcon>
          <span className="shrink-0">
            {count} {i18n._(labels[first.kind]).toLowerCase()}
          </span>
          <bdi className="hidden @md:block min-w-0 truncate text-xs text-muted-foreground">
            {preview}
          </bdi>
          <time className="ms-auto shrink-0 text-xs text-muted-foreground" dateTime={first.at}>
            {clockTime(first.at)}
          </time>
        </summary>
        {open ? <EntryList label={i18n._(labels[first.kind])}>{children}</EntryList> : null}
      </details>
    </li>
  );
}
