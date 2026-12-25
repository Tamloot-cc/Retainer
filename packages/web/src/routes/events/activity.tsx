import { msg } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import type {
  FeedFact,
  MemberReferences,
  RecordReference,
  WorkspaceFeedInput,
  WorkspaceFeedItem,
} from '@retainer/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { lazy, type MouseEvent, Suspense, useRef, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { readWithStaleData } from '../../api/read-errors.js';
import { fields } from '../../fields/index.js';
import { useUiFormat } from '../../locales/format.js';
import { ActorBadge } from '../../provenance/index.js';
import { EntryQuote } from '../../ui/entry.js';
import {
  HomeCard,
  HomeChange,
  HomeControls,
  HomeDay,
  HomeSearch,
  HomeSummary,
  HomeTitle,
} from '../../ui/feed.js';
import { HomeNavigation, HomeScroll } from '../../ui/home-navigation.js';
import {
  Badge,
  Button,
  Dialog,
  Empty,
  EventLink,
  FilterChip,
  Loading,
  Muted,
  Notice,
  Page,
  Row,
  Sheet,
  SheetPresence,
  Stack,
} from '../../ui/index.js';
import { nextIndex, usePageKeys } from '../../ui/keyboard.js';
import { type ShortcutEntry, usePageShortcuts } from '../../ui/shortcut-page.js';
import { AccountAccessRequests, useAccessRequests } from '../automations/access-requests.js';
import { AgentChangesSection } from '../automations/agent-changes.js';
import { useSimple } from '../developer.js';
import { recordWriteFailure } from '../records/words.js';
import { loadModule } from '../route-loading.js';
import {
  byCursor,
  eventChannelLabel,
  eventTitle,
  objectByName,
  QueryError,
  ReadMore,
  recordSheetReturnFocus,
  recordTitle,
  useDebounced,
  useRecordLabel,
  useView,
} from '../state.js';
import {
  feedQuery,
  feedSearch,
  groupByDay,
  narrowed,
  parseFeedSearch,
  pickScope,
  rangeText,
} from './activity-state.js';
import { eventColumnField, ParticipantsCell } from './event-list.js';
import { FeedFilterMenu, FeedScopeMenu } from './feed-filters.js';

const RecordSheet = lazy(() =>
  loadModule('RecordSheet', () => import('../records/record-view.js')).then((module) => ({
    default: module.RecordSheet,
  })),
);

export function ActivityPage() {
  const { t, i18n } = useLingui();
  const accessRequests = useAccessRequests();
  const { session, schema } = useWorkspace();
  const { search, setSearch: updateSearch } = useView();
  const simple = useSimple();
  // Legacy links may have a filter but no Home discriminator. Keep the feed
  // open when the person clears that last filter or closes its record sheet.
  const setSearch: typeof updateSearch = (change, options) =>
    updateSearch({ ...change, ...(simple ? { home: 'activity' } : {}) }, options);
  const recordId = search.record;
  const closeRecord = () => void setSearch({ record: undefined });
  const client = useQueryClient();
  const [revertTarget, setRevertTarget] = useState<WorkspaceFeedItem | null>(null);
  const [reverted, setReverted] = useState(false);
  const revertTrigger = useRef<HTMLButtonElement | null>(null);
  const revertCancel = useRef<HTMLButtonElement | null>(null);
  const revertFeedback = useRef<HTMLDivElement | null>(null);
  const revert = useMutation({
    mutationFn: (item: WorkspaceFeedItem) =>
      api.revertFeedUpdate(item.id, {
        recordId: item.record.id,
        assertionIds: item.changes.map((change) => change.id),
      }),
    onSuccess: () => {
      setRevertTarget(null);
      setReverted(true);
      void client.invalidateQueries({ queryKey: [session.workspace.id] });
    },
  });
  const filters = parseFeedSearch(
    search,
    schema.objects.map((o) => o.nameSingular),
  );
  const query = useDebounced(search.q?.trim() ?? '');
  const input: WorkspaceFeedInput = {
    ...feedQuery(filters),
    ...(query ? { query } : {}),
  };
  const feed = useInfiniteQuery({
    queryKey: [session.workspace.id, 'home-feed', input],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.workspaceFeed({ ...input, cursor: context.pageParam }, context.signal),
      ),
    ...byCursor,
    // A background refresh must not move cards while someone is reading.
    refetchOnWindowFocus: false,
    staleTime: Infinity,
  });
  const latest = useQuery({
    queryKey: [session.workspace.id, 'home-feed-latest', input],
    queryFn: (context) =>
      readWithStaleData(context, () => api.workspaceFeed({ ...input, limit: 1 }, context.signal)),
    refetchInterval: 30_000,
  });
  const days = groupByDay(feed.data?.pages.flatMap((page) => page.items) ?? [], new Date(), i18n);
  const references = Object.assign(
    {},
    ...(feed.data?.pages.map((p) => p.references) ?? []),
  ) as Record<string, RecordReference>;
  const members: MemberReferences = Object.assign(
    {},
    ...(feed.data?.pages.map((p) => p.members) ?? []),
  );
  const first = feed.data?.pages[0]?.items[0];
  const newer = latest.data?.items[0];
  const hasNew =
    feed.data &&
    !latest.error &&
    newer &&
    newer.id !== first?.id &&
    (!first || newer.at >= first.at);
  const anyEntity = eventColumnField(schema, 'about', i18n);
  const searchField = useRef<HTMLInputElement>(null);
  const activityRows = useRef<HTMLDivElement>(null);
  const entries: ShortcutEntry[] = [[t`Search activity`, '/']];
  if (days.length)
    entries.push([t`Next / previous activity`, 'J / K'], [t`Open focused activity`, 'Enter']);
  usePageShortcuts({ label: t`Activity`, entries });
  usePageKeys((event) => {
    if (recordId) return;
    if (event.key === '/' && !event.repeat) {
      event.preventDefault();
      searchField.current?.focus();
    }
    if (event.key !== 'j' && event.key !== 'k') return;
    const titles = Array.from(
      activityRows.current?.querySelectorAll<HTMLButtonElement>(
        'button[data-record-sheet-trigger]',
      ) ?? [],
    );
    if (!titles.length) return;
    const current = event.target instanceof HTMLButtonElement ? titles.indexOf(event.target) : -1;
    event.preventDefault();
    titles[nextIndex(event.key, current, titles.length)]?.focus();
  });

  return (
    <Page layout="fill" title={t`Home`}>
      <HomeNavigation current="activity" />
      <HomeScroll>
        <AccountAccessRequests items={accessRequests.data?.items} />
        <AgentChangesSection />
        <HomeControls>
          <FeedScopeMenu
            filters={filters}
            onPick={(value) =>
              void setSearch({ ...feedSearch(pickScope(filters, value)), record: undefined })
            }
          />
          {filters.channel ? (
            <FilterChip
              field={t`Source`}
              value={eventChannelLabel(filters.channel)}
              onRemove={() => void setSearch({ channel: undefined })}
            />
          ) : null}
          {filters.from || filters.to ? (
            <FilterChip
              field={t`Added`}
              value={rangeText(filters.from, filters.to, i18n)}
              onRemove={() => void setSearch({ from: undefined, to: undefined })}
            />
          ) : null}
          {filters.linked ? (
            <LinkedChip
              id={filters.linked}
              onRemove={() => void setSearch({ linked: undefined })}
            />
          ) : null}
          <HomeSearch
            ref={searchField}
            shortcut="/"
            aria-label={t`Search activity`}
            placeholder={t`Search activity…`}
            value={search.q ?? ''}
            onChange={(e) => void setSearch({ q: e.target.value || undefined }, { replace: true })}
            after={
              <FeedFilterMenu
                filters={filters}
                anyEntity={anyEntity}
                onChange={(next) => void setSearch({ ...feedSearch(next), record: undefined })}
              />
            }
          />
        </HomeControls>
        {hasNew ? (
          <Button
            onClick={() =>
              void client.resetQueries({
                queryKey: [session.workspace.id, 'home-feed', input],
                exact: true,
              })
            }
          >
            <Trans>Show new updates</Trans>
          </Button>
        ) : null}
        {latest.error && feed.data && (!feed.error || feed.isFetchNextPageError) ? (
          <Notice error>
            <Trans>Couldn’t check for new activity. </Trans>
            <Button
              variant="ghost"
              size="small"
              touch
              disabled={latest.isFetching}
              onClick={() => void latest.refetch()}
            >
              {latest.isFetching ? t`Retrying…` : t`Try again`}
            </Button>
          </Notice>
        ) : null}
        {feed.error && !feed.isFetchNextPageError ? (
          <QueryError
            error={feed.error}
            title={feed.data ? t`Couldn’t refresh activity` : t`Couldn’t load activity`}
            stale={feed.data ? t`Showing the last loaded activity.` : undefined}
            retry={() => {
              void feed.refetch();
              if (latest.error && !latest.isFetching) void latest.refetch();
            }}
            retrying={feed.isFetching}
          />
        ) : null}
        {reverted ? (
          <div ref={revertFeedback} tabIndex={-1}>
            <Notice onDismiss={() => setReverted(false)}>
              <Trans>Update reverted.</Trans>
            </Notice>
          </div>
        ) : null}
        {feed.isPending ? (
          <Loading>
            <Trans>Loading activity…</Trans>
          </Loading>
        ) : null}
        {feed.data && !feed.error && !days.length ? (
          <Empty
            title={
              narrowed(filters) || search.q
                ? t`No activity matches your search`
                : t`Your workspace story starts here`
            }
            description={
              narrowed(filters) || search.q
                ? t`Try another search or remove a filter.`
                : t`New records, conversations and agent updates show up here.`
            }
          />
        ) : null}
        <div ref={activityRows} className="contents">
          {days.map(({ day, heading, items }) => (
            <HomeDay key={day} heading={heading}>
              {items.map((item) =>
                item.fact ? (
                  <FactCard
                    key={item.id}
                    item={item}
                    fact={item.fact}
                    onOpen={() => void setSearch({ record: item.record.id })}
                  />
                ) : (
                  <ActivityCard
                    key={item.id}
                    item={item}
                    anyEntity={anyEntity}
                    references={references}
                    members={members}
                    onOpen={() => void setSearch({ record: item.record.id })}
                    onRevert={
                      item.canRevert
                        ? (event) => {
                            revertTrigger.current = event.currentTarget;
                            revert.reset();
                            setReverted(false);
                            setRevertTarget(item);
                          }
                        : undefined
                    }
                  />
                ),
              )}
            </HomeDay>
          ))}
        </div>
        {feed.hasNextPage || feed.isFetchNextPageError ? (
          <ReadMore query={feed} label={t`Load more`} failure={t`Couldn’t load more activity`} />
        ) : days.length && !feed.error ? (
          <Muted small>
            <Trans>You’re all caught up.</Trans>
          </Muted>
        ) : null}
      </HomeScroll>
      <Dialog
        open={revertTarget !== null}
        onOpenChange={(open) => {
          if (!open && !revert.isPending) setRevertTarget(null);
        }}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          revertCancel.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          (revertFeedback.current ?? revertTrigger.current)?.focus();
        }}
        title={t`Revert this update?`}
        description={t`Earlier values come back where possible. Newer edits stay.`}
        closeDisabled={revert.isPending}
      >
        {revert.error ? (
          <Notice error>
            {i18n._(recordWriteFailure(revert.error, msg`Couldn’t revert this. Try again.`))}
          </Notice>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button
            ref={revertCancel}
            disabled={revert.isPending}
            onClick={() => setRevertTarget(null)}
          >
            <Trans>Cancel</Trans>
          </Button>
          <Button
            variant="destructive"
            disabled={revert.isPending || !revertTarget}
            onClick={() => {
              if (revertTarget) revert.mutate(revertTarget);
            }}
          >
            {revert.isPending ? t`Reverting…` : t`Revert update`}
          </Button>
        </div>
      </Dialog>
      <SheetPresence item={recordId}>
        {(id) => (
          <Suspense
            fallback={
              <Sheet
                title={t({ message: 'Record', context: 'CRM entry' })}
                description={t`Record details`}
                onClose={closeRecord}
                getReturnFocus={(opener) => recordSheetReturnFocus(id, opener)}
              >
                <Loading>
                  <Trans>Loading record…</Trans>
                </Loading>
              </Sheet>
            }
          >
            <RecordSheet id={id} onClose={closeRecord} />
          </Suspense>
        )}
      </SheetPresence>
    </Page>
  );
}

function LinkedChip({ id, onRemove }: { id: string; onRemove: () => void }) {
  const { t } = useLingui();
  const record = useRecordLabel(id);
  return (
    <FilterChip
      field={t`Linked to`}
      value={record.data ? recordTitle(record.data, t`Untitled record`) : t`Selected record`}
      onRemove={onRemove}
    />
  );
}

/** A fact an agent or person remembered about a record, with the events it came from. */
function FactCard({
  item,
  fact,
  onOpen,
}: {
  item: WorkspaceFeedItem;
  fact: FeedFact;
  onOpen: () => void;
}) {
  const { t } = useLingui();
  const format = useUiFormat();
  const { schema } = useWorkspace();
  const record = item.record;
  const object = objectByName(schema, record.object);
  const label = record.event
    ? eventTitle(record.event, t`Untitled event`)
    : recordTitle(record, t`Untitled record`);
  return (
    <HomeCard
      record={record}
      label={label}
      type={`${object?.labelSingular ?? t({ message: 'Record', context: 'CRM entry' })} · ${t`Fact`}`}
      time={<FeedTime at={item.at} />}
      title={
        <HomeTitle onClick={onOpen} recordId={record.id}>
          {label}
        </HomeTitle>
      }
      footer={
        <>
          <ActorBadge actor={item.actor} />
          <Link to="/r/$id" params={{ id: record.id }}>
            {record.event ? t`Open conversation` : t`Open record`}
          </Link>
        </>
      }
    >
      <HomeSummary>{fact.content}</HomeSummary>
      {fact.sources.map((source) => (
        <Stack key={source.id} gap="small">
          <Row>
            <Muted small>
              <Trans>From</Trans>
            </Muted>
            <EventLink id={source.id}>
              <Trans>
                {eventTitle(source, t`Untitled event`)} ·{' '}
                {format.date(new Date(source.occurredAt), {
                  month: 'short',
                  day: 'numeric',
                })}
              </Trans>
            </EventLink>
          </Row>
          {source.quote ? <EntryQuote>{source.quote}</EntryQuote> : null}
        </Stack>
      ))}
    </HomeCard>
  );
}

function FeedTime({ at }: { at: string }) {
  const format = useUiFormat();
  return (
    <time dateTime={at} title={format.timestamp(new Date(at))}>
      {format.time(new Date(at), { hour: 'numeric', minute: '2-digit' })}
    </time>
  );
}

function ActivityCard({
  item,
  anyEntity,
  references,
  members,
  onOpen,
  onRevert,
}: {
  item: WorkspaceFeedItem;
  /** The events' "about" column, built once for the whole feed. */
  anyEntity: ReturnType<typeof eventColumnField>;
  references: Record<string, RecordReference>;
  members: MemberReferences;
  onOpen: () => void;
  onRevert?: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const { t, i18n } = useLingui();
  const format = useUiFormat();
  const { schema } = useWorkspace();
  const [expanded, setExpanded] = useState(false);
  const record = item.record;
  const object = objectByName(schema, record.object);
  const event = record.event;
  const label = event
    ? eventTitle(event, t`Untitled event`)
    : recordTitle(record, t`Untitled record`);
  const changes = expanded ? item.changes : item.changes.slice(0, 2);
  const summary = event?.summary;
  const about = event?.about ?? [];
  const source = item.changes.find((change) => change.source)?.source;
  const Display = fields.relation.Display;
  const contextFields =
    object?.fields
      .filter(
        (field) =>
          field.name !== object.labelField &&
          field.type !== 'json' &&
          !fields[field.type].isEmpty(record.fields[field.name]),
      )
      .slice(0, 2) ?? [];
  return (
    <HomeCard
      record={record}
      label={label}
      type={
        event
          ? (object?.labelSingular ?? t`Event`)
          : `${object?.labelSingular ?? t({ message: 'Record', context: 'CRM entry' })} · ${item.kind === 'record_created' ? t`Added` : t`Updated`}`
      }
      time={<FeedTime at={item.at} />}
      title={
        <HomeTitle onClick={onOpen} recordId={record.id}>
          {label}
        </HomeTitle>
      }
      footer={
        <>
          <ActorBadge actor={item.actor} />
          {event?.channel ? <span>{eventChannelLabel(event.channel)}</span> : null}
          {source ? (
            <EventLink id={source.id}>{eventTitle(source, t`Untitled event`)}</EventLink>
          ) : null}
          <Link to="/r/$id" params={{ id: record.id }}>
            {event ? t`Open conversation` : t`Open record`}
          </Link>
          {onRevert ? (
            <Button
              variant="ghost"
              size="small"
              className="ms-auto pointer-coarse:min-h-11"
              onClick={onRevert}
            >
              <Trans>Revert update</Trans>
            </Button>
          ) : null}
        </>
      }
    >
      {summary ? (
        <HomeSummary>
          {expanded || summary.length < 220 ? summary : t`${summary.slice(0, 220)}…`}
        </HomeSummary>
      ) : null}
      {event && new Date(event.occurredAt).toDateString() !== new Date(item.at).toDateString() ? (
        <Muted small>
          <Trans>
            Occurred{' '}
            {format.date(new Date(event.occurredAt), {
              month: 'short',
              day: 'numeric',
              year: 'numeric',
            })}{' '}
            · Added {format.date(new Date(item.at), { month: 'short', day: 'numeric' })}
          </Trans>
        </Muted>
      ) : null}
      {event && (event.participants.matched.length || event.participants.unmatched.length) ? (
        <Row>
          <Muted small>
            <Trans>With</Trans>
          </Muted>
          <ParticipantsCell
            record={record}
            field={anyEntity}
            references={references}
            compact={false}
          />
        </Row>
      ) : null}
      {about.length ? (
        <Row>
          <Muted small>
            <Trans>About</Trans>
          </Muted>
          <Display field={anyEntity} value={about} references={references} />
        </Row>
      ) : null}
      {item.kind === 'record_created'
        ? contextFields.map((field) => {
            const FieldDisplay = fields[field.type].Display;
            return (
              <HomeChange key={field.name} label={field.label}>
                <FieldDisplay
                  field={field}
                  value={record.fields[field.name]}
                  references={references}
                  members={members}
                />
              </HomeChange>
            );
          })
        : null}
      {changes.map((change) => {
        const field = object?.fields.find((f) => f.name === change.field);
        if (!field) return null;
        const module = fields[field.type];
        return (
          <HomeChange
            key={change.id}
            label={`${field.label} ${module.isEmpty(change.value) ? t`cleared` : t`recorded as`}`}
          >
            {!module.isEmpty(change.value) ? (
              <module.Display
                field={field}
                value={change.value}
                references={change.relationReferences}
                members={change.members}
              />
            ) : null}
            {!change.current ? (
              <Badge>
                <Trans>Not the current value</Trans>
              </Badge>
            ) : null}
          </HomeChange>
        );
      })}
      {item.changes.length > 2 || (summary?.length ?? 0) >= 220 ? (
        <Button variant="ghost" size="small" onClick={() => setExpanded(!expanded)}>
          {expanded ? (
            t`Show less`
          ) : item.changes.length > 2 ? (
            <Plural
              value={item.changes.length - 2}
              one="Show # more update"
              other="Show # more updates"
            />
          ) : (
            t`Read more`
          )}
        </Button>
      ) : null}
    </HomeCard>
  );
}
