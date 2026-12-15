import type { AutomationFilter, AutomationItem, AutomationRef } from '@retainer/shared';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { ChevronRight, Search } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { Badge, Empty, Loading, Notice, Page, Stack } from '../../ui/index.js';
import { NewAutomation } from '../agent/automation.js';
import { canStart } from '../agent/chats-search.js';
import { byCursor, QueryError, ReadMore } from '../state.js';
import { automationCopy, automationLanguage } from './copy.js';
import type { AutomationsSearch } from './search.js';
import { AutomationSetup } from './setup.js';

const filters = ['all', 'attention', 'active', 'completed', 'setups'] as const;

export function AutomationsPage() {
  const copy = automationCopy();
  const hebrew = automationLanguage() === 'he';
  const search = useSearch({ from: '/automations' });
  const { session } = useWorkspace();
  const navigate = useNavigate({ from: '/automations' });
  const [typed, setTyped] = useState<string>(search.q ?? '');
  const lastQuery = useRef(search.q);
  const restoreItem = useLocation({ select: ({ state }) => state?.automationItem });
  const restored = useRef(false);
  const filter: AutomationFilter = search.filter ?? 'all';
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
          filter,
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
  const setups = data?.pages.flatMap((page) => page.setups ?? []) ?? [];
  const unavailable = data?.pages[0]?.unavailable ?? [];
  const canCreate = canStart('automation', session);
  const { data: zone } = useQuery({
    queryKey: [session.workspace.id, 'time-zone'],
    queryFn: ({ signal }) => api.workspaceTimeZone(signal),
    enabled: items.some((item) => item.start.at !== undefined),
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
        <div className="grid gap-3 lg:flex lg:items-center lg:justify-between">
          <nav aria-label={copy.filter} className="flex flex-wrap items-center gap-0.5 sm:gap-1">
            {filters.map((value) => (
              <Link
                key={value}
                to="/automations"
                search={{
                  ...(typed.trim() ? { q: typed.trim() } : {}),
                  ...(value === 'all' ? {} : { filter: value }),
                }}
                resetScroll={false}
                aria-current={filter === value ? 'page' : undefined}
                className={`inline-flex min-h-11 min-w-11 items-center justify-center rounded-md px-1 text-[13px] font-medium hover:bg-hover sm:px-3 sm:text-sm ${filter === value ? 'bg-muted text-foreground' : 'text-muted-foreground'}`}
              >
                {copy.filters[value]}
              </Link>
            ))}
          </nav>
          <label className="flex min-h-11 min-w-0 items-center gap-2 rounded-lg border border-border px-3 lg:w-64 focus-within:ring-2 focus-within:ring-ring">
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
        {setups.length > 0 && (
          <ul
            aria-label={copy.continueSetup}
            className="divide-y divide-border rounded-xl border border-border"
          >
            {setups.map((setup) => (
              <li key={setup.requestId}>
                <Link
                  className="flex min-h-11 items-center justify-between gap-3 rounded-lg px-4 py-3 hover:bg-hover"
                  to="/automations"
                  search={{ ...search, setup: setup.requestId }}
                  aria-current={search.setup === setup.requestId ? 'true' : undefined}
                >
                  <bdi className="font-medium">{setup.title}</bdi>
                  <ChevronRight size={16} aria-hidden className="shrink-0 rtl:rotate-180" />
                </Link>
              </li>
            ))}
          </ul>
        )}
        {items.length > 0 && (
          <ul
            aria-label={copy.title}
            className="divide-y divide-border rounded-xl border border-border"
          >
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
            title={
              search.q
                ? copy.noMatch
                : filter === 'all' && unavailable.includes('jobs')
                  ? copy.noCalls
                  : copy.empty[filter]
            }
            description={
              search.q
                ? copy.changeSearch
                : filter === 'all' && canCreate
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
  const otherAttention = attention.filter(
    (reason) => reason !== 'missed_start' && reason !== 'follow_up',
  );
  const originalZone = start.timeZone !== timeZone ? start.timeZone : undefined;
  const startLabel =
    start.kind === 'record_change' && start.operation === 'create'
      ? copy.onCreate
      : copy.starts[start.kind];
  return (
    <li className="min-w-0">
      <AutomationLink
        target={ref}
        origin={origin}
        className="flex min-h-11 min-w-0 items-center gap-3 rounded-lg px-4 py-3 hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
          <div className="min-w-0 flex-1">
            <p className="wrap-anywhere font-medium">
              <bdi>{name ?? (ref.kind === 'question' ? copy.assignedQuestion : copy.untitled)}</bdi>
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
              {!!counts?.active && (
                <span>
                  · <bdi>{counts.active}</bdi> {copy.active}
                </span>
              )}
            </p>
            {description && (
              <p dir="auto" className="line-clamp-1 wrap-anywhere text-sm text-muted-foreground">
                {description}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 sm:justify-end">
            {attention.length > 0 && (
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
            {!(state === 'needs_you' && attention.length > 0) && (
              <Badge tone={state === 'done' || state === 'active' ? 'success' : undefined}>
                {start.missed ? copy.reasons.missed_start : copy.states[state]}
              </Badge>
            )}
          </div>
        </div>
        <ChevronRight
          size={16}
          className="shrink-0 text-muted-foreground rtl:rotate-180"
          aria-hidden
        />
      </AutomationLink>
      {item.review?.kind === 'job' && (
        <Link
          className="ms-4 inline-flex min-h-11 items-center text-sm underline"
          to="/jobs/drafts/$draftId"
          params={{ draftId: item.review.draftId }}
        >
          {item.state === 'draft' ? 'Review draft' : 'Review changes'}
        </Link>
      )}
      {item.review?.kind === 'voice' && (
        <Link
          className="ms-4 inline-flex min-h-11 items-center text-sm underline"
          to="/voice-agents/$id"
          params={{ id: item.review.id }}
          search={{ proposal: item.review.proposalId }}
        >
          {item.state === 'awaiting_publication' ? 'Review draft' : 'Review changes'}
        </Link>
      )}
      {!item.review && item.setupRequestId && item.setupRequestId !== origin.setup && (
        <Link
          className="ms-4 inline-flex min-h-11 items-center text-sm underline"
          to="/automations"
          search={{ ...origin, setup: item.setupRequestId }}
        >
          Review draft
        </Link>
      )}
      {item.followUps?.length ? (
        <ul className="ms-4 border-s border-border ps-3 text-sm">
          {item.followUps.map((followUp) => (
            <li key={followUp.planId} className="min-w-0">
              <AutomationLink
                target={{ kind: 'plan', id: followUp.planId }}
                origin={origin}
                className="inline-flex min-h-11 flex-wrap items-center gap-x-2 wrap-anywhere underline underline-offset-4"
              >
                <span>{copy.afterCall}</span>
                <bdi>{followUp.name ?? copy.untitled}</bdi>
                {followUp.attention.length > 0 && (
                  <Badge tone="pending">{copy.filters.attention}</Badge>
                )}
                {followUp.state === 'paused' && <Badge>{copy.states.paused}</Badge>}
              </AutomationLink>
            </li>
          ))}
        </ul>
      ) : null}
      {otherAttention.length > 0 && (
        <div className="px-4 pb-3 text-sm">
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
                  <AutomationLink
                    target={entry.ref}
                    origin={origin}
                    className="inline-flex min-h-11 flex-wrap items-center gap-x-2 underline underline-offset-4"
                  >
                    {entry.recordLabel && <bdi>{entry.recordLabel}</bdi>}
                    <span>{entry.attention.map((reason) => copy.reasons[reason]).join(' · ')}</span>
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
    </li>
  );
}

function AutomationTime({ at, zone, showZone }: { at: string; zone: string; showZone: boolean }) {
  const formatted = new Intl.DateTimeFormat(automationLanguage(), {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: zone,
  }).format(new Date(at));
  return (
    <bdi>
      <time dateTime={at}>{formatted}</time>
      {showZone ? ` ${zone}` : null}
    </bdi>
  );
}
