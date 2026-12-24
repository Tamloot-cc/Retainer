import { Trans, useLingui } from '@lingui/react/macro';
import type { AutomationItem, AutomationRef, AutomationReview } from '@retainer/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { Check, Search } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { useUiLanguage } from '../../locales/context.js';
import { type uiFormat, useUiFormat } from '../../locales/format.js';
import { Badge, Button, Empty, Loading, Notice, Page } from '../../ui/index.js';
import { SelectMenu } from '../../ui/picker.js';
import { NewAutomation } from '../agent/automation.js';
import { canStart } from '../agent/chats-search.js';
import { useSimple } from '../developer.js';
import { byCursor, QueryError, ReadMore } from '../state.js';
import { type AttentionJob, type AttentionLine, attentionLines } from './attention.js';
import { useAutomationCopy } from './copy.js';
import { decisionLink } from './decision-link.js';
import { OperationFailure } from './failure.js';
import type { AutomationsSearch } from './search.js';

const statusFilters = ['active', 'completed', 'paused', 'archived', 'off'] as const;
/** Groups shown before "Show N more". */
const FIRST_GROUPS = 4;
const actionClass =
  'inline-flex h-8 shrink-0 items-center justify-center whitespace-nowrap rounded-md border border-input bg-background px-3 text-sm font-medium hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring pointer-coarse:min-h-11';
const nameLink =
  'inline-flex items-center rounded-sm font-medium text-foreground pointer-coarse:min-h-11 hover:underline focus-visible:outline-2 focus-visible:outline-ring underline-offset-4';
const columns =
  '@[48rem]/automation-list:grid @[48rem]/automation-list:grid-cols-[minmax(0,1fr)_3rem_3rem_2.5rem_5rem_5.5rem_7.5rem] @[48rem]/automation-list:gap-x-3';
const usageKeys = ['phone', 'agent', 'llm'] as const;

export function AutomationsPage() {
  const simple = useSimple();
  const copy = useAutomationCopy();
  const hebrew = useUiLanguage().locale === 'he';
  const search: AutomationsSearch = useSearch({ from: '/automations' });
  const { session } = useWorkspace();
  const navigate = useNavigate({ from: '/automations' });
  const [typed, setTyped] = useState<string>(search.q ?? '');
  const lastQuery = useRef(search.q);
  const restoreItem = useLocation({ select: ({ state }) => state?.automationItem });
  const restored = useRef(false);
  // Needs attention has its own section now, so its old URL opens the list of active ones.
  const filter = statusFilters.find((value) => value === search.filter) ?? 'active';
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

  const key = [session.workspace.id, 'automations', session.actor, session.scopes];
  const attention = useInfiniteQuery({
    queryKey: [...key, 'attention'],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.listAutomations({
          view: 'attention',
          cursor: context.pageParam,
          signal: context.signal,
        }),
      ),
    ...byCursor,
    refetchOnMount: 'always',
  });
  const query = useInfiniteQuery({
    queryKey: [...key, filter, search.q ?? ''],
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
  const unavailable = data?.pages[0]?.unavailable ?? [];
  const canCreate = canStart('automation', session);
  const attentionData =
    !attention.error || isTransientReadError(attention.error) ? attention.data : undefined;
  const { data: zone } = useQuery({
    queryKey: [session.workspace.id, 'time-zone'],
    queryFn: ({ signal }) => api.workspaceTimeZone(signal),
    enabled: items.length > 0 || setups.length > 0 || !!attentionData,
  });
  const timeZone = zone?.timeZone ?? 'UTC';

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
      <div className="flex flex-col gap-8 text-sm">
        <AttentionSection
          query={attention}
          data={attentionData}
          origin={search}
          // One failure, one recovery: when both reads fail, the list's error retries both.
          quietError={!!query.error && !query.isFetchNextPageError}
        />
        <section aria-label={copy.title} className="flex flex-col gap-3">
          <search className="flex gap-2" aria-label={copy.search}>
            <label className="flex min-h-11 min-w-0 flex-[1_1_10rem] items-center gap-2 rounded-md border border-input px-3 focus-within:ring-2 focus-within:ring-ring sm:max-w-80">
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
              label={copy.status}
              className="min-h-11 w-auto shrink-0 gap-2 px-3"
              value={filter}
              prefix={`${copy.status}:`}
              options={statusFilters.map((value) => ({ value, label: copy.filters[value] }))}
              onChange={(value) => {
                const next = statusFilters.find((entry) => entry === value);
                if (next)
                  void navigate({
                    search: {
                      ...(next === 'active' ? {} : { filter: next }),
                      q: typed.trim() || undefined,
                    },
                    resetScroll: false,
                  });
              }}
            />
          </search>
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
              retry={() => {
                void query.refetch();
                if (attention.error) void attention.refetch();
              }}
              retrying={query.isFetching}
            />
          )}
          {query.isPending && <Loading>{copy.loading}</Loading>}
          {(items.length > 0 || setups.length > 0) && (
            <div className="@container/automation-list">
              {!simple && (
                <div
                  aria-hidden
                  className={`hidden px-4 pb-2 text-xs text-muted-foreground ${columns}`}
                >
                  <div>{copy.columns.automation}</div>
                  {usageKeys.map((key) => (
                    <div key={key} className="text-center">
                      {copy.usage[key]}
                    </div>
                  ))}
                  <div>{copy.columns.progress}</div>
                  <div>{copy.columns.lastRan}</div>
                  <div>{copy.columns.next}</div>
                </div>
              )}
              <ul
                aria-label={copy.title}
                className="divide-y divide-border rounded-xl border border-border"
              >
                {setups.map((setup) => (
                  <li key={setup.requestId} className={`px-3 py-3 md:px-4 ${columns}`}>
                    <div className="min-w-0">
                      <p className="font-medium wrap-anywhere">{setup.title}</p>
                      <ContinueAutomation requestId={setup.requestId}>
                        <Trans>Continue</Trans>
                      </ContinueAutomation>
                      <p className="text-muted-foreground">
                        <Trans>Draft · Continue</Trans>
                      </p>
                    </div>
                  </li>
                ))}
                {items.map((item) => (
                  <AutomationRow
                    key={`${item.ref.kind}:${item.ref.id}`}
                    item={item}
                    origin={search}
                    timeZone={timeZone}
                  />
                ))}
              </ul>
            </div>
          )}
          {query.isSuccess && !items.length && !setups.length && (
            <Empty
              title={search.q ? copy.noMatch : copy.empty[filter]}
              action={
                !search.q && canCreate && filter === 'active' ? (
                  <NewAutomation origin={search} />
                ) : undefined
              }
              description={
                search.q
                  ? copy.changeSearch
                  : filter === 'active' && canCreate
                    ? copy.gettingStarted
                    : undefined
              }
            />
          )}
          <ReadMore query={query} label={copy.more} failure={copy.moreError} />
        </section>
      </div>
    </Page>
  );
}

/** Labels collapse into the column headings only inside a wide automation list. */
function UsageIndicators({ usage }: { usage: AutomationItem['usage'] }) {
  const copy = useAutomationCopy();
  return usageKeys.map((key) => (
    <span
      key={key}
      className={`items-center gap-1 text-xs text-muted-foreground @[48rem]/automation-list:justify-center ${usage[key] ? 'inline-flex' : 'hidden @[48rem]/automation-list:block'}`}
    >
      {usage[key] && (
        <>
          <Check size={14} aria-hidden />
          <span className="@[48rem]/automation-list:sr-only">{copy.usage[key]}</span>
        </>
      )}
    </span>
  ));
}

/** Reopens the chat an automation request came from. */
export function ContinueAutomation({
  requestId,
  variant,
  children,
}: {
  requestId: string;
  variant?: 'primary';
  children: ReactNode;
}) {
  const navigate = useNavigate();
  const open = useMutation({
    mutationFn: () => api.automationRequestChat(requestId),
    onSuccess: (chat) => navigate({ to: '/chat/$id', params: { id: chat.id } }),
  });
  return (
    <>
      <Button touch variant={variant} disabled={open.isPending} onClick={() => open.mutate()}>
        {children}
      </Button>
      {open.error && <Notice error>{<OperationFailure error={open.error} />}</Notice>}
    </>
  );
}

/**
 * What needs a person, one group per automation, one action per line. The
 * first few groups show; the rest wait behind "Show N more".
 */
function AttentionSection({
  query,
  data,
  origin,
  quietError,
}: {
  quietError: boolean;
  query: ReturnType<typeof useInfiniteQuery<Awaited<ReturnType<typeof api.listAutomations>>>>;
  data: { pages: Awaited<ReturnType<typeof api.listAutomations>>[] } | undefined;
  origin: AutomationsSearch;
}) {
  const simple = useSimple();
  const copy = useAutomationCopy();
  const [expanded, setExpanded] = useState(false);
  const items = data?.pages.flatMap((page) => page.items) ?? [];
  const setups = data?.pages.flatMap((page) => page.workspaceSetups ?? []) ?? [];
  const total = data?.pages[0]?.attentionCount;
  const groups = items
    .map((item) => ({ item, lines: attentionLines(item) }))
    .filter(({ lines }) => lines.length > 0);
  const count = groups.length + setups.length;
  // Setups count toward the first few too, so many setups can't push the rest out of reach.
  const shownSetups = expanded ? setups : setups.slice(0, FIRST_GROUPS);
  const shownGroups = expanded
    ? groups
    : groups.slice(0, Math.max(0, FIRST_GROUPS - shownSetups.length));
  const hidden = count - (shownSetups.length + shownGroups.length);
  const more = hidden > 0 || (!!query.hasNextPage && !expanded);
  return (
    <section aria-labelledby="needs-attention" className="flex flex-col gap-3">
      <h2 id="needs-attention" className="flex items-center gap-2 text-base font-semibold">
        {copy.needsAttention}
        {total ? (
          <bdi className="rounded-full bg-muted px-1.5 text-xs font-semibold tabular-nums">
            {total.toLocaleString()}
          </bdi>
        ) : null}
      </h2>
      {query.error && !query.isFetchNextPageError && !quietError ? (
        <QueryError
          error={query.error}
          title={data ? copy.refreshError : copy.loadError}
          stale={data ? copy.lastResults : undefined}
          retry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : null}
      {query.isPending ? <Loading>{copy.loading}</Loading> : null}
      {query.isSuccess && !count ? (
        <p className="text-muted-foreground">{copy.nothingNeedsYou}</p>
      ) : null}
      {count ? (
        <ul
          aria-label={copy.needsAttention}
          className="divide-y divide-border rounded-xl border border-border"
        >
          {shownSetups.map((setup) => (
            <li key={setup.requestId} className="px-3 py-3 md:px-4">
              <h3 className="flex min-h-7 items-center">
                <bdi className="wrap-anywhere font-medium">{setup.title}</bdi>
              </h3>
              <AttentionRow
                title={copy.setupSteps[setup.step]}
                text={copy.continueSetupText}
                action={
                  <ContinueAutomation requestId={setup.requestId}>
                    {copy.continueSetup}
                  </ContinueAutomation>
                }
              />
            </li>
          ))}
          {shownGroups.map(({ item, lines }) => (
            <li key={`${item.ref.kind}:${item.ref.id}`} className="px-3 py-3 md:px-4">
              <h3 className="flex min-h-7 flex-wrap items-center gap-x-2">
                <AutomationLink target={item.ref} origin={origin} className={nameLink}>
                  <bdi className="wrap-anywhere">
                    {item.name ??
                      (item.ref.kind === 'question' ? copy.assignedQuestion : copy.untitled)}
                  </bdi>
                </AutomationLink>
                {!simple && <UsageIndicators usage={item.usage} />}
              </h3>
              <ul>
                {lines.map((line) => (
                  <AttentionLineRow key={lineKey(line)} item={item} line={line} origin={origin} />
                ))}
              </ul>
            </li>
          ))}
        </ul>
      ) : null}
      {more || expanded ? (
        <div>
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            className="inline-flex min-h-11 items-center font-medium text-foreground underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring"
          >
            {expanded ? copy.showFewer : hidden > 0 ? copy.showMore(hidden) : copy.more}
          </button>
        </div>
      ) : null}
      {expanded ? <ReadMore query={query} label={copy.more} failure={copy.moreError} /> : null}
    </section>
  );
}

function lineKey(line: AttentionLine) {
  switch (line.kind) {
    case 'review':
      return `review:${line.review.kind}`;
    case 'setup':
      return `setup:${line.setup.requestId}`;
    case 'follow_up':
      return `follow:${line.followUp.planId}`;
    case 'jobs':
    case 'plan':
    case 'other':
      return `${line.kind}:${line.reason}`;
  }
}

/** One line: what it is and one sentence on the left, its one action on the right. */
function AttentionRow({
  title,
  text,
  action,
}: {
  title: ReactNode;
  text?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <li className="flex min-h-14 flex-wrap items-center gap-x-4 gap-y-3 py-2">
      <div className="min-w-0 flex-[1_1_20rem]">
        <p className="wrap-anywhere">{title}</p>
        {text ? <p className="wrap-anywhere text-muted-foreground">{text}</p> : null}
      </div>
      {action ? <div className="flex max-md:w-full">{action}</div> : null}
    </li>
  );
}

/** Show the count even when none of these jobs made the recent exceptions list. */
function JobNames({
  jobs,
  total,
  origin,
}: {
  jobs: AttentionJob[];
  total: number;
  origin: AutomationsSearch;
}) {
  const copy = useAutomationCopy();
  const [first] = jobs;
  const many = total > 1;
  if (!first || (many && !first.label)) return <>{copy.jobCount(total)}</>;
  return (
    <>
      {many ? `${copy.jobCount(total)}, ${copy.including} ` : null}
      <AutomationLink
        target={first.ref}
        origin={origin}
        className="inline-flex items-center font-medium text-foreground underline underline-offset-4 pointer-coarse:min-h-11"
      >
        <bdi>{first.label ?? copy.aJob}</bdi>
      </AutomationLink>
    </>
  );
}

function AttentionLineRow({
  item,
  line,
  origin,
}: {
  item: AutomationItem;
  line: AttentionLine;
  origin: AutomationsSearch;
}) {
  const { t } = useLingui();
  const simple = useSimple();
  const copy = useAutomationCopy();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: [session.workspace.id, 'automations'] }),
      client.invalidateQueries({ queryKey: [session.workspace.id, 'jobs'] }),
    ]);
  // How many went back in line: the bulk retry skips jobs that can't run again.
  const retry = useMutation({
    mutationFn: async (target: 'plan' | AttentionJob[]): Promise<number> => {
      if (target === 'plan') {
        if (!item.activeVersionId) throw new Error(copy.reasons.failing);
        return (await api.retryJobPlanJobs(item.ref.id, item.activeVersionId)).affectedJobs;
      }
      const results = await Promise.allSettled(target.map((job) => api.retryJob(job.jobId ?? '')));
      const succeeded = results.filter(({ status }) => status === 'fulfilled').length;
      if (!succeeded && results[0]?.status === 'rejected') throw results[0].reason;
      return succeeded;
    },
    onSuccess: refresh,
  });
  const reviews = item.reviews ?? (item.review ? [item.review] : []);
  switch (line.kind) {
    case 'review': {
      const { review } = line;
      const draft = item.state === 'draft' || item.state === 'awaiting_publication';
      const title =
        review.kind === 'job' && review.action === 'access'
          ? copy.accessToAllow
          : review.kind === 'voice'
            ? copy.voiceChanges
            : draft
              ? copy.draftToReview
              : copy.changesToApprove;
      const text =
        review.kind === 'job' && review.action === 'access'
          ? copy.accessText
          : draft
            ? (item.description ?? undefined)
            : copy.changesText;
      return (
        <AttentionRow
          title={title}
          text={text}
          action={
            <AutomationReviewLink
              review={review}
              origin={origin}
              target={item.ref}
              label={reviewLabel(review, item.state, reviews.length > 1, copy)}
            />
          }
        />
      );
    }
    case 'setup':
      return (
        <AttentionRow
          title={copy.setupSteps[line.setup.step]}
          text={copy.continueSetupText}
          action={
            <ContinueAutomation requestId={line.setup.requestId}>
              {copy.continueSetup}
            </ContinueAutomation>
          }
        />
      );
    case 'plan':
      return (
        <AttentionRow
          title={line.reason === 'failure_pause' ? copy.pausedAfterFailures : copy.blockedRule}
          text={line.reason === 'failure_pause' ? copy.pausedText : copy.blockedText}
          action={
            <AutomationLink target={item.ref} origin={origin} className={actionClass}>
              {line.reason === 'failure_pause' ? copy.seeWhatFailed : copy.seeWhy}
            </AutomationLink>
          }
        />
      );
    case 'jobs': {
      const many = line.total !== 1;
      // One job opens itself; several open the plan, where all of them are listed. A question
      // reference is only right for answering it.
      const [first] = line.jobs;
      const open = (forQuestion = false) =>
        !many && first && (forQuestion || first.ref.kind !== 'question') ? first.ref : item.ref;
      const names = <JobNames jobs={line.jobs} total={line.total} origin={origin} />;
      if (line.reason === 'failing') {
        const sampled = line.jobs.filter((job) => job.jobId && job.retry?.ok);
        const bulk =
          item.ref.kind === 'plan' &&
          !!item.activeVersionId &&
          item.actions.retry.ok &&
          (many || !first);
        const canRetry = bulk || sampled.length > 0;
        const target = bulk ? 'plan' : sampled;
        const retryLabel =
          bulk && many
            ? copy.retryAll(line.total)
            : sampled.length > 1
              ? copy.retrySome(sampled.length)
              : copy.retry;
        return (
          <AttentionRow
            title={
              <>
                {names} {copy.hasError(many)}
              </>
            }
            text={
              retry.error ? (
                <span className="text-destructive">{<OperationFailure error={retry.error} />}</span>
              ) : retry.isSuccess ? (
                <span role="status">{copy.retried(retry.data)}</span>
              ) : (
                copy.errorText(many)
              )
            }
            action={
              canRetry ? (
                <Button touch disabled={retry.isPending} onClick={() => retry.mutate(target)}>
                  {retry.isPending ? copy.retrying : retryLabel}
                </Button>
              ) : (
                <AutomationLink target={open()} origin={origin} className={actionClass}>
                  {copy.open}
                </AutomationLink>
              )
            }
          />
        );
      }
      if (line.reason === 'external_action')
        return (
          <AttentionRow
            title={
              first && !many ? (
                <>
                  {copy.wasSent} {names} {copy.sentQuestion}
                </>
              ) : (
                copy.uncertainMessages(line.total)
              )
            }
            text={copy.sentText(many)}
            action={
              <AutomationLink target={open()} origin={origin} className={actionClass}>
                {copy.checkMessage(line.total)}
              </AutomationLink>
            }
          />
        );
      if (line.reason === 'question')
        return (
          <AttentionRow
            title={
              <>
                {names} {copy.hasQuestion(many)}
              </>
            }
            text={copy.questionText(many)}
            action={
              <AutomationLink target={open(true)} origin={origin} className={actionClass}>
                {copy.answer}
              </AutomationLink>
            }
          />
        );
      return (
        <AttentionRow
          title={
            <>
              {names} {copy.missedStart(many)}
            </>
          }
          text={copy.missedText}
          action={
            <AutomationLink target={open()} origin={origin} className={actionClass}>
              {copy.review}
            </AutomationLink>
          }
        />
      );
    }
    case 'follow_up': {
      const { followUp } = line;
      const name = followUp.name ?? copy.untitled;
      const target = { kind: 'plan', id: followUp.planId } as const;
      return (
        <AttentionRow
          title={
            simple ? (
              <>
                <bdi>{name}</bdi> ·{' '}
                {followUp.review
                  ? t`Review follow-up`
                  : followUp.state === 'paused'
                    ? t`Paused`
                    : followUp.state === 'blocked'
                      ? t`Blocked`
                      : t`Needs attention`}
              </>
            ) : followUp.review ? (
              `${copy.afterCall}: ${name}`
            ) : followUp.state === 'paused' ? (
              copy.followUpPaused(name)
            ) : followUp.state === 'blocked' ? (
              copy.followUpBlocked(name)
            ) : (
              copy.followUpNeeds(name)
            )
          }
          text={followUp.review ? copy.changesText : copy.followUpText}
          action={
            followUp.review ? (
              <AutomationReviewLink
                review={followUp.review}
                origin={origin}
                target={target}
                label={
                  followUp.review.action === 'access' ? copy.reviewAccess : copy.reviewFollowUp
                }
              />
            ) : (
              <AutomationLink target={target} origin={origin} className={actionClass}>
                {followUp.attention.includes('failure_pause') ? copy.seeWhatFailed : copy.open}
              </AutomationLink>
            )
          }
        />
      );
    }
    case 'other':
      return (
        <AttentionRow
          title={copy.reasons[line.reason]}
          action={
            <AutomationLink target={item.ref} origin={origin} className={actionClass}>
              {copy.open}
            </AutomationLink>
          }
        />
      );
  }
}

/** "Today", "Yesterday" or "Dec 15", in the workspace's time zone. */
function dayLabel(
  at: string,
  timeZone: string,
  copy: ReturnType<typeof useAutomationCopy>,
  format: ReturnType<typeof uiFormat>,
) {
  const key = (date: Date) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  const days = (date: Date) => {
    const [y = 0, m = 1, d = 1] = key(date).split('-').map(Number);
    return Date.UTC(y, m - 1, d) / 86_400_000;
  };
  const diff = days(new Date(at)) - days(new Date());
  if (diff === 0) return copy.today;
  if (diff === -1) return copy.yesterday;
  return format.date(new Date(at), { month: 'short', day: 'numeric', timeZone });
}

function Cell({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="text-muted-foreground tabular-nums @max-[48rem]/automation-list:text-[13px]">
      {children ? (
        <>
          <span className="@[48rem]/automation-list:hidden">{label}: </span>
          {children}
        </>
      ) : null}
    </div>
  );
}

/** One automation: its name and how it starts, how many are in progress, when it last ran and runs next. */
function AutomationRow({
  item,
  origin,
  timeZone,
}: {
  item: AutomationItem;
  origin: AutomationsSearch;
  timeZone: string;
}) {
  const { t } = useLingui();
  const simple = useSimple();
  const { ref, start, state, name, recordLabel } = item;
  const format = useUiFormat();
  const copy = useAutomationCopy();
  const startLabel =
    start.kind === 'record_change' && start.operation === 'create'
      ? copy.onCreate
      : copy.starts[start.kind];
  const title = name ?? (ref.kind === 'question' ? copy.assignedQuestion : copy.untitled);
  // An agent's own plan is part of the agent, so it adds to this row and has none of its own.
  const own = item.followUps?.find(({ owned }) => owned);
  // It needs no line either: say what the agent does, not that it is a voice.
  const works = !!own && start.kind === 'voice';
  const afterCalls = item.followUps?.filter(({ owned }) => !owned) ?? [];
  const quiet = ['active', 'running', 'waiting', 'scheduled', 'queued', 'ready'].includes(state);
  // A job counts itself while it's live; a plan or voice gives its own counts.
  const inProgress =
    ref.kind === 'job' || ref.kind === 'question'
      ? ['running', 'waiting', 'queued', 'needs_you'].includes(state)
        ? 1
        : 0
      : (item.counts?.active ??
        [item.activity, own?.activity].reduce(
          (sum, activity) => sum + (activity?.running ?? 0) + (activity?.waiting ?? 0),
          0,
        ));
  // A finished or missed start is history, not what comes next.
  const next =
    start.at &&
    !start.missed &&
    !['done', 'stopped', 'expired', 'archived', 'off'].includes(state) &&
    new Date(start.at).getTime() > Date.now()
      ? start.at
      : undefined;
  const lastRan = [item.lastRunAt ?? item.lastConversationAt, own?.lastRunAt]
    .filter((at) => at !== undefined)
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
  const originalZone = start.timeZone && start.timeZone !== timeZone ? start.timeZone : undefined;
  if (simple)
    return (
      <li className="space-y-3 px-4 py-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <AutomationLink target={ref} origin={origin} className={nameLink}>
            <bdi>{title}</bdi>
          </AutomationLink>
          <Badge
            tone={state === 'active' ? 'success' : item.attention.length ? 'pending' : undefined}
          >
            {state === 'active' ? t`On` : state === 'archived' ? t`Off` : copy.states[state]}
          </Badge>
          {item.attention.includes('failure_pause') && (
            <Badge tone="error">
              <Trans>Paused after repeated failures</Trans>
            </Badge>
          )}
        </div>
        {item.description && (
          <p dir="auto" className="wrap-anywhere">
            {item.description}
          </p>
        )}
        {recordLabel && (
          <p>
            <bdi>{recordLabel}</bdi>
          </p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-muted-foreground">
            {lastRan ? (
              <>
                <Trans>Last activity</Trans> <bdi>{dayLabel(lastRan, timeZone, copy, format)}</bdi>{' '}
                <Trans>· See activity for the result</Trans>
              </>
            ) : (
              t`No activity yet`
            )}
            {next && (
              <>
                {' '}
                <Trans>· Next</Trans>{' '}
                <AutomationTime
                  at={next}
                  zone={originalZone ?? timeZone}
                  showZone={!!originalZone}
                />
              </>
            )}
          </p>
          <AutomationLink target={ref} origin={origin} className={actionClass}>
            <Trans>View activity</Trans>
          </AutomationLink>
        </div>
        {afterCalls.map((followUp) => (
          <div key={followUp.planId} className="space-y-1 border-t border-border pt-3">
            <p className="flex flex-wrap items-center gap-x-2">
              <AutomationLink
                target={{ kind: 'plan', id: followUp.planId }}
                origin={origin}
                className={nameLink}
              >
                <bdi>{followUp.name ?? copy.untitled}</bdi>
              </AutomationLink>
              <Badge tone={followUp.state === 'active' ? 'success' : 'pending'}>
                {followUp.state === 'active' ? t`On` : copy.followUpState[followUp.state]}
              </Badge>
            </p>
            {followUp.goal && <p dir="auto">{followUp.goal}</p>}
            <p dir="auto" className="text-muted-foreground">
              {followUp.lastJobOutcome ??
                (followUp.lastRunAt
                  ? dayLabel(followUp.lastRunAt, timeZone, copy, format)
                  : t`No activity yet`)}
            </p>
          </div>
        ))}
      </li>
    );
  return (
    <li className="min-w-0">
      <div
        className={`flex flex-wrap gap-x-4 gap-y-1 px-3 py-3 @[48rem]/automation-list:items-center md:px-4 ${columns}`}
      >
        <div className="min-w-0 basis-full">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <AutomationLink target={ref} origin={origin} className={nameLink}>
              <bdi className="wrap-anywhere">{title}</bdi>
            </AutomationLink>
            {start.missed && state !== 'archived' ? (
              <Badge tone="pending">{copy.reasons.missed_start}</Badge>
            ) : !quiet || origin.filter ? (
              <Badge
                tone={
                  state === 'done' || state === 'active'
                    ? 'success'
                    : state === 'blocked' || state === 'paused' || state === 'needs_you'
                      ? 'pending'
                      : undefined
                }
              >
                {copy.states[state]}
              </Badge>
            ) : null}
            {ref.kind !== 'plan' && item.attention.includes('failing') ? (
              <Badge tone="error">{copy.reasons.failing}</Badge>
            ) : null}
          </p>
          <p className="wrap-anywhere text-muted-foreground">
            {start.kind === 'schedule' && start.label
              ? null
              : works
                ? t`Works on assignments`
                : startLabel}
            {start.label && start.kind === 'schedule' ? <bdi>{start.label}</bdi> : null}
            {start.label && start.kind !== 'schedule' ? (
              <>
                {' · '}
                <bdi>{start.label}</bdi>
              </>
            ) : null}
            {recordLabel ? (
              <>
                {' · '}
                <bdi>{recordLabel}</bdi>
              </>
            ) : null}
          </p>
        </div>
        <UsageIndicators usage={item.usage} />
        <Cell label={copy.columns.progress}>{inProgress ? <bdi>{inProgress}</bdi> : null}</Cell>
        <Cell label={copy.columns.lastRan}>
          {lastRan ? <bdi>{dayLabel(lastRan, timeZone, copy, format)}</bdi> : null}
        </Cell>
        <Cell label={copy.columns.next}>
          {next ? (
            <AutomationTime at={next} zone={originalZone ?? timeZone} showZone={!!originalZone} />
          ) : null}
        </Cell>
      </div>
      {afterCalls.map((followUp) => (
        <div
          key={followUp.planId}
          className={`flex flex-wrap gap-x-4 gap-y-1 px-3 pb-3 @[48rem]/automation-list:items-center md:px-4 ${columns}`}
        >
          <p className="min-w-0 basis-full">
            <span className="text-muted-foreground">{copy.afterCall}: </span>
            <AutomationLink
              target={{ kind: 'plan', id: followUp.planId }}
              origin={origin}
              className={nameLink}
            >
              <bdi className="wrap-anywhere">{followUp.name ?? copy.untitled}</bdi>
            </AutomationLink>
            {followUp.state !== 'active' ? (
              <>
                {' '}
                <Badge tone={followUp.state === 'disabled' ? undefined : 'pending'}>
                  {copy.followUpState[followUp.state]}
                </Badge>
              </>
            ) : null}
          </p>
          <UsageIndicators usage={followUp.usage} />
          <Cell label={copy.columns.progress}>
            {(followUp.activity?.running ?? 0) + (followUp.activity?.waiting ?? 0) || null}
          </Cell>
          <Cell label={copy.columns.lastRan}>
            {followUp.lastRunAt ? (
              <bdi>{dayLabel(followUp.lastRunAt, timeZone, copy, format)}</bdi>
            ) : null}
          </Cell>
          <div className="hidden @[48rem]/automation-list:block" />
        </div>
      ))}
    </li>
  );
}

export function AutomationLink({
  target,
  origin,
  chatId,
  className,
  children,
}: {
  target: AutomationRef;
  origin?: AutomationsSearch;
  /** The chat that goes on beside the automation once it opens. */
  chatId?: string | undefined;
  className?: string;
  children: ReactNode;
}) {
  const previous = useLocation({ select: (location) => location.state });
  const id = origin ? `automation-${target.kind}-${target.id}` : undefined;
  const state = {
    automationsSearch: origin ?? previous?.automationsSearch,
    automationItem: id ?? previous?.automationItem,
    ...(chatId && { automationChatId: chatId }),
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

function AutomationReviewLink({
  review,
  origin,
  target,
  label,
}: {
  review: AutomationReview;
  origin: AutomationsSearch;
  target: AutomationRef;
  label: string;
}) {
  const state = {
    automationsSearch: origin,
    automationItem: `automation-${target.kind}-${target.id}`,
  };
  return (
    <Link
      className={actionClass}
      {...decisionLink(
        review.requestId,
        review.kind === 'job'
          ? { id: review.draftId, kind: 'job' }
          : { id: review.id, kind: 'voice', proposal: review.proposalId },
      )}
      state={state}
    >
      {label}
    </Link>
  );
}

function reviewLabel(
  review: AutomationReview,
  state: AutomationItem['state'],
  multiple: boolean,
  copy: ReturnType<typeof useAutomationCopy>,
) {
  if (review.kind === 'job' && review.action === 'access') return copy.reviewAccess;
  if (multiple) return review.kind === 'voice' ? copy.reviewVoice : copy.reviewJob;
  return state === 'draft' || state === 'awaiting_publication'
    ? copy.reviewDraft
    : copy.reviewChanges;
}

/** Month and day (the year only when it isn't this one) and the time. */
function AutomationTime({ at, zone, showZone }: { at: string; zone: string; showZone?: boolean }) {
  const format = useUiFormat();
  const year = (d: Date) =>
    new Intl.DateTimeFormat('en', { year: 'numeric', timeZone: zone }).format(d);
  const formatted = format.timestamp(
    new Date(at),
    {
      month: 'short',
      day: 'numeric',
      ...(year(new Date(at)) === year(new Date()) ? {} : { year: 'numeric' }),
      timeZone: zone,
    },
    { hour: 'numeric', minute: '2-digit', timeZone: zone },
  );
  return (
    <bdi>
      <time dateTime={at}>{formatted}</time>
      {showZone ? ` ${zone}` : null}
    </bdi>
  );
}
