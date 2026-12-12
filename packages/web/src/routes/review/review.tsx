import type { RetainerApiError } from '@retainer/sdk';
import type { AssertionView, ReviewCollection, SchemaChange } from '@retainer/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronFirst,
  ChevronRight,
  Info,
  MessageSquareText,
  Shapes,
  UserRoundX,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { readWithStaleData } from '../../api/read-errors.js';
import { fields } from '../../fields/index.js';
import { ActorBadge } from '../../provenance/index.js';
import { objectColor } from '../../ui/colors.js';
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
  ReviewCategories,
  ReviewComparison,
  ReviewIcon,
  ReviewIntroduction,
  ReviewKeyboard,
  ReviewNote,
  ReviewReason,
  ReviewScroll,
  ReviewSelect,
  ReviewText,
  ReviewWelcome,
  reviewCategories,
} from '../../ui/review.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';
import { MergeSuggestionCard } from '../records/merge.js';
import { CandidateRecord } from '../records/record-actions.js';
import {
  isInitialWorkspaceSetup,
  SchemaChangeDetails,
  useSchemaChangeGroups,
  WorkspaceBindingChanges,
} from '../schema/change-details.js';
import { summarizeSchemaChange, useSchemaChanges } from '../schema/schema-model.js';
import { eventTitle, objectByName, QueryError, recordTitle, useView } from '../state.js';
import { AgentQuestionCard } from './agent-question.js';
import { DeletionRequestCard } from './deletion-request.js';

const reasonText = {
  outranked: 'A person or integration already set this field',
  low_confidence: 'The agent is not sure enough to apply this automatically',
  unique_conflict: 'Another record already has this value',
};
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
  const groups = useSchemaChangeGroups(change.operations);
  const count = change.operations.length + (change.workspaceBindingsDiff ? 1 : 0);
  // Approval re-plans against today's schema; another change may already have done this one.
  const done = count === 0;
  return (
    <ReviewCard>
      <ReviewCardHeader
        leading={<ReviewIcon icon={Shapes} />}
        title={
          done
            ? 'Already in place'
            : isInitialWorkspaceSetup(change)
              ? 'Initial workspace setup'
              : groups.length
                ? summarizeSchemaChange(groups)
                : 'Change workspace destinations'
        }
        meta={
          <>
            <ActorBadge actor={change.requestedBy} />
            <RelativeTime at={change.createdAt} />
            <MetaDot />
            <span>
              {count} {count === 1 ? 'change' : 'changes'}
            </span>
          </>
        }
        status={<Badge tone="pending">Needs approval</Badge>}
      />
      <ReviewCardBody>
        {change.reason ? <ReviewReason>{change.reason}</ReviewReason> : null}
        {done ? (
          <Notice>
            The schema already matches this proposal. Approving it changes nothing; rejecting it
            closes it.
          </Notice>
        ) : change.isDestructive ? (
          <Notice warning>
            This changes parts of the workspace that already hold data. Renames, deletions and new
            rules can affect existing records and the agents that use them.
          </Notice>
        ) : null}
        {change.workspaceBindingsDiff && (
          <WorkspaceBindingChanges diff={change.workspaceBindingsDiff} />
        )}
        {groups.length > 0 && <SchemaChangeDetails groups={groups} />}
        {change.error ? <Notice error>{change.error}</Notice> : null}
      </ReviewCardBody>
      {allowed ? (
        <ReviewCardFooter>
          <Button disabled={busy} onClick={() => onDecision(change.id, 'reject')}>
            Reject
          </Button>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => onDecision(change.id, 'approve')}
          >
            Approve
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
/** The Questions category holds both job and legacy routine questions. */
const questionCount = (totals: { jobQuestions?: number; agentQuestions: number }) =>
  (totals.jobQuestions ?? 0) + totals.agentQuestions;

function assertionCard(id: string) {
  return document.getElementById(`review-${id}`);
}

function fitsReviewViewport(section: HTMLElement) {
  const scroll = section.closest<HTMLElement>('[data-review-scroll]');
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

export function ReviewPage() {
  const { session, schema } = useWorkspace(),
    client = useQueryClient(),
    { search, setSearch } = useView();
  const [answerStatus, setAnswerStatus] = useState('');
  const jobsAvailable = session.jobsAvailable === true;
  const categories = reviewCategories(jobsAvailable);
  const legacyLink = jobsAvailable && search.tab === 'agentQuestions';
  const requestedTab = legacyLink
    ? 'jobQuestions'
    : categories.find((item) => item.value === search.tab)?.value;
  const tab = requestedTab ?? 'pendingAssertions';
  const cursor = legacyLink ? undefined : search.cursor;
  const agentQuestionsCursor =
    tab === 'jobQuestions' ? (legacyLink ? search.cursor : search.agentQuestionsCursor) : undefined;
  const wid = session.workspace.id;
  const review = useQuery({
    queryKey: [wid, 'review', tab, cursor, agentQuestionsCursor],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.review({
          limit: 50,
          ...(tab !== 'schema' ? { [`${tab}Cursor`]: cursor } : {}),
          ...(agentQuestionsCursor ? { agentQuestionsCursor } : {}),
          signal: context.signal,
        }),
      ),
  });
  const changes = useSchemaChanges('proposed', tab === 'schema' ? cursor : undefined);
  // Pick a starting category only after both fresh counts are ready, then pin it
  // in the URL so handling the last item never switches the person's context.
  useEffect(() => {
    if (
      requestedTab ||
      search.assertion ||
      !review.data ||
      !changes.data ||
      review.isFetching ||
      changes.isFetching
    )
      return;
    const counts = {
      ...review.data.totals,
      jobQuestions: questionCount(review.data.totals),
      schema: changes.data.total,
    };
    const first =
      categories.find((item) => (counts[item.value] ?? 0) > 0)?.value ?? 'pendingAssertions';
    void setSearch({ tab: first, cursor: undefined }, { replace: true });
  }, [
    categories,
    requestedTab,
    search.assertion,
    review.data,
    changes.data,
    review.isFetching,
    changes.isFetching,
    setSearch,
  ]);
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
  const canWrite = canMutate(session),
    canAdmin = canMutate(session, 'admin');
  const rows = review.data?.pendingAssertions ?? [];
  const pending =
    deep.data?.status === 'pending_review' && !rows.some((r) => r.id === deep.data?.id)
      ? [deep.data, ...rows]
      : rows;
  const assertionShortcuts = tab === 'pendingAssertions' && canWrite && pending.length > 0;
  usePageShortcuts(
    assertionShortcuts
      ? {
          label: 'Pending assertions',
          entries: [
            ['Next / previous assertion', 'J / K'],
            ['Select assertion', 'X'],
            ...(busy
              ? []
              : ([
                  ['Accept assertion', 'A'],
                  ['Reject assertion', 'R'],
                ] as const)),
          ],
        }
      : undefined,
  );
  const focused = pending.findIndex((row) => row.id === activeId);
  const candidate =
    focused >= 0 ? focused : Math.min(lastActive.current?.index ?? 0, pending.length - 1);
  useLayoutEffect(() => {
    if (tab !== 'pendingAssertions' || !review.data || activeId === null) return;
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
            ? 'Accepted; a newer value remains current'
            : decision === 'accept'
              ? 'Value accepted'
              : 'Value rejected',
          current: item ? result.record.fields[item.field] : undefined,
          showCurrent: unchanged,
        });
      } catch (error) {
        const e = error as RetainerApiError;
        results.push({
          id,
          item: pending.find((a) => a.id === id),
          text: e.code === 'not_pending' ? 'This item is no longer pending' : e.message,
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
      const reason = result.change?.error;
      setMessages([
        result.status === 'failed'
          ? `The structure change could not be applied${reason ? `: ${reason}` : ''}`
          : `Structure change ${decision === 'approve' ? 'approved' : 'rejected'}`,
      ]);
      setBlockingRecords(result.status === 'failed' ? (result.recordIds ?? []) : []);
    } catch (e) {
      setMessages([(e as Error).message]);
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
  const next =
    tab === 'schema' ? changes.data?.nextCursor : review.data?.nextCursors[tab as ReviewCollection];
  const pagination = (
    <ReviewPagination
      label={tab === 'jobQuestions' ? 'Job questions' : undefined}
      cursor={cursor}
      next={next}
      onPage={(page) => {
        setActiveId(undefined);
        lastActive.current = null;
        void setSearch({ tab, cursor: page, agentQuestionsCursor });
      }}
    />
  );
  const question = (item: Parameters<typeof AgentQuestionCard>[0]['item']) => (
    <AgentQuestionCard
      key={item.id}
      item={item}
      writable={canWrite}
      onAnswered={() => {
        const name = 'job' in item ? item.job.name : (item.record.label ?? item.routine.name);
        setAnswerStatus(`Answered the question for ${name}.`);
        void refresh();
      }}
    />
  );

  return (
    <Page layout="fill" title="Review inbox">
      <ReviewScroll>
        <ReviewWelcome />
        {review.error ? (
          <QueryError
            error={review.error}
            title="Couldn’t load review items"
            stale={review.data ? 'Showing the last loaded review items.' : undefined}
            retry={() => void review.refetch()}
            retrying={review.isFetching}
          />
        ) : null}
        {changes.error ? (
          <QueryError
            error={changes.error}
            title="Couldn’t load structure changes"
            stale={changes.data ? 'Showing the last loaded structure changes.' : undefined}
            retry={() => void changes.refetch()}
            retrying={changes.isFetching}
          />
        ) : null}
        {deep.error ? (
          <QueryError
            error={deep.error}
            title="Couldn’t load this suggestion"
            retry={() => void deep.refetch()}
            retrying={deep.isFetching}
          />
        ) : null}
        <ReviewCategories
          jobsAvailable={jobsAvailable}
          value={tab}
          counts={{
            pendingAssertions: review.data?.totals.pendingAssertions,
            schema: changes.data?.total,
            mergeSuggestions: review.data?.totals.mergeSuggestions,
            deletionRequests: review.data?.totals.deletionRequests,
            unresolvedParticipants: review.data?.totals.unresolvedParticipants,
            agentQuestions: review.data?.totals.agentQuestions,
            jobQuestions: review.data && questionCount(review.data.totals),
          }}
          onChange={(tab) => {
            setSelected([]);
            setAnswerStatus('');
            setActiveId(undefined);
            lastActive.current = null;
            setOutcomes([]);
            setMessages([]);
            setBlockingRecords([]);
            void setSearch({
              tab,
              cursor: undefined,
              agentQuestionsCursor: undefined,
              assertion: undefined,
            });
          }}
        />
        <ReviewIntroduction category={tab} readOnly={tab === 'schema' ? !canAdmin : !canWrite} />
        {tab === 'pendingAssertions' && canWrite ? <ReviewKeyboard /> : null}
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
                    <Muted>Current value</Muted>
                    <Display field={field} value={outcome.current} />
                  </Row>
                ) : null}
                {outcome.conflictId ? (
                  <RecordLink id={outcome.conflictId}>View conflicting record</RecordLink>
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
                <span>Records in the way:</span>
                {blockingRecords.slice(0, 20).map((id) => (
                  <CandidateRecord key={id} id={id} />
                ))}
                {blockingRecords.length > 20 ? (
                  <Muted>and {blockingRecords.length - 20} more</Muted>
                ) : null}
              </Row>
            ) : null}
          </Notice>
        ) : null}
        {deep.data && deep.data.status !== 'pending_review' ? (
          <Notice>This suggestion is no longer waiting for review.</Notice>
        ) : null}
        {(tab === 'schema' ? changes.isPending : review.isPending) ? (
          <Loading>
            {tab === 'schema' ? 'Loading structure changes…' : 'Loading review items…'}
          </Loading>
        ) : null}
        {tab === 'pendingAssertions' ? (
          <Stack>
            {selected.length && canWrite ? (
              <Stack gap="small">
                <Row>
                  <Badge>{selected.length} selected</Badge>
                </Row>
                <ReviewActions>
                  <Button
                    variant="primary"
                    disabled={busy}
                    onClick={() => void decide(selected, 'accept')}
                  >
                    Accept selected
                  </Button>
                  <Button disabled={busy} onClick={() => void decide(selected, 'reject')}>
                    Reject selected
                  </Button>
                </ReviewActions>
              </Stack>
            ) : null}
            {pending.map((a, index) => {
              const keysActive = !busy && index === focused;
              const object = objectByName(schema, a.object);
              const field = object?.fields.find((f) => f.name === a.field);
              const Display = field ? fields[field.type].Display : null;
              const conflict = a.conflictingRecord;
              return (
                <div key={a.id} id={`review-${a.id}`} tabIndex={-1}>
                  <ReviewCard active={index === focused}>
                    <ReviewCardHeader
                      leading={
                        canWrite ? (
                          <ReviewSelect>
                            <Checkbox
                              aria-label={`Select ${a.recordLabel ?? a.recordId} ${a.field}`}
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
                          {recordTitle({ label: a.recordLabel })}
                        </RecordLink>
                      }
                      meta={
                        <>
                          <IdentityTag identity={a.object} color={objectColor(a.object)}>
                            <ObjectIcon name={a.object} size={12} />
                            {object?.labelSingular ?? a.object}
                          </IdentityTag>
                          <MetaStrong>{field?.label ?? a.field}</MetaStrong>
                          <MetaDot />
                          <ActorBadge actor={a.actor} />
                          <span>{Math.round(a.confidence * 100)}% confident</span>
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
                            />
                          }
                          proposed={
                            <Display
                              field={field}
                              value={a.value}
                              references={a.relationReferences}
                            />
                          }
                        />
                      ) : (
                        <Muted>Field is no longer available</Muted>
                      )}
                      {a.reason || conflict ? (
                        <ReviewNote icon={Info}>
                          {a.reason ? reasonText[a.reason] : 'Conflicts with another record'}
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
                          From{' '}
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
                          Reject
                        </Button>
                        <Button
                          variant="primary"
                          disabled={busy}
                          data-review-action="a"
                          data-review-key={keysActive ? 'a' : undefined}
                          shortcut={keysActive ? 'A' : null}
                          onClick={() => void decide([a.id], 'accept')}
                        >
                          Accept
                        </Button>
                      </ReviewCardFooter>
                    ) : null}
                  </ReviewCard>
                </div>
              );
            })}
            {review.isSuccess && !pending.length && (!search.assertion || deep.isSuccess) ? (
              <Empty
                title="You're all caught up"
                description="Values that need your decision will appear here."
              />
            ) : null}
          </Stack>
        ) : null}
        {tab === 'schema' ? (
          <Stack>
            {changes.data?.changes.map((change) => (
              <SchemaChangeCard
                key={change.id}
                change={change}
                allowed={canAdmin}
                busy={busy}
                onDecision={(id, d) => void decideSchema(id, d)}
              />
            ))}
            {changes.isSuccess && !changes.data.changes.length ? (
              <Empty
                title="No structure changes to review"
                description="Agent proposals that need approval will appear here."
              />
            ) : null}
          </Stack>
        ) : null}
        {tab === 'mergeSuggestions' ? (
          <Stack>
            {review.data?.mergeSuggestions.map((suggestion) => (
              <MergeSuggestionCard key={suggestion.id} suggestion={suggestion} />
            ))}
            {review.isSuccess && !review.data.mergeSuggestions.length ? (
              <Empty
                title="No possible duplicates"
                description="Records that look like duplicates of each other will appear here."
              />
            ) : null}
          </Stack>
        ) : null}
        {tab === 'deletionRequests' ? (
          <Stack>
            {review.data?.deletionRequests.map(({ id }) => (
              <DeletionRequestCard key={id} id={id} onDecided={(text) => setMessages([text])} />
            ))}
            {review.isSuccess && !review.data.deletionRequests.length ? (
              <Empty
                title="No deletion requests"
                description="Records an agent asks to delete will appear here."
              />
            ) : null}
          </Stack>
        ) : null}
        {tab === 'unresolvedParticipants' ? (
          <Stack>
            {review.data?.unresolvedParticipants.map((p) => (
              <ReviewCard key={`${p.eventId}:${p.position}`}>
                <ReviewCardHeader
                  leading={<ReviewIcon icon={UserRoundX} />}
                  title={p.handle || 'Participant without a saved name'}
                  meta={
                    <>
                      {p.role ? (
                        <>
                          <span>{p.role}</span>
                          <MetaDot />
                        </>
                      ) : null}
                      <span>
                        In an activity <RelativeTime at={p.occurredAt} />
                      </span>
                    </>
                  }
                  status={<Badge tone="pending">Deleted record</Badge>}
                />
                <ReviewCardBody>
                  <ReviewText>We couldn’t link this participant to an active record.</ReviewText>
                  <ReviewNote icon={MessageSquareText}>
                    <EventLink id={p.eventId}>
                      Open activity: {eventTitle(p)} · {new Date(p.occurredAt).toLocaleDateString()}
                    </EventLink>
                  </ReviewNote>
                </ReviewCardBody>
              </ReviewCard>
            ))}
            {review.isSuccess && !review.data.unresolvedParticipants.length ? (
              <Empty title="No participant issues" />
            ) : null}
          </Stack>
        ) : null}
        {tab === 'agentQuestions' || tab === 'jobQuestions' ? (
          <Stack>
            <p role="status" className={answerStatus ? 'text-sm' : 'sr-only'}>
              {answerStatus}
            </p>
            {tab === 'jobQuestions' ? (
              <>
                {review.data?.jobQuestions?.map(question)}
                {pagination}
              </>
            ) : null}
            {review.data?.agentQuestions.map(question)}
            {tab === 'jobQuestions' ? (
              <ReviewPagination
                label="Routine questions"
                cursor={agentQuestionsCursor}
                next={review.data?.nextCursors.agentQuestions}
                onPage={(page) => void setSearch({ tab, cursor, agentQuestionsCursor: page })}
              />
            ) : null}
            {review.isSuccess &&
            !(review.data.jobQuestions?.length || review.data.agentQuestions.length) ? (
              <Empty quiet title="No questions waiting" />
            ) : null}
          </Stack>
        ) : null}
        {tab !== 'jobQuestions' ? pagination : null}
      </ReviewScroll>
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
  if (!cursor && !next) return null;
  return (
    <nav
      aria-label={label ? `${label} pagination` : 'Review pagination'}
      className="flex flex-wrap items-center gap-2"
    >
      {label ? <span className="me-auto text-sm text-muted-foreground">{label}</span> : null}
      {cursor ? (
        <Button
          variant="ghost"
          aria-label="First page"
          size="icon"
          onClick={() => onPage(undefined)}
          touch
        >
          <ChevronFirst size={16} aria-hidden className="rtl:rotate-180" />
        </Button>
      ) : null}
      {next ? (
        <Button size="small" touch onClick={() => onPage(next)}>
          Next <ChevronRight size={15} aria-hidden className="rtl:rotate-180" />
        </Button>
      ) : null}
    </nav>
  );
}
