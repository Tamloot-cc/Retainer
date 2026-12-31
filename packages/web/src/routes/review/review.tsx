import type { I18n } from '@lingui/core';
import { msg, t as translate } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { RetainerApiError } from '@retainer/sdk';
import type {
  AssertionView,
  JobQuestion,
  ReviewCollection,
  ReviewQueue,
  SchemaChange,
} from '@retainer/shared';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  ChevronFirst,
  ChevronRight,
  Info,
  MessageSquareText,
  Shapes,
  UserRoundX,
} from 'lucide-react';
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { readWithStaleData } from '../../api/read-errors.js';
import { fields } from '../../fields/index.js';
import { ActorBadge } from '../../provenance/index.js';
import { objectColor } from '../../ui/colors.js';
import { HomeNavigation, HomeScroll } from '../../ui/home-navigation.js';
import {
  Badge,
  Button,
  Checkbox,
  Empty,
  EventLink,
  IdentityTag,
  Loading,
  Muted,
  Notice,
  ObjectIcon,
  Page,
  RecordAvatar,
  RecordLink,
  RelativeTime,
  Row,
  Stack,
} from '../../ui/index.js';
import { nextIndex, usePageKeys } from '../../ui/keyboard.js';
import {
  MetaDot,
  MetaStrong,
  ReviewActions,
  ReviewCard,
  ReviewCardBody,
  ReviewCardFooter,
  ReviewCardHeader,
  type ReviewCategory,
  ReviewComparison,
  type ReviewFilter,
  ReviewGroup,
  ReviewIcon,
  ReviewIntroduction,
  ReviewNote,
  ReviewQueueFilter,
  ReviewReason,
  ReviewSelect,
  ReviewText,
  reviewCategories,
} from '../../ui/review.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';
import { AssignmentQuestionCard } from '../agents/question.js';
import { type AskedByAgent, useAgentQuestions } from '../agents/state.js';
import { AgentUpdates } from '../agents/updates.js';
import { AccountAccessRequests, useAccessRequests } from '../automations/access-requests.js';
import { AgentChangesSection } from '../automations/agent-changes.js';
import { MergeSuggestionCard } from '../records/merge.js';
import { CandidateRecord } from '../records/record-actions.js';
import { recordWriteFailure } from '../records/words.js';
import {
  isInitialWorkspaceSetup,
  SchemaChangeDetails,
  useSchemaChangeGroups,
  WorkspaceBindingChanges,
} from '../schema/change-details.js';
import { summarizeSchemaChange, useSchemaChanges } from '../schema/schema-model.js';
import { eventTitle, objectByName, QueryError, ReadMore, recordTitle, useView } from '../state.js';
import { useSimple } from '../view.js';
import { AgentQuestionCard } from './agent-question.js';
import { AssignedToYou } from './assigned-to-you.js';
import { DeletionRequestCard } from './deletion-request.js';
import { PREVIEW_LIMIT, reviewPreviewQuery, schemaChangesQuery } from './queries.js';
import { TodayPreview } from './today-preview.js';

const reasonText = {
  outranked: msg`A person or integration already set this field`,
  low_confidence: msg`The agent is not sure enough to apply this automatically`,
  unique_conflict: msg`Another record already has this value`,
};
type SchemaChangeGroups = ReturnType<typeof useSchemaChangeGroups>;

function SchemaChangeTitle({
  change,
  groups,
  done,
  simple,
}: {
  change: SchemaChange;
  groups: SchemaChangeGroups;
  done: boolean;
  simple: boolean;
}) {
  const { t, i18n } = useLingui();
  if (done) return t`Already in place`;
  if (!simple) {
    if (isInitialWorkspaceSetup(change)) return t`Initial workspace setup`;
    return groups.length
      ? summarizeSchemaChange(groups, i18n)
      : t`Change where contacts and conversations are saved`;
  }
  const object = groups.length === 1 ? groups[0] : undefined;
  const field = object?.fields.length === 1 ? object.fields[0] : undefined;
  return (
    <>
      {structureQuestion(object?.kind, field?.kind, i18n)}
      {[field, object].map(
        (target) =>
          target && (
            <Fragment key={target === field ? 'field' : 'object'}>
              {' '}
              · <bdi>{target.label}</bdi>
            </Fragment>
          ),
      )}
    </>
  );
}

function structureQuestion(object: string | undefined, field: string | undefined, i18n: I18n) {
  if (field === 'added') return translate(i18n)`Add a field?`;
  if (field === 'removed') return translate(i18n)`Delete a field?`;
  if (field) return translate(i18n)`Change a field?`;
  if (object === 'added') return translate(i18n)`Add a list?`;
  if (object === 'removed') return translate(i18n)`Delete a list?`;
  return translate(i18n)`Change workspace structure?`;
}

/** How a suggested value reads: a question in Simple, with a specific verb where the effect is known. */
function updateCopy(simple: boolean, type: string | undefined, i18n: I18n) {
  if (!simple)
    return {
      accept: translate(i18n)({ message: 'Accept', context: 'Review decision' }),
      reject: translate(i18n)`Reject`,
    };
  return type === 'phones'
    ? {
        question: translate(i18n)`Update phone number?`,
        accept: translate(i18n)`Update number`,
        reject: translate(i18n)`Keep current`,
      }
    : {
        question: translate(i18n)`Update this value?`,
        accept: translate(i18n)`Accept suggestion`,
        reject: translate(i18n)`Keep current`,
      };
}

function SchemaChangeCard({
  change,
  onDecision,
  allowed,
  busy,
}: {
  change: SchemaChange;
  onDecision: (id: string, decision: 'approve' | 'reject') => void;
  allowed: boolean;
  busy: boolean;
}) {
  const { t, i18n } = useLingui();
  const simple = useSimple();
  const groups = useSchemaChangeGroups(change.operations);
  const count = change.operations.length + (change.workspaceBindingsDiff ? 1 : 0);
  // Approval re-plans against today's schema; another change may already have done this one.
  const done = count === 0;
  return (
    <ReviewCard>
      <ReviewCardHeader
        leading={<ReviewIcon icon={Shapes} />}
        title={<SchemaChangeTitle change={change} groups={groups} done={done} simple={simple} />}
        meta={
          <>
            <ActorBadge actor={change.requestedBy} />
            <RelativeTime at={change.createdAt} />
            <MetaDot />
            <span>
              {count} {count === 1 ? t`change` : t`changes`}
            </span>
          </>
        }
        status={
          <Badge tone="pending">
            <Trans>Needs approval</Trans>
          </Badge>
        }
      />
      <ReviewCardBody>
        {change.issues?.map((issue) => (
          <Notice key={issue.path} warning>
            {issue.message}
          </Notice>
        ))}
        {change.reason ? <ReviewReason>{change.reason}</ReviewReason> : null}
        {done ? (
          <Notice>
            <Trans>This is already in place. Approving changes nothing; rejecting closes it.</Trans>
          </Notice>
        ) : change.isDestructive ? (
          <Notice warning>
            <Trans>
              This changes parts of the workspace that already hold data. Renames, deletions and new
              rules can affect existing records and the agents that use them.
            </Trans>
          </Notice>
        ) : null}
        {change.workspaceBindingsDiff && (
          <WorkspaceBindingChanges diff={change.workspaceBindingsDiff} />
        )}
        {groups.length > 0 && <SchemaChangeDetails groups={groups} />}
        {change.error ? (
          <Notice error>{t`Couldn’t apply this change. Check the records it affects.`}</Notice>
        ) : null}
      </ReviewCardBody>
      {allowed ? (
        <ReviewCardFooter>
          <Button disabled={busy} onClick={() => onDecision(change.id, 'reject')}>
            <Trans>Reject</Trans>
          </Button>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => onDecision(change.id, 'approve')}
          >
            <Trans>Approve</Trans>
          </Button>
        </ReviewCardFooter>
      ) : null}
    </ReviewCard>
  );
}
type ReviewOutcome = {
  id: string;
  item?: AssertionView;
  text: string;
  conflictId?: string;
  current?: unknown;
  showCurrent?: boolean;
  failed?: boolean;
};

function assertionCard(id: string) {
  return document.getElementById(`review-${id}`);
}

function fitsReviewViewport(section: HTMLElement) {
  const scroll = section.closest<HTMLElement>('[data-home-scroll]');
  return (
    section.offsetHeight <= Math.min(scroll?.clientHeight ?? window.innerHeight, window.innerHeight)
  );
}

function decisionButton(card: HTMLElement, key: string) {
  return card.querySelector<HTMLElement>(`[data-review-action="${key === 'x' ? 'a' : key}"]`);
}

/** Check the scroll viewport, including anything covering the decision. */
function decisionInView(card: HTMLElement, key: string) {
  const button = decisionButton(card, key);
  const section = card.querySelector<HTMLElement>('[data-review-card]');
  if (!button || !section) return false;
  // For a long card, the footer is the point at which someone can decide.
  const visible = fitsReviewViewport(section) ? section : button;
  const { left, width, top, bottom } = visible.getBoundingClientRect();
  return [top + 2, bottom - 2].every((y) =>
    visible.contains(document.elementFromPoint(left + width / 2, y)),
  );
}

function revealAssertion(id: string, key?: string) {
  const card = assertionCard(id);
  if (!card) return;
  card.focus({ preventScroll: true });
  const section = card.querySelector<HTMLElement>('[data-review-card]');
  const target = key && section && !fitsReviewViewport(section) ? decisionButton(card, key) : card;
  (target ?? card).scrollIntoView({ block: 'nearest' });
}

export function SimpleHomePage() {
  return <ReviewPage preview />;
}

/**
 * One review source in Simple Home, with its own cursor chain. The first page
 * is the read behind Home's badge; refetching an expanded source follows fresh
 * cursors from there.
 */
function usePreviewPages<Page>({
  queryKey,
  enabled,
  first,
  next,
  nextCursor,
}: {
  queryKey: readonly unknown[];
  enabled: boolean;
  first: (staleTime: number) => Promise<Page>;
  next: (cursor: string, signal: AbortSignal) => Promise<Page>;
  nextCursor: (page: Page) => string | null | undefined;
}) {
  const client = useQueryClient();
  return useInfiniteQuery({
    queryKey,
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: (context) =>
      readWithStaleData(context, () =>
        context.pageParam
          ? next(context.pageParam, context.signal)
          : // Opening Home reuses what the badge just loaded. A refetch is always fresh.
            first(client.getQueryData(queryKey) ? 0 : 10_000),
      ),
    getNextPageParam: (page) => nextCursor(page) ?? undefined,
  });
}

function useReviewPages(wid: string, category: ReviewCollection, enabled: boolean) {
  const client = useQueryClient();
  return usePreviewPages({
    queryKey: [wid, 'review', 'simple-preview', category],
    enabled,
    first: (staleTime) => client.fetchQuery({ ...reviewPreviewQuery(wid), staleTime }),
    next: (cursor, signal) =>
      api.review({ limit: PREVIEW_LIMIT, [`${category}Cursor`]: cursor, signal }),
    nextCursor: (page) => page.nextCursors[category],
  });
}

function useSchemaPages(wid: string, enabled: boolean) {
  const client = useQueryClient();
  return usePreviewPages({
    queryKey: [wid, 'schemaChanges', 'simple-preview'],
    enabled,
    first: (staleTime) =>
      client.fetchQuery({
        ...schemaChangesQuery(wid, 'proposed', undefined, PREVIEW_LIMIT),
        staleTime,
      }),
    next: (cursor, signal) =>
      api.schemaChanges({ status: 'proposed', cursor, limit: PREVIEW_LIMIT, signal }),
    nextCursor: (page) => page.nextCursor,
  });
}

/** Pages can overlap when items arrive between reads; the latest copy wins. */
const uniqueBy = <T,>(rows: T[], key: (row: T) => string) => [
  ...new Map(rows.map((row) => [key(row), row])).values(),
];

export function ReviewPage({ preview = false }: { preview?: boolean } = {}) {
  const { t, i18n } = useLingui();
  const simpleLevel = useSimple();
  const simple = preview || simpleLevel;
  const accessRequests = useAccessRequests();
  const { session, schema } = useWorkspace(),
    client = useQueryClient(),
    { search, setSearch } = useView();
  // Answered questions leave the server's list; they stay here, where each was, to be taken back.
  const [answered, setAnswered] = useState<{ item: JobQuestion; at: number }[]>([]);
  const scroll = useRef<HTMLDivElement>(null);
  const lastFocused = useRef<HTMLElement | null>(null);
  useEffect(() => {
    function track(event: FocusEvent) {
      lastFocused.current =
        event.target instanceof HTMLElement &&
        scroll.current?.contains(event.target) &&
        event.target.closest('[data-review-card]')
          ? event.target
          : null;
    }
    document.addEventListener('focusin', track);
    return () => document.removeEventListener('focusin', track);
  }, []);
  useLayoutEffect(() => {
    if (
      preview &&
      lastFocused.current &&
      !lastFocused.current.isConnected &&
      document.activeElement === document.body
    ) {
      lastFocused.current = null;
      document.getElementById('needs-you')?.focus({ preventScroll: true });
    }
  });
  const jobsAvailable = session.jobsAvailable === true;
  // Automations and agents both ask. Agents have their own read, which Home's badge shares.
  const asks = jobsAvailable || session.agentsAvailable === true;
  const agentQuestions = useAgentQuestions(session);
  const categories = reviewCategories(asks, i18n);
  const requestedTab = categories.find((item) => item.value === search.tab)?.value;
  const filter = preview
    ? 'all'
    : (requestedTab ?? (search.assertion ? 'pendingAssertions' : 'all'));
  const cursor = filter === 'all' ? undefined : search.cursor;
  const show = (category: ReviewCategory) => filter === 'all' || filter === category;
  const showAssertions = show('pendingAssertions');
  const wid = session.workspace.id;
  const review = useQuery({
    queryKey: [wid, 'review', filter, cursor],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.review({
          limit: filter === 'all' ? PREVIEW_LIMIT : 50,
          ...(cursor && filter !== 'schema' ? { [`${filter}Cursor`]: cursor } : {}),
          signal: context.signal,
        }),
      ),
  });
  const changes = useSchemaChanges(
    'proposed',
    filter === 'schema' ? cursor : undefined,
    preview ? PREVIEW_LIMIT : 50,
  );
  const sources = {
    pendingAssertions: useReviewPages(wid, 'pendingAssertions', preview),
    schema: useSchemaPages(wid, preview),
    mergeSuggestions: useReviewPages(wid, 'mergeSuggestions', preview),
    deletionRequests: useReviewPages(wid, 'deletionRequests', preview),
    unresolvedParticipants: useReviewPages(wid, 'unresolvedParticipants', preview),
    jobQuestions: useReviewPages(wid, 'jobQuestions', preview && jobsAvailable),
  };
  function collection<K extends ReviewCollection>(category: K): NonNullable<ReviewQueue[K]> {
    type Row = NonNullable<ReviewQueue[K]>[number];
    // Disabled sources can still hold pages cached by an earlier visit to Simple Home.
    const pages = (preview && sources[category].data?.pages) || (review.data ? [review.data] : []);
    const rows = pages.flatMap((page) => (page[category] ?? []) as Row[]);
    return uniqueBy(rows, (row) =>
      'id' in row ? row.id : `${row.eventId}:${row.position}`,
    ) as NonNullable<ReviewQueue[K]>;
  }
  const schemaRows = uniqueBy(
    ((preview && sources.schema.data?.pages) || (changes.data ? [changes.data] : [])).flatMap(
      (page) => page.changes,
    ),
    (change) => change.id,
  );
  const groupCards = (category: ReviewCategory) => [
    ...(scroll.current?.querySelectorAll<HTMLElement>(
      `[data-review-group="${category}"] [data-review-card]`,
    ) ?? []),
  ];
  const pagingFocus = useRef<{
    category: ReviewCategory;
    previous: number;
    opener: HTMLElement;
  } | null>(null);
  useLayoutEffect(() => {
    const target = pagingFocus.current;
    if (!target) return;
    if (sources[target.category].isFetchingNextPage) return;
    pagingFocus.current = null;
    if (document.activeElement !== target.opener && document.activeElement !== document.body)
      return;
    const card = groupCards(target.category)[target.previous];
    if (card) {
      card.tabIndex = -1;
      card.focus({ preventScroll: true });
      card.scrollIntoView({ block: 'nearest' });
    } else if (target.opener.isConnected) target.opener.focus({ preventScroll: true });
  });

  const counts = {
    ...review.data?.totals,
    schema: changes.data?.total,
    jobQuestions: (review.data?.totals.jobQuestions ?? 0) + agentQuestions.questions.length,
  };
  const total = categories.reduce((sum, item) => sum + (counts[item.value] ?? 0), 0);
  const deep = useQuery({
    queryKey: [wid, 'assertion', search.assertion],
    queryFn: ({ signal }) => api.assertion(search.assertion ?? '', signal),
    enabled: !!search.assertion,
  });
  const [selected, setSelected] = useState<string[]>([]),
    [busy, setBusy] = useState(false),
    [messages, setMessages] = useState<string[]>([]),
    [blockingRecords, setBlockingRecords] = useState<string[]>([]),
    [outcomes, setOutcomes] = useState<ReviewOutcome[]>([]),
    [activeId, setActiveId] = useState<string | null>();
  const lastActive = useRef<{ id: string; index: number } | null>(null);
  const revealedDeep = useRef<string | undefined>(undefined);
  const canWrite = canMutate(session),
    canAdmin = canMutate(session, 'admin');
  const rows = collection('pendingAssertions');
  const pending =
    deep.data?.status === 'pending_review' && !rows.some((r) => r.id === deep.data?.id)
      ? [deep.data, ...rows]
      : rows;
  useLayoutEffect(() => {
    if (!search.assertion) {
      revealedDeep.current = undefined;
      return;
    }
    if (
      revealedDeep.current === search.assertion ||
      review.isPending ||
      deep.isPending ||
      !pending.some((row) => row.id === search.assertion)
    )
      return;
    revealedDeep.current = search.assertion;
    if (simple) revealAssertion(search.assertion);
  });
  const selectedOnPage = selected.filter((id) => pending.some((item) => item.id === id));
  const assertionShortcuts = !simple && showAssertions && canWrite && pending.length > 0;
  usePageShortcuts(
    assertionShortcuts
      ? {
          label: t`Suggestions`,
          entries: [
            [t`Next or previous suggestion`, 'J / K'],
            [t`Select suggestion`, 'X'],
            ...(busy
              ? []
              : ([
                  [t`Accept suggestion`, 'A'],
                  [t`Reject suggestion`, 'R'],
                ] as const)),
          ],
        }
      : undefined,
  );
  const focused = pending.findIndex((row) => row.id === activeId);
  const candidate =
    focused >= 0 ? focused : Math.min(lastActive.current?.index ?? 0, pending.length - 1);
  useLayoutEffect(() => {
    if (!showAssertions || !review.data || activeId === null || (simple && !search.assertion))
      return;
    if (activeId === undefined) {
      if (search.assertion && deep.isPending) return;
      const target = pending.find((row) => row.id === search.assertion) ?? pending[0];
      if (target) setActiveId(target.id);
      return;
    }
    const previous = lastActive.current;
    const focusedElement = document.activeElement;
    if (focused < 0) {
      // A removed target needs a new selection, even if a later page shows it again.
      if (previous?.id === activeId && pending[candidate] && focusedElement === document.body)
        revealAssertion(pending[candidate].id);
      setActiveId(null);
    } else {
      const card = assertionCard(activeId);
      if (
        previous?.id === activeId &&
        previous.index !== focused &&
        (focusedElement === document.body || card?.contains(focusedElement))
      )
        card?.scrollIntoView({ block: 'nearest' });
      lastActive.current = { id: activeId, index: focused };
    }
  });
  const refresh = () => client.invalidateQueries({ queryKey: [wid] });
  async function decide(ids: string[], decision: 'accept' | 'reject') {
    if (!canWrite || busy) return;
    setBusy(true);
    const results: ReviewOutcome[] = [];
    const failures: string[] = [];
    // Sequential calls are deliberately bounded to one in flight; each result is independent.
    for (const id of ids) {
      try {
        const result = await api.decideAssertion(id, decision);
        const item = pending.find((a) => a.id === id);
        const unchanged =
          result.status === 'accepted' &&
          Object.values(result.fields ?? {}).some((v) => v !== 'applied');
        results.push({
          id,
          item,
          text: unchanged
            ? t`Accepted; a newer value remains current`
            : decision === 'accept'
              ? t`Value accepted`
              : t`Value rejected`,
          current: item ? result.record.fields[item.field] : undefined,
          showCurrent: unchanged,
        });
      } catch (error) {
        const e = error as RetainerApiError;
        results.push({
          id,
          item: pending.find((a) => a.id === id),
          text:
            e.code === 'not_pending'
              ? t`This item is no longer pending`
              : i18n._(recordWriteFailure(e)),
          failed: e.code !== 'not_pending',
          conflictId:
            e.code === 'unique_conflict' && typeof e.details?.recordId === 'string'
              ? e.details.recordId
              : undefined,
        });
        if (e.code !== 'not_pending') failures.push(id);
      }
    }
    setSelected(failures);
    setOutcomes(results);
    setMessages([]);
    await refresh();
    setBusy(false);
  }
  async function decideSchema(id: string, decision: 'approve' | 'reject') {
    if (!canAdmin || busy) return;
    setBusy(true);
    try {
      const result = await api.decideSchemaChange(id, decision);
      // A failed approval keeps the engine's reason and, when it has them, the
      // records that stand in the way, such as those still holding a removed option.
      setMessages([
        result.status === 'failed'
          ? t`Couldn’t apply this change. Check the records it affects.`
          : decision === 'approve'
            ? t`Structure change approved`
            : t`Structure change rejected`,
      ]);
      setBlockingRecords(result.status === 'failed' ? (result.recordIds ?? []) : []);
    } catch (e) {
      setMessages([
        i18n._(recordWriteFailure(e, msg`Couldn’t confirm that worked. Reload to check.`)),
      ]);
      setBlockingRecords([]);
    }
    await refresh();
    setBusy(false);
  }
  usePageKeys((e) => {
    if (!assertionShortcuts) return;
    const control = e.target instanceof Element ? e.target.closest('button, a') : null;
    if (control && control.getAttribute('data-review-key') !== e.key) return;
    if (e.key === 'j' || e.key === 'k') {
      e.preventDefault();
      const next = pending[nextIndex(e.key, focused, pending.length)];
      if (next) {
        setActiveId(next.id);
        revealAssertion(next.id);
      }
      return;
    }
    if (busy || e.repeat || !['a', 'r', 'x'].includes(e.key)) return;
    const row = pending[candidate];
    if (!row) return;
    e.preventDefault();
    const card = assertionCard(row.id);
    if (focused < 0 || !card || !decisionInView(card, e.key)) {
      setActiveId(row.id);
      revealAssertion(row.id, e.key);
      return;
    }
    if (e.key === 'x') {
      setSelected((ids) =>
        ids.includes(row.id) ? ids.filter((id) => id !== row.id) : [...ids, row.id],
      );
    } else {
      void decide([row.id], e.key === 'a' ? 'accept' : 'reject');
    }
  });
  function changeFilter(next: ReviewFilter) {
    scroll.current?.scrollTo({ top: 0 });
    setSelected([]);
    setAnswered([]);
    setActiveId(undefined);
    lastActive.current = null;
    setOutcomes([]);
    setMessages([]);
    setBlockingRecords([]);
    void setSearch({
      tab: next === 'all' ? undefined : next,
      cursor: undefined,
      assertion: undefined,
    });
  }

  function nextCursor(category: ReviewCategory) {
    return category === 'schema' ? changes.data?.nextCursor : review.data?.nextCursors[category];
  }

  function more(category: ReviewCategory) {
    if (preview) {
      const source = sources[category];
      const base = category === 'schema' ? changes : review;
      return (
        <>
          {source.error && !source.isFetchNextPageError && !base.error && (
            <QueryError
              error={source.error}
              title={t`Couldn't refresh these items`}
              stale={source.data ? t`Showing the last loaded items.` : undefined}
              retry={() => void source.refetch()}
              retrying={source.isFetching}
            />
          )}
          <ReadMore
            label={t`Show more`}
            failure={t`Couldn't load more items`}
            query={{
              ...source,
              fetchNextPage: () => {
                const opener = document.activeElement;
                if (opener instanceof HTMLElement)
                  pagingFocus.current = {
                    category,
                    previous: groupCards(category).length,
                    opener,
                  };
                return source.fetchNextPage();
              },
            }}
          />
        </>
      );
    }
    const label = categories.find((item) => item.value === category)?.label;
    const next = nextCursor(category);
    return filter === 'all' && (next || (counts[category] ?? 0) > PREVIEW_LIMIT) ? (
      <div>
        <Button onClick={() => changeFilter(category)}>
          {simple ? t`Show more` : t`View all ${label?.toLowerCase()}`}
        </Button>
      </div>
    ) : null;
  }

  const loading = filter === 'schema' ? changes.isPending : review.isPending;
  const empty =
    filter === 'all'
      ? review.isSuccess &&
        changes.isSuccess &&
        total === 0 &&
        (!accessRequests.isEnabled || accessRequests.isSuccess) &&
        agentQuestions.settled &&
        (!preview ||
          Object.values(sources).every((source) => source.isSuccess || !source.isEnabled))
      : !cursor &&
        !pending.some((item) => item.id === search.assertion) &&
        (filter === 'schema' ? changes.isSuccess : review.isSuccess) &&
        (filter !== 'jobQuestions' || agentQuestions.settled) &&
        counts[filter] === 0;
  const emptyPage =
    !!cursor &&
    (filter === 'schema'
      ? changes.isSuccess && changes.data.changes.length === 0
      : filter !== 'all' && review.isSuccess && (review.data[filter]?.length ?? 0) === 0);
  const questions = [...collection('jobQuestions')];
  for (const { item, at } of answered)
    if (!questions.some(({ id }) => id === item.id)) questions.splice(at, 0, item);
  // An answered one stays to say what was answered, as those of automations do.
  const [answeredAgents, setAnsweredAgents] = useState<AskedByAgent[]>([]);
  const agentsAsk = [
    ...answeredAgents.filter(
      ({ question }) => !agentQuestions.questions.some((open) => open.question.id === question.id),
    ),
    ...agentQuestions.questions,
  ];
  const question = (item: JobQuestion, at: number) => (
    <AgentQuestionCard
      key={item.id}
      item={item}
      writable={canWrite}
      onAnswered={() => {
        setAnswered((current) => [...current, { item, at }].sort((a, b) => a.at - b.at));
        void refresh();
      }}
      onWithdrawn={() => {
        setAnswered((current) => current.filter((entry) => entry.item.id !== item.id));
        void refresh();
      }}
    />
  );

  return (
    <Page layout="fill" title={t`Home`}>
      {!preview && <HomeNavigation current="review" />}
      <HomeScroll scrollRef={scroll}>
        {preview && (
          <h2 id="needs-you" tabIndex={-1} className="text-lg font-semibold">
            <Trans>Needs you</Trans>
            {total + (accessRequests.data?.items.length ?? 0) > 0
              ? ` · ${total + (accessRequests.data?.items.length ?? 0)}`
              : ''}
          </h2>
        )}
        {!preview && filter === 'all' && <AgentUpdates />}
        {!simple && filter === 'all' && (
          <AccountAccessRequests items={accessRequests.data?.items} />
        )}
        {!simple && filter === 'all' && <AgentChangesSection />}
        {review.error ? (
          <QueryError
            error={review.error}
            title={t`Couldn’t load review items`}
            stale={review.data ? t`Showing the last loaded review items.` : undefined}
            retry={() =>
              void (preview
                ? client.invalidateQueries({ queryKey: [wid, 'review'] })
                : review.refetch())
            }
            retrying={review.isFetching}
          />
        ) : null}
        {changes.error ? (
          <QueryError
            error={changes.error}
            title={t`Couldn’t load structure changes`}
            stale={changes.data ? t`Showing the last loaded structure changes.` : undefined}
            retry={() =>
              void (preview
                ? client.invalidateQueries({ queryKey: [wid, 'schemaChanges'] })
                : changes.refetch())
            }
            retrying={changes.isFetching}
          />
        ) : null}
        {deep.error ? (
          <QueryError
            error={deep.error}
            title={t`Couldn’t load this suggestion`}
            retry={() => void deep.refetch()}
            retrying={deep.isFetching}
          />
        ) : null}
        {!simple && (
          <ReviewQueueFilter
            jobsAvailable={asks}
            value={filter}
            counts={counts}
            onChange={changeFilter}
          />
        )}
        {filter !== 'all' && !empty ? (
          <ReviewIntroduction
            category={filter}
            readOnly={filter === 'schema' ? !canAdmin : !canWrite}
          />
        ) : null}
        {filter === 'all' &&
        !canWrite &&
        (simple ? total - (counts.schema ?? 0) > 0 : pending.length > 0) ? (
          <Muted>
            {simple
              ? t`Only someone with write access can act on record decisions.`
              : t`Only someone with write access can act on proposed updates.`}
          </Muted>
        ) : null}
        {filter === 'all' && !canAdmin && (counts.schema ?? 0) > 0 ? (
          <Muted>
            <Trans>Only a workspace admin can act on structure changes.</Trans>
          </Muted>
        ) : null}
        {outcomes.map((outcome) => {
          const item = outcome.item;
          const field = item
            ? objectByName(schema, item.object)?.fields.find((f) => f.name === item.field)
            : undefined;
          const Display = field ? fields[field.type].Display : null;
          return (
            <Notice key={outcome.id} error={outcome.failed}>
              <Stack>
                <Row>
                  {outcome.item ? (
                    <RecordLink id={outcome.item.recordId}>
                      {recordTitle({ label: outcome.item.recordLabel })} ·{' '}
                      {field?.label ?? outcome.item.field}
                    </RecordLink>
                  ) : null}
                  <span>{outcome.text}</span>
                </Row>
                {outcome.showCurrent && Display && field ? (
                  <Row>
                    <Muted>
                      <Trans>Current value</Trans>
                    </Muted>
                    <Display field={field} value={outcome.current} />
                  </Row>
                ) : null}
                {outcome.conflictId ? (
                  <RecordLink id={outcome.conflictId}>
                    <Trans>View conflicting record</Trans>
                  </RecordLink>
                ) : null}
              </Stack>
            </Notice>
          );
        })}
        {messages.length ? (
          <Notice>
            {[...new Set(messages)].map((m) => (
              <div key={m}>{m}</div>
            ))}
            {blockingRecords.length ? (
              <Row>
                <span>
                  <Trans>Records in the way:</Trans>
                </span>
                {blockingRecords.slice(0, 20).map((id) => (
                  <CandidateRecord key={id} id={id} />
                ))}
                {blockingRecords.length > 20 ? (
                  <Muted>
                    <Trans>and {blockingRecords.length - 20} more</Trans>
                  </Muted>
                ) : null}
              </Row>
            ) : null}
          </Notice>
        ) : null}
        {deep.data && deep.data.status !== 'pending_review' ? (
          <Notice>
            <Trans>This suggestion is no longer waiting for review.</Trans>
          </Notice>
        ) : null}
        {loading || (filter === 'all' && (changes.isPending || accessRequests.isLoading)) ? (
          <Loading>
            <Trans>Loading review items…</Trans>
          </Loading>
        ) : null}
        {emptyPage ? (
          <Empty
            title={t`Nothing on this page. Go to the first page to see what still needs review.`}
          />
        ) : null}
        {empty && !questions.length && !(filter === 'all' && accessRequests.data?.items.length) ? (
          <Empty
            title={
              filter === 'all' || total === 0 ? t`You're all caught up` : t`Nothing to review here`
            }
          />
        ) : null}
        {showAssertions && pending.length > 0 ? (
          <ReviewGroup category="pendingAssertions">
            <Stack>
              {!simple && selectedOnPage.length && canWrite ? (
                <Stack gap="small">
                  <Row>
                    <Badge>
                      <Trans>{selectedOnPage.length} selected</Trans>
                    </Badge>
                  </Row>
                  <ReviewActions>
                    <Button
                      variant="primary"
                      disabled={busy}
                      onClick={() => void decide(selectedOnPage, 'accept')}
                    >
                      <Trans>Accept selected</Trans>
                    </Button>
                    <Button disabled={busy} onClick={() => void decide(selectedOnPage, 'reject')}>
                      <Trans>Reject selected</Trans>
                    </Button>
                  </ReviewActions>
                </Stack>
              ) : null}
              {pending.map((a, index) => {
                const keysActive = assertionShortcuts && !busy && index === focused;
                const object = objectByName(schema, a.object);
                const field = object?.fields.find((f) => f.name === a.field);
                const Display = field ? fields[field.type].Display : null;
                const conflict = a.conflictingRecord;
                const copy = updateCopy(simple, field?.type, i18n);
                return (
                  <div key={a.id} id={`review-${a.id}`} tabIndex={-1}>
                    <ReviewCard active={simple ? a.id === search.assertion : index === focused}>
                      <ReviewCardHeader
                        leading={
                          canWrite && !simple ? (
                            <ReviewSelect>
                              <Checkbox
                                aria-label={t`Select ${a.recordLabel ?? a.recordId} ${a.field}`}
                                checked={selected.includes(a.id)}
                                onChange={(e) =>
                                  setSelected((ids) =>
                                    e.target.checked
                                      ? [...ids, a.id]
                                      : ids.filter((id) => id !== a.id),
                                  )
                                }
                              />
                            </ReviewSelect>
                          ) : null
                        }
                        title={
                          <>
                            {simple && <span>{copy.question} · </span>}
                            <RecordLink
                              id={a.recordId}
                              wrap
                              avatar={
                                <RecordAvatar
                                  id={a.recordId}
                                  name={recordTitle({ label: a.recordLabel })}
                                  object={a.object}
                                />
                              }
                            >
                              {simple ? (
                                <span dir="auto">{recordTitle({ label: a.recordLabel })}</span>
                              ) : (
                                recordTitle({ label: a.recordLabel })
                              )}
                            </RecordLink>
                          </>
                        }
                        meta={
                          <>
                            <IdentityTag identity={a.object} color={objectColor(a.object)}>
                              <ObjectIcon name={a.object} size={12} />
                              {object?.labelSingular ?? a.object}
                            </IdentityTag>
                            <MetaStrong>
                              <bdi>{field?.label ?? a.field}</bdi>
                            </MetaStrong>
                            <MetaDot />
                            <ActorBadge actor={a.actor} />
                            {!simple && (
                              <span>
                                <Trans>{Math.round(a.confidence * 100)}% confident</Trans>
                              </span>
                            )}
                            <MetaDot />
                            <RelativeTime at={a.observedAt} />
                          </>
                        }
                      />
                      <ReviewCardBody>
                        {Display && field ? (
                          <ReviewComparison
                            current={
                              <Display
                                field={field}
                                value={a.currentValue}
                                references={a.relationReferences}
                                members={a.members}
                              />
                            }
                            proposed={
                              <Display
                                field={field}
                                value={a.value}
                                references={a.relationReferences}
                                members={a.members}
                              />
                            }
                          />
                        ) : (
                          <Muted>
                            <Trans>Field is no longer available</Trans>
                          </Muted>
                        )}
                        {a.reason || conflict ? (
                          <ReviewNote icon={Info}>
                            {a.reason
                              ? i18n._(reasonText[a.reason])
                              : t`Conflicts with another record`}
                            {conflict ? (
                              <>
                                {': '}
                                <RecordLink id={conflict.id} wrap>
                                  {conflict.label || conflict.id}
                                </RecordLink>
                              </>
                            ) : null}
                          </ReviewNote>
                        ) : null}
                        {a.source ? (
                          <ReviewNote icon={MessageSquareText}>
                            <Trans>From </Trans>
                            <EventLink id={a.source.id}>
                              {eventTitle(a.source)} ·{' '}
                              {new Date(a.source.occurredAt).toLocaleDateString()}
                            </EventLink>
                          </ReviewNote>
                        ) : null}
                      </ReviewCardBody>
                      {canWrite ? (
                        <ReviewCardFooter>
                          <Button
                            disabled={busy}
                            data-review-action="r"
                            data-review-key={keysActive ? 'r' : undefined}
                            shortcut={keysActive ? 'R' : null}
                            onClick={() => void decide([a.id], 'reject')}
                          >
                            {copy.reject}
                          </Button>
                          <Button
                            variant="primary"
                            disabled={busy}
                            data-review-action="a"
                            data-review-key={keysActive ? 'a' : undefined}
                            shortcut={keysActive ? 'A' : null}
                            onClick={() => void decide([a.id], 'accept')}
                          >
                            {copy.accept}
                          </Button>
                        </ReviewCardFooter>
                      ) : null}
                    </ReviewCard>
                  </div>
                );
              })}
              {more('pendingAssertions')}
            </Stack>
          </ReviewGroup>
        ) : null}
        {show('schema') && schemaRows.length ? (
          <ReviewGroup category="schema">
            <Stack>
              {schemaRows
                .slice(0, filter === 'all' && !preview ? PREVIEW_LIMIT : undefined)
                .map((change) => (
                  <SchemaChangeCard
                    key={change.id}
                    change={change}
                    allowed={canAdmin}
                    busy={busy}
                    onDecision={(id, d) => void decideSchema(id, d)}
                  />
                ))}
              {more('schema')}
            </Stack>
          </ReviewGroup>
        ) : null}
        {show('mergeSuggestions') && collection('mergeSuggestions').length ? (
          <ReviewGroup category="mergeSuggestions">
            <Stack>
              {collection('mergeSuggestions').map((suggestion) => (
                <MergeSuggestionCard key={suggestion.id} suggestion={suggestion} />
              ))}
              {more('mergeSuggestions')}
            </Stack>
          </ReviewGroup>
        ) : null}
        {show('deletionRequests') && collection('deletionRequests').length ? (
          <ReviewGroup category="deletionRequests">
            <Stack>
              {collection('deletionRequests').map(({ id }) => (
                <DeletionRequestCard
                  key={id}
                  id={id}
                  onDecided={(text) => setMessages([text])}
                  preview={preview}
                />
              ))}
              {more('deletionRequests')}
            </Stack>
          </ReviewGroup>
        ) : null}
        {show('unresolvedParticipants') && collection('unresolvedParticipants').length ? (
          <ReviewGroup category="unresolvedParticipants">
            <Stack>
              {collection('unresolvedParticipants').map((p) => (
                <ReviewCard key={`${p.eventId}:${p.position}`}>
                  <ReviewCardHeader
                    leading={<ReviewIcon icon={UserRoundX} />}
                    title={
                      simple
                        ? t`Who joined this activity?`
                        : p.handle || t`Participant without a saved name`
                    }
                    meta={
                      <>
                        {simple && p.handle && <bdi>{p.handle}</bdi>}
                        {p.role ? (
                          <>
                            <span>{p.role}</span>
                            <MetaDot />
                          </>
                        ) : null}
                        <span>
                          <Trans>In an activity </Trans>
                          <RelativeTime at={p.occurredAt} />
                        </span>
                      </>
                    }
                    status={
                      <Badge tone="pending">
                        <Trans>Deleted record</Trans>
                      </Badge>
                    }
                  />
                  <ReviewCardBody>
                    <ReviewText>
                      <Trans>We couldn’t link this participant to an active record.</Trans>
                    </ReviewText>
                    <ReviewNote icon={MessageSquareText}>
                      <EventLink id={p.eventId}>
                        {simple ? t`Open activity · ` : t`Open activity: `}
                        <bdi>{eventTitle(p)}</bdi> · {new Date(p.occurredAt).toLocaleDateString()}
                      </EventLink>
                    </ReviewNote>
                  </ReviewCardBody>
                </ReviewCard>
              ))}
              {more('unresolvedParticipants')}
            </Stack>
          </ReviewGroup>
        ) : null}
        {asks && show('jobQuestions') && agentQuestions.query.error ? (
          <QueryError
            error={agentQuestions.query.error}
            title={t`Couldn’t load agents’ questions`}
            retry={() => void agentQuestions.query.refetch()}
            retrying={agentQuestions.query.isFetching}
          />
        ) : null}
        {asks && show('jobQuestions') && questions.length + agentsAsk.length ? (
          <ReviewGroup category="jobQuestions">
            <Stack>
              {/* On a later page of the automations' questions, agents' were on the first. */}
              {cursor
                ? null
                : agentsAsk.map((asked) => (
                    <AssignmentQuestionCard
                      key={asked.question.id}
                      {...asked}
                      onAnswered={() => {
                        setAnsweredAgents((current) => [...current, asked]);
                        void refresh();
                      }}
                    />
                  ))}
              {questions.map(question)}
              {jobsAvailable ? more('jobQuestions') : null}
            </Stack>
          </ReviewGroup>
        ) : null}
        {simple && filter === 'all' && <AccountAccessRequests items={accessRequests.data?.items} />}
        {filter === 'all' && accessRequests.error && (
          <QueryError
            error={accessRequests.error}
            title={t`Couldn't load access requests`}
            stale={accessRequests.data ? t`Showing the last loaded access requests.` : undefined}
            retry={() => void accessRequests.refetch()}
            retrying={accessRequests.isFetching}
          />
        )}
        {filter === 'all' && <AssignedToYou />}
        {preview && (
          <>
            <TodayPreview />
            <section aria-labelledby="recent-activity" className="space-y-2">
              <h2 id="recent-activity" className="text-lg font-semibold">
                <Trans>Recent activity</Trans>
              </h2>
              <Button asChild touch>
                <Link to="/" search={{ home: 'activity' }}>
                  <Trans>Open activity</Trans>
                </Link>
              </Button>
            </section>
          </>
        )}
        {filter !== 'all' ? (
          <ReviewPagination
            label={filter === 'jobQuestions' ? t`Questions from automations` : undefined}
            cursor={cursor}
            next={nextCursor(filter)}
            onPage={(page) => {
              scroll.current?.scrollTo({ top: 0 });
              setActiveId(undefined);
              lastActive.current = null;
              setSelected([]);
              setAnswered([]);
              void setSearch({ tab: filter, cursor: page, assertion: undefined });
            }}
          />
        ) : null}
        {preview && <AgentUpdates />}
        {preview && <AgentChangesSection />}
      </HomeScroll>
    </Page>
  );
}

function ReviewPagination({
  label,
  cursor,
  next,
  onPage,
}: {
  label?: string | undefined;
  cursor: string | undefined;
  next: string | null | undefined;
  onPage: (cursor: string | undefined) => void;
}) {
  const { t, i18n } = useLingui();
  if (!cursor && !next) return null;
  return (
    <nav
      aria-label={label ? t`${label} pagination` : t`Review pagination`}
      className="flex flex-wrap items-center gap-2"
    >
      {label ? <span className="me-auto text-sm text-muted-foreground">{label}</span> : null}
      {cursor ? (
        <Button
          variant="ghost"
          aria-label={t`First page`}
          size="icon"
          onClick={() => onPage(undefined)}
          touch
        >
          <ChevronFirst size={16} aria-hidden className="rtl:rotate-180" />
        </Button>
      ) : null}
      {next ? (
        <Button size="small" touch onClick={() => onPage(next)}>
          <Trans>Next </Trans>
          <ChevronRight size={15} aria-hidden className="rtl:rotate-180" />
        </Button>
      ) : null}
    </nav>
  );
}
