import type {
  AutomationItem,
  AutomationRef,
  AutomationReview,
  AutomationWorkspaceSetup,
} from '@retainer/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import {
  ChevronRight,
  CircleHelp,
  FilePenLine,
  ListFilter,
  Phone,
  Search,
  Workflow,
} from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { Badge, Empty, Loading, Notice, Page, Stack } from '../../ui/index.js';
import { SelectMenu } from '../../ui/picker.js';
import { NewAutomation } from '../agent/automation.js';
import { canStart } from '../agent/chats-search.js';
import { byCursor, QueryError, ReadMore } from '../state.js';
import { automationCopy, automationLanguage } from './copy.js';
import type { AutomationsSearch } from './search.js';
import { AutomationSetup } from './setup.js';

const tabs = ['active', 'attention', 'completed'] as const;
const secondaryFilters = ['paused', 'archived', 'off'] as const;
const rowLink =
  'flex min-h-11 min-w-0 items-start gap-3 rounded-lg px-3 py-3.5 hover:bg-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:items-center sm:px-4';
const rowChevron = 'mt-2.5 shrink-0 text-muted-foreground sm:mt-0 rtl:rotate-180';
const rowAction =
  'inline-flex min-h-11 max-w-full flex-wrap items-center gap-x-2 rounded-md text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring';

function RowIcon({ icon: Icon }: { icon: typeof Phone }) {
  return (
    <span className="mt-0.5 grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
      <Icon size={17} aria-hidden />
    </span>
  );
}

export function AutomationsPage() {
  const copy = automationCopy();
  const hebrew = automationLanguage() === 'he';
  const search: AutomationsSearch = useSearch({ from: '/automations' });
  const { session } = useWorkspace();
  const navigate = useNavigate({ from: '/automations' });
  const [typed, setTyped] = useState<string>(search.q ?? '');
  const lastQuery = useRef(search.q);
  const restoreItem = useLocation({ select: ({ state }) => state?.automationItem });
  const restored = useRef(false);
  const filter = search.filter ?? 'active';
  const secondary = secondaryFilters.find((value) => value === filter);
  useEffect(() => {
    // URL changes made by the input must not overwrite newer text or trailing spaces.
    if (search.q === lastQuery.current) return;
    lastQuery.current = search.q;
    setTyped((current) => (current.trim() === (search.q ?? '') ? current : (search.q ?? '')));
  }, [search.q]);
  useEffect(() => {
    const q = typed.trim() || undefined;
    if (q === search.q) return;
    const timer = setTimeout(() => {
      lastQuery.current = q;
      void navigate({
        search: (previous: AutomationsSearch) => ({ ...previous, q }),
        replace: true,
        resetScroll: false,
      });
    }, 250);
    return () => clearTimeout(timer);
  }, [typed, search.q, navigate]);

  const query = useInfiniteQuery({
    queryKey: [
      session.workspace.id,
      'automations',
      session.actor,
      session.scopes,
      filter,
      search.q ?? '',
    ],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.listAutomations({
          view: filter,
          q: search.q,
          cursor: context.pageParam,
          signal: context.signal,
        }),
      ),
    ...byCursor,
    refetchOnMount: 'always',
  });
  const data = !query.error || isTransientReadError(query.error) ? query.data : undefined;
  const items = data?.pages.flatMap((page) => page.items) ?? [];
  const setups = data?.pages.flatMap((page) => page.workspaceSetups ?? []) ?? [];
  const attentionCount = data?.pages[0]?.attentionCount;
  const unavailable = data?.pages[0]?.unavailable ?? [];
  const canCreate = canStart('automation', session);
  const { data: zone } = useQuery({
    queryKey: [session.workspace.id, 'time-zone'],
    queryFn: ({ signal }) => api.workspaceTimeZone(signal),
    enabled: items.length > 0 || setups.length > 0,
  });

  useEffect(() => {
    if (restored.current || !restoreItem || !data) return;
    restored.current = true;
    const row = document.getElementById(restoreItem);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest' });
  }, [restoreItem, data]);

  return (
    <Page
      title={copy.title}
      titleInHeader
      {...(hebrew && { dir: 'rtl', lang: 'he' })}
      actions={canCreate && <NewAutomation origin={search} />}
    >
      <Stack>
        <div className="grid gap-3">
          <nav
            aria-label={copy.filter}
            className="flex items-center gap-2 border-b border-border sm:gap-5"
          >
            {tabs.map((value) => (
              <Link
                key={value}
                to="/automations"
                search={{
                  ...(typed.trim() ? { q: typed.trim() } : {}),
                  filter: value,
                }}
                resetScroll={false}
                aria-current={filter === value ? 'page' : undefined}
                className={`-mb-px inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 border-b-2 px-1.5 text-center text-[13px] font-medium hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring sm:px-2 sm:text-sm ${filter === value ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground'}`}
              >
                {copy.filters[value]}
                {value === 'attention' && attentionCount !== undefined && (
                  <bdi className="rounded-full bg-muted px-1.5 text-xs font-semibold tabular-nums">
                    {new Intl.NumberFormat(automationLanguage()).format(attentionCount)}
                  </bdi>
                )}
              </Link>
            ))}
          </nav>
          <search className="flex flex-wrap items-center gap-2" aria-label={copy.search}>
            <label className="flex min-h-11 min-w-40 flex-1 items-center gap-2 rounded-md border border-input px-3 focus-within:ring-2 focus-within:ring-ring sm:max-w-80">
              <Search size={16} aria-hidden className="shrink-0 text-muted-foreground" />
              <input
                type="search"
                dir="auto"
                aria-label={copy.search}
                placeholder={copy.search}
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                maxLength={160}
                className="min-w-0 flex-1 bg-transparent text-sm outline-none"
              />
            </label>
            <SelectMenu
              label={copy.otherStates}
              placeholder={copy.otherStates}
              className={`min-h-11 gap-2 px-3 ${secondary ? 'border-primary' : ''}`}
              triggerIcon={<ListFilter size={16} aria-hidden className="shrink-0" />}
              value={secondary ?? null}
              options={secondaryFilters.map((value) => ({ value, label: copy.filters[value] }))}
              onChange={(value) => {
                const filter = secondaryFilters.find((entry) => entry === value);
                if (filter)
                  void navigate({
                    search: { filter, q: typed.trim() || undefined },
                    resetScroll: false,
                  });
              }}
            />
          </search>
        </div>
        {unavailable.length > 0 && (
          <Notice announce={false}>
            {unavailable.map((source) => copy.unavailable[source]).join(' ')}
          </Notice>
        )}
        {query.error && !query.isFetchNextPageError && (
          <QueryError
            error={query.error}
            title={data ? copy.refreshError : copy.loadError}
            stale={data ? copy.lastResults : undefined}
            retry={() => void query.refetch()}
            retrying={query.isFetching}
          />
        )}
        {query.isPending && <Loading>{copy.loading}</Loading>}
        {search.setup && <AutomationSetup requestId={search.setup} />}
        {(items.length > 0 || setups.length > 0) && (
          <ul
            aria-label={copy.title}
            className="divide-y divide-border rounded-xl border border-border"
          >
            {setups.map((setup) => (
              <li key={setup.requestId}>
                <Link
                  className={rowLink}
                  to="/automations"
                  search={{ ...search, setup: setup.requestId }}
                  aria-current={search.setup === setup.requestId ? 'true' : undefined}
                >
                  <RowIcon icon={FilePenLine} />
                  <div className="min-w-0 flex-1">
                    <p className="wrap-anywhere font-medium">
                      <bdi>{setup.title}</bdi>
                    </p>
                    <p className="mt-0.5 flex flex-wrap items-baseline gap-x-3 text-sm text-muted-foreground">
                      <span>{copy.setupSteps[setup.step]}</span>
                      <Dated
                        label={copy.created}
                        at={setup.createdAt}
                        zone={zone?.timeZone ?? 'UTC'}
                      />
                    </p>
                  </div>
                  <ChevronRight size={16} aria-hidden className={rowChevron} />
                </Link>
              </li>
            ))}
            {items.map((item) => (
              <AutomationRow
                key={`${item.ref.kind}:${item.ref.id}`}
                item={item}
                origin={search}
                timeZone={zone?.timeZone ?? 'UTC'}
              />
            ))}
          </ul>
        )}
        {query.isSuccess && !items.length && !setups.length && !search.setup && (
          <Empty
            title={search.q ? copy.noMatch : copy.empty[filter]}
            description={
              search.q
                ? copy.changeSearch
                : filter === 'active' && !attentionCount && canCreate
                  ? copy.gettingStarted
                  : undefined
            }
          />
        )}
        <ReadMore query={query} label={copy.more} failure={copy.moreError} />
      </Stack>
    </Page>
  );
}

export function AutomationLink({
  target,
  origin,
  className,
  children,
}: {
  target: AutomationRef;
  origin?: AutomationsSearch;
  className?: string;
  children: ReactNode;
}) {
  const previous = useLocation({ select: (location) => location.state });
  const id = origin ? `automation-${target.kind}-${target.id}` : undefined;
  const state = {
    automationsSearch: origin ?? previous?.automationsSearch,
    automationItem: id ?? previous?.automationItem,
  };
  switch (target.kind) {
    case 'job':
      return (
        <Link
          to="/jobs/$jobId"
          params={{ jobId: target.id }}
          state={state}
          id={id}
          className={className}
        >
          {children}
        </Link>
      );
    case 'plan':
      return (
        <Link
          to="/jobs/plans/$planId"
          params={{ planId: target.id }}
          state={state}
          id={id}
          className={className}
        >
          {children}
        </Link>
      );
    case 'voice_agent':
      return (
        <Link
          to="/voice-agents/$id"
          params={{ id: target.id }}
          state={state}
          id={id}
          className={className}
        >
          {children}
        </Link>
      );
    case 'question':
      return (
        <Link
          to="/review/questions/$id"
          params={{ id: target.id }}
          state={state}
          id={id}
          className={className}
        >
          {children}
        </Link>
      );
  }
}

function AutomationRow({
  item,
  origin,
  timeZone,
}: {
  item: AutomationItem;
  origin: AutomationsSearch;
  timeZone: string;
}) {
  const { ref, start, state, attention, counts, name, description, recordLabel, exceptions } = item;
  const copy = automationCopy();
  const reviews = item.reviews ?? (item.review ? [item.review] : []);
  const multipleReviews = reviews.length > 1 || !!item.followUps?.some(({ review }) => review);
  const otherAttention = attention.filter(
    (reason) =>
      reason !== 'missed_start' &&
      reason !== 'follow_up' &&
      !(reason === 'voice_review' && reviews.some(({ kind }) => kind === 'voice')) &&
      !(reason === 'review' && reviews.some(({ kind }) => kind === 'job')) &&
      !(reason === 'assignment' && state === 'unassigned'),
  );
  const originalZone = start.timeZone !== timeZone ? start.timeZone : undefined;
  const startLabel =
    start.kind === 'record_change' && start.operation === 'create'
      ? copy.onCreate
      : copy.starts[start.kind];
  const title = name ?? (ref.kind === 'question' ? copy.assignedQuestion : copy.untitled);
  const hasDetails = Boolean(
    reviews.length || item.setupRequests?.length || item.followUps?.length || otherAttention.length,
  );
  return (
    <li className="min-w-0">
      <AutomationLink target={ref} origin={origin} className={rowLink}>
        <RowIcon
          icon={
            ref.kind === 'voice_agent' ? Phone : ref.kind === 'question' ? CircleHelp : Workflow
          }
        />
        <div className="flex min-w-0 flex-1 flex-col gap-2 md:flex-row md:items-center md:gap-4">
          <div className="min-w-0 flex-1">
            <p className="wrap-anywhere font-medium">
              <bdi>{title}</bdi>
            </p>
            <p className="mt-0.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm text-muted-foreground">
              <span>{startLabel}</span>
              {start.label && (
                <span className="wrap-anywhere">
                  · <bdi>{start.label}</bdi>
                </span>
              )}
              {recordLabel && (
                <span className="wrap-anywhere">
                  · <bdi>{recordLabel}</bdi>
                </span>
              )}
              {start.at && (
                <>
                  <span>
                    ·{' '}
                    {!start.timeZone &&
                      (start.kind === 'schedule' ? copy.nextStart : copy.nextCheck)}{' '}
                    <AutomationTime at={start.at} zone={timeZone} showZone={!!originalZone} />
                  </span>
                  {originalZone && (
                    <span>
                      · <AutomationTime at={start.at} zone={originalZone} showZone />
                    </span>
                  )}
                </>
              )}
            </p>
            {description && (
              <p dir="auto" className="line-clamp-1 wrap-anywhere text-sm text-muted-foreground">
                {description}
              </p>
            )}
          </div>
          <div className="flex min-w-0 flex-col gap-1 md:items-end">
            <div className="flex flex-wrap items-center gap-1.5 md:justify-end">
              {(attention.length > 0 || !!item.setupRequests?.length) &&
                origin.filter !== 'attention' && (
                  <Badge tone="pending">
                    {counts?.attention ? (
                      <>
                        <bdi>{counts.attention}</bdi> {copy.attentionCount(counts.attention)}
                      </>
                    ) : (
                      copy.filters.attention
                    )}
                  </Badge>
                )}
              {!(
                state === 'needs_you' &&
                (attention.length > 0 || origin.filter === 'attention')
              ) && (
                <Badge
                  tone={
                    state === 'done' || state === 'active'
                      ? 'success'
                      : state === 'blocked'
                        ? 'pending'
                        : undefined
                  }
                >
                  {start.missed && state !== 'archived'
                    ? copy.reasons.missed_start
                    : copy.states[state]}
                </Badge>
              )}
              <RunActivity activity={item.activity} />
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground md:justify-end">
              {item.createdAt && <Dated label={copy.created} at={item.createdAt} zone={timeZone} />}
              {item.lastConversationAt && (
                <Dated label={copy.lastConversation} at={item.lastConversationAt} zone={timeZone} />
              )}
              {item.lastRunAt && <Dated label={copy.lastRun} at={item.lastRunAt} zone={timeZone} />}
            </div>
          </div>
        </div>
        <ChevronRight size={16} className={rowChevron} aria-hidden />
      </AutomationLink>
      {hasDetails && (
        <div className="ms-[3.75rem] me-3 pb-2 sm:me-4 sm:ms-16">
          {reviews.length || item.setupRequests?.length ? (
            <div className="flex flex-wrap items-center gap-x-4">
              {reviews.map((review) => (
                <AutomationReviewLink
                  key={review.kind}
                  review={review}
                  origin={origin}
                  target={ref}
                  label={reviewLabel(review, state, multipleReviews)}
                />
              ))}
              {item.setupRequests?.map((setup) => (
                <Link
                  key={setup.requestId}
                  className={rowAction}
                  to="/automations"
                  search={{ ...origin, setup: setup.requestId }}
                  aria-current={origin.setup === setup.requestId ? 'true' : undefined}
                >
                  {setupAction(setup, reviews)}
                  {(item.setupRequests?.length ?? 0) > 1 && (
                    <bdi className="wrap-anywhere">{setup.title}</bdi>
                  )}
                </Link>
              ))}
            </div>
          ) : null}
          {item.followUps?.length ? (
            <ul className="border-s border-border ps-3">
              {item.followUps.map((followUp) => (
                <li key={followUp.planId} className="flex min-w-0 flex-wrap items-center gap-x-4">
                  <AutomationLink
                    target={{ kind: 'plan', id: followUp.planId }}
                    origin={origin}
                    className={rowAction}
                  >
                    <span className="text-xs font-normal text-muted-foreground">
                      {copy.afterCall}
                    </span>
                    <bdi className="wrap-anywhere">{followUp.name ?? copy.untitled}</bdi>
                    {followUp.attention.some(
                      (reason) => reason !== 'review' || !followUp.review,
                    ) && <Badge tone="pending">{copy.filters.attention}</Badge>}
                    {followUp.state !== 'active' && (
                      <Badge>{copy.followUpState[followUp.state]}</Badge>
                    )}
                    <RunActivity activity={followUp.activity} />
                    {followUp.lastRunAt && (
                      <Dated label={copy.lastRun} at={followUp.lastRunAt} zone={timeZone} />
                    )}
                  </AutomationLink>
                  {followUp.review && (
                    <AutomationReviewLink
                      review={followUp.review}
                      origin={origin}
                      target={{ kind: 'plan', id: followUp.planId }}
                      label={
                        followUp.review.action === 'access'
                          ? copy.reviewAccess
                          : copy.reviewFollowUp
                      }
                      describedBy={`automation-plan-${followUp.planId}`}
                    />
                  )}
                </li>
              ))}
            </ul>
          ) : null}
          {otherAttention.length > 0 && (
            <div className="text-sm">
              {exceptions.length > 0 &&
                otherAttention.some((reason) =>
                  [
                    'blocked_trigger',
                    'failure_pause',
                    'review',
                    'voice_blocked',
                    'voice_review',
                  ].includes(reason),
                ) && (
                  <p className="mb-1 text-muted-foreground">
                    {otherAttention
                      .filter((reason) =>
                        [
                          'blocked_trigger',
                          'failure_pause',
                          'review',
                          'voice_blocked',
                          'voice_review',
                        ].includes(reason),
                      )
                      .map((reason) => copy.reasons[reason])
                      .join(' · ')}
                  </p>
                )}
              {exceptions.length > 0 ? (
                <ul className="border-s border-border ps-3">
                  {exceptions.map((entry) => (
                    <li key={entry.ref.id}>
                      <AutomationLink target={entry.ref} origin={origin} className={rowAction}>
                        {entry.recordLabel && <bdi>{entry.recordLabel}</bdi>}
                        <span>
                          {entry.attention.map((reason) => copy.reasons[reason]).join(' · ')}
                        </span>
                      </AutomationLink>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-muted-foreground">
                  {otherAttention.map((reason) => copy.reasons[reason]).join(' · ')}
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

function AutomationReviewLink({
  review,
  origin,
  target,
  label,
  describedBy,
}: {
  review: AutomationReview;
  origin: AutomationsSearch;
  target: AutomationRef;
  label: string;
  describedBy?: string;
}) {
  const state = {
    automationsSearch: origin,
    automationItem: `automation-${target.kind}-${target.id}`,
  };
  if (review.kind === 'job') {
    return (
      <Link
        className={rowAction}
        to="/jobs/drafts/$draftId"
        params={{ draftId: review.draftId }}
        state={state}
        aria-describedby={describedBy}
      >
        {label}
      </Link>
    );
  }
  return (
    <Link
      className={rowAction}
      to="/voice-agents/$id"
      params={{ id: review.id }}
      search={{ proposal: review.proposalId }}
      state={state}
    >
      {label}
    </Link>
  );
}

function reviewLabel(review: AutomationReview, state: AutomationItem['state'], multiple: boolean) {
  const copy = automationCopy();
  if (review.kind === 'job' && review.action === 'access') return copy.reviewAccess;
  if (multiple) return review.kind === 'voice' ? copy.reviewVoice : copy.reviewJob;
  return state === 'draft' || state === 'awaiting_publication'
    ? copy.reviewDraft
    : copy.reviewChanges;
}

function setupAction(setup: AutomationWorkspaceSetup, reviews: AutomationReview[]) {
  const copy = automationCopy();
  if (
    reviews.some(
      ({ kind }) =>
        (kind === 'job' && setup.step === 'job') || (kind === 'voice' && setup.step === 'publish'),
    )
  )
    return copy.setupDetails;
  return copy.setupSteps[setup.step];
}

function RunActivity({ activity }: { activity: AutomationItem['activity'] }) {
  const copy = automationCopy();
  return (
    <>
      {!!activity?.running && <Badge>{copy.runningCount(activity.running)}</Badge>}
      {!!activity?.waiting && <Badge>{copy.waitingCount(activity.waiting)}</Badge>}
    </>
  );
}

function Dated({ label, at, zone }: { label: string; at: string; zone: string }) {
  return (
    <span className="text-xs text-muted-foreground">
      {label} <AutomationTime at={at} zone={zone} dateOnly />
    </span>
  );
}

function AutomationTime({
  at,
  zone,
  showZone,
  dateOnly,
}: {
  at: string;
  zone: string;
  showZone?: boolean;
  dateOnly?: boolean;
}) {
  const formatted = new Intl.DateTimeFormat(automationLanguage(), {
    dateStyle: 'medium',
    ...(dateOnly ? {} : { timeStyle: 'short' }),
    timeZone: zone,
  }).format(new Date(at));
  return (
    <bdi>
      <time dateTime={at}>{formatted}</time>
      {showZone ? ` ${zone}` : null}
    </bdi>
  );
}
