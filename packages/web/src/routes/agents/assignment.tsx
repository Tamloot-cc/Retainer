import { Trans, useLingui } from '@lingui/react/macro';
import type {
  AgentConversation,
  AgentDetail,
  AssignmentAction,
  AssignmentDetail,
  AssignmentOpenItems,
  AssignmentQuestion,
  AssignmentRun,
} from '@retainer/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Bot, CircleHelp, MessageSquare, Phone } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { useTimeZone } from '../../api/time-zone.js';
import { formatFor } from '../../locales/format.js';
import { Entry, EntryList, EntryText } from '../../ui/entry.js';
import { Badge, Button, Disclosure, JsonBlock, Loading, Notice } from '../../ui/index.js';
import { OperationFailure } from '../automations/failure.js';
import { linkClass, Strip } from '../jobs/decision.js';
import { actionErrorText, whenText } from '../jobs/plain.js';
import { QueryError, ReadMore } from '../state.js';
import { AgentLine, useAgentView } from '../view.js';
import { ConversationRows } from './conversations.js';
import { BackToList, ConfirmDialog, PagesError, Target } from './parts.js';
import { AssignmentQuestionCard } from './question.js';
import { SendBox } from './send-box.js';
import {
  agentsKey,
  LIST_POLL_MS,
  LIVE_POLL_MS,
  useAgentPages,
  useRefreshAgents,
  useToolDescriptions,
} from './state.js';
import {
  actionLabel,
  actionState,
  actionWords,
  assignmentState,
  assignmentTitle,
  isBookkeeping,
  isLiveAssignment,
  nextText,
  reasonText,
  runFailureText,
  runTitle,
  usedText,
} from './words.js';

/** One piece of an agent's work: what it needs, what was said, what happened (agents-rebuild-step-4 §7.3). */
export function OpenAssignment({
  agent,
  id,
  onBack,
}: {
  agent: AgentDetail;
  id: string;
  onBack: () => void;
}) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const query = useQuery({
    queryKey: [...agentsKey(session.workspace.id), 'assignment', id],
    queryFn: (context) => readWithStaleData(context, () => api.assignment(id, context.signal)),
    refetchInterval: ({ state }) =>
      !state.data || isLiveAssignment(state.data) ? LIVE_POLL_MS : LIST_POLL_MS,
  });
  const data = !query.error || isTransientReadError(query.error) ? query.data : undefined;
  return (
    <section aria-label={t`Assignment`} className="flex min-w-0 flex-col gap-5 text-sm">
      <BackToList onClick={onBack}>
        <Trans>Assignments</Trans>
      </BackToList>
      {query.error ? (
        <QueryError
          error={query.error}
          title={t`Couldn’t load this assignment`}
          stale={data ? t`Showing what was last loaded.` : undefined}
          retry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : null}
      {data ? (
        <Contents assignment={data} agent={agent} />
      ) : query.isPending ? (
        <Loading>
          <Trans>Loading…</Trans>
        </Loading>
      ) : null}
    </section>
  );
}

function Contents({ assignment, agent }: { assignment: AssignmentDetail; agent: AgentDetail }) {
  const { t, i18n } = useLingui();
  const refresh = useRefreshAgents();
  const described = useToolDescriptions(agent);
  const { data: timeZone } = useTimeZone();
  const now = new Date();
  const live = isLiveAssignment(assignment);
  const can = (action: AssignmentDetail['actions'][number]) => assignment.actions.includes(action);
  const state = assignmentState(assignment, i18n);
  const next = nextText(assignment, now, timeZone, i18n);
  const reason = live ? null : reasonText(assignment, i18n);
  // An answered question leaves at once. It stays here to say what was answered.
  const [answered, setAnswered] = useState<AssignmentQuestion[]>([]);
  const open = assignment.openItems.questions;
  const questions = [
    ...answered.filter(({ id }) => !open.some((question) => question.id === id)),
    ...open,
  ];
  return (
    <>
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h2 className="min-w-0 text-base font-semibold wrap-anywhere" dir="auto">
            {assignment.about ? (
              <Link
                to="/r/$id"
                params={{ id: assignment.about.id }}
                className="hover:underline focus-visible:underline"
              >
                {assignmentTitle(assignment, i18n)}
              </Link>
            ) : (
              assignmentTitle(assignment, i18n)
            )}
          </h2>
          {assignment.test ? <Badge>{t`Test`}</Badge> : null}
          <Badge tone={state.tone}>{state.label}</Badge>
        </div>
        {assignment.about ? (
          <p dir="auto" className="w-fit max-w-full whitespace-pre-line wrap-anywhere">
            {assignment.goal}
          </p>
        ) : null}
        {assignment.outcome && !assignment.test ? (
          <p
            dir="auto"
            className="w-fit max-w-full whitespace-pre-line text-muted-foreground wrap-anywhere"
          >
            {assignment.outcome}
          </p>
        ) : null}
        {(next ?? reason) ? <p className="text-muted-foreground">{next ?? reason}</p> : null}
        <AgentLine
          id={assignment.id}
          read={['get_assignment', 'list_assignment_runs', 'list_assignment_actions']}
          write={['message_assignment', 'stop_assignment']}
        />
      </div>
      {assignment.test ? (
        <TestResult assignment={assignment} now={now} timeZone={timeZone} />
      ) : null}
      {questions.map((question) => (
        <AssignmentQuestionCard
          key={question.id}
          question={question}
          assignment={assignment}
          inline
          onAnswered={() => {
            setAnswered((current) => [...current, question]);
            void refresh();
          }}
        />
      ))}
      {assignment.openItems.unknownActions.map((action) => (
        <UnknownAction
          key={action.id}
          assignmentId={assignment.id}
          action={action}
          described={described}
          writable={can('resolve_action')}
        />
      ))}
      {!live && can('stop') ? <AcknowledgeBudget id={assignment.id} /> : null}
      {live && (can('message') || can('stop')) ? (
        <Steer assignment={assignment} message={can('message')} stop={can('stop')} />
      ) : null}
      {assignment.test ? null : <Said assignment={assignment} timeZone={timeZone} />}
      <Story assignment={assignment} live={live} described={described} />
      {assignment.conversationSummary ? (
        <Disclosure summary={t`Conversation summary`}>
          <p dir="auto" className="w-fit max-w-full whitespace-pre-wrap py-1 wrap-anywhere">
            {assignment.conversationSummary}
          </p>
        </Disclosure>
      ) : null}
      {assignment.notes ? (
        <Disclosure summary={t`Its notes`}>
          <p dir="auto" className="w-fit max-w-full whitespace-pre-wrap py-1 wrap-anywhere">
            {assignment.notes}
          </p>
        </Disclosure>
      ) : null}
      <UsedLimits assignment={assignment} />
    </>
  );
}

function UsedLimits({ assignment: { limits, versionNumber } }: { assignment: AssignmentDetail }) {
  const { t, i18n } = useLingui();
  if (!useAgentView()) return null;
  const dollars = (value: number) =>
    formatFor(i18n).number(value, { style: 'currency', currency: 'USD' });
  return (
    <p className="text-xs text-muted-foreground">
      {[
        t`Version ${versionNumber ?? 0}`,
        t`Runs: ${usedText(limits.runsUsed, limits.runs, i18n)}`,
        t`Messages: ${usedText(limits.sendsUsed, limits.sends, i18n)}`,
        t`Model: ${dollars(limits.modelUsdUsed)} of ${dollars(limits.modelUsd)}`,
      ].join(' · ')}
    </p>
  );
}

function AcknowledgeBudget({ id }: { id: string }) {
  const refresh = useRefreshAgents();
  const clear = useMutation({ mutationFn: () => api.stopAssignment(id), onSettled: refresh });
  return (
    <div>
      <Button touch disabled={clear.isPending} onClick={() => clear.mutate()}>
        <Trans>I’ve taken over</Trans>
      </Button>
      {clear.error ? (
        <Notice error>
          <OperationFailure error={clear.error} />
        </Notice>
      ) : null}
    </div>
  );
}

/** What the one run of a test came to. Nothing it did reached anyone. */
function TestResult({
  assignment,
  now,
  timeZone,
}: {
  assignment: AssignmentDetail;
  now: Date;
  timeZone: string | undefined;
}) {
  const { t, i18n } = useLingui();
  const { ending, failure } = assignment.test ?? {};
  if (isLiveAssignment(assignment))
    return <Notice>{t`The test is running. Nothing it does is sent or saved.`}</Notice>;
  const title = failure ? t`The test failed` : t`The test ended`;
  const nothing = t`Nothing was sent or saved.`;
  if (failure)
    return <Strip title={title} text={`${runFailureText(failure.code, i18n)} ${nothing}`} />;
  if (!ending) return <Strip title={title} text={nothing} />;
  const at =
    ending.kind === 'wait' && ending.at ? whenText(ending.at, now, timeZone, i18n, false) : null;
  const said =
    ending.kind === 'finish'
      ? ending.outcome
      : ending.kind === 'ask'
        ? ending.question
        : ending.kind === 'wait'
          ? ending.note
          : ending.brief;
  const then =
    ending.kind === 'finish'
      ? t`It would have finished:`
      : ending.kind === 'ask'
        ? t`It would have asked ${ending.recipient.name ?? t`a member`}:`
        : ending.kind === 'phone_call'
          ? t`It would have called ${ending.to}:`
          : at
            ? t`It would have waited until ${at}:`
            : ending.for === 'reply'
              ? t`It would have waited for a reply:`
              : t`It would have waited:`;
  return (
    <Strip
      title={title}
      text={
        <>
          <p>{nothing}</p>
          <p className="mt-2">{then}</p>
          <p dir="auto" className="w-fit max-w-full whitespace-pre-line text-foreground">
            {said}
          </p>
          {ending.kind === 'ask' && ending.options.length ? (
            <p dir="auto" className="w-fit max-w-full">
              {ending.options.join(' · ')}
            </p>
          ) : null}
        </>
      }
    />
  );
}

/** A send, call or write whose result nobody knows: a person says what happened. */
function UnknownAction({
  assignmentId,
  action,
  described,
  writable,
}: {
  assignmentId: string;
  action: AssignmentOpenItems['unknownActions'][number];
  described: Described;
  writable: boolean;
}) {
  const { t, i18n } = useLingui();
  const refresh = useRefreshAgents();
  const settle = useMutation({
    mutationFn: (outcome: 'done' | 'not_done' | 'dropped') =>
      api.resolveAssignmentAction(assignmentId, action.id, { outcome }),
    onSettled: refresh,
  });
  const stalled = !action.outcomes.includes('done');
  return (
    <Strip
      title={stalled ? t`A step is stuck` : t`Did this happen?`}
      text={
        <>
          <p>
            {actionLabel(action, described, i18n)}
            {action.target ? (
              <>
                {' · '}
                <Target target={action.target} />
              </>
            ) : null}
            {' · '}
            <At at={action.since} />
          </p>
          <ActionText input={action.input} names={action.names} />
        </>
      }
      details={
        settle.error ? (
          <Notice error>
            <OperationFailure error={settle.error} />
          </Notice>
        ) : null
      }
    >
      {writable
        ? action.outcomes.map((outcome) => (
            <Button
              key={outcome}
              touch
              disabled={settle.isPending}
              onClick={() => settle.mutate(outcome)}
            >
              {outcome === 'done' ? t`Done` : outcome === 'not_done' ? t`Not done` : t`Drop`}
            </Button>
          ))
        : null}
    </Strip>
  );
}

function Steer({
  assignment,
  message,
  stop,
}: {
  assignment: AssignmentDetail;
  message: boolean;
  stop: boolean;
}) {
  const { t } = useLingui();
  const refresh = useRefreshAgents();
  const [stopping, setStopping] = useState(false);
  const end = useMutation({
    mutationFn: () => api.stopAssignment(assignment.id),
    onSettled: refresh,
  });
  return (
    <div className="flex flex-col gap-2">
      {message ? (
        <SendBox
          label={t`Send a message`}
          action={t`Send`}
          send={(input) => api.messageAssignment(assignment.id, input)}
          onSettled={refresh}
        />
      ) : null}
      {stop ? (
        <div>
          <Button touch disabled={end.isPending} onClick={() => setStopping(true)}>
            <Trans>Stop</Trans>
          </Button>
        </div>
      ) : null}
      {end.error ? (
        <Notice error>
          <OperationFailure error={end.error} />
        </Notice>
      ) : null}
      {stopping ? (
        <ConfirmDialog
          title={t`Stop this work?`}
          description={t`It can’t go on afterwards. What it already sent stays sent.`}
          action={t`Stop`}
          onClose={() => setStopping(false)}
          onConfirm={() => end.mutate()}
        />
      ) : null}
    </div>
  );
}

function Heading({ children }: { children: ReactNode }) {
  return <h3 className="text-sm font-semibold">{children}</h3>;
}

/** What it and people said to each other. Nothing when it never spoke to anyone. */
function Said({
  assignment,
  timeZone,
}: {
  assignment: AssignmentDetail;
  timeZone: string | undefined;
}) {
  const { t } = useLingui();
  const { query, items } = useAgentPages<AgentConversation>({
    key: ['assignment', assignment.id, 'conversations'],
    read: (page) =>
      api.agentConversations(assignment.agentId, { assignment: assignment.id, ...page }),
    poll: isLiveAssignment(assignment) && LIST_POLL_MS,
  });
  if (!items.length && !query.error) return null;
  return (
    <section className="flex flex-col gap-2">
      <Heading>
        <Trans>Conversations</Trans>
      </Heading>
      <PagesError
        query={query}
        loaded={!!items.length}
        title={t`Couldn’t load the conversations`}
      />
      {items.length ? (
        <ConversationRows agentId={assignment.agentId} items={items} timeZone={timeZone} full />
      ) : null}
      <ReadMore
        query={query}
        label={t`Earlier conversations`}
        failure={t`Couldn’t load earlier conversations`}
      />
    </section>
  );
}

type Described = ReadonlyMap<string, string>;

type Told =
  | { kind: 'run'; at: string; run: AssignmentRun }
  | { kind: 'message'; at: string; message: AssignmentDetail['messages'][number] }
  | { kind: 'answer'; at: string; answer: AssignmentDetail['answers'][number] };

/** What happened, the latest first: its runs, what members told it and what they answered. */
function Story({
  assignment,
  live,
  described,
}: {
  assignment: AssignmentDetail;
  live: boolean;
  described: Described;
}) {
  const { t } = useLingui();
  const poll = live && LIVE_POLL_MS;
  const runs = useAgentPages<AssignmentRun>({
    key: ['assignment', assignment.id, 'runs'],
    read: (page) => api.assignmentRuns(assignment.id, page),
    poll,
  });
  const actions = useAgentPages<AssignmentAction>({
    key: ['assignment', assignment.id, 'actions'],
    read: (page) => api.assignmentActions(assignment.id, { limit: 100, ...page }),
    poll,
  });
  // Runs and actions page apart. The actions are read until they reach the oldest run shown.
  const oldest = runs.items.at(-1);
  const reached = actions.items.at(-1);
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = actions.query;
  const missing = !!oldest && !!reached && reached.createdAt >= oldest.startedAt && hasNextPage;
  useEffect(() => {
    if (missing && !isFetching && !isFetchNextPageError) void fetchNextPage();
  }, [missing, isFetching, isFetchNextPageError, fetchNextPage]);
  const told: Told[] = [
    ...runs.items.map((run) => ({ kind: 'run' as const, at: run.startedAt, run })),
    ...assignment.messages.map((message) => ({
      kind: 'message' as const,
      at: message.at,
      message,
    })),
    ...assignment.answers.map((answer) => ({
      kind: 'answer' as const,
      at: answer.closedAt,
      answer,
    })),
  ]
    // What is older than the runs shown comes with them.
    .filter(({ at }) => !runs.query.hasNextPage || !oldest || at >= oldest.startedAt)
    .sort((a, b) => b.at.localeCompare(a.at));
  return (
    <section className="flex flex-col gap-1">
      <Heading>
        <Trans>What happened</Trans>
      </Heading>
      <PagesError {...runs} title={t`Couldn’t load what happened`} />
      <PagesError {...actions} title={t`Couldn’t load what happened`} />
      {runs.query.isPending ? (
        <Loading>
          <Trans>Loading…</Trans>
        </Loading>
      ) : null}
      {runs.loaded && !told.length ? (
        <p className="py-2 text-muted-foreground">
          <Trans>Nothing yet</Trans>
        </p>
      ) : null}
      {told.length ? (
        <EntryList label={t`What happened`} timeline>
          {told.map((item) =>
            item.kind === 'run' ? (
              <RunEntry
                key={item.run.id}
                run={item.run}
                described={described}
                actions={actions.items.filter(({ runId }) => runId === item.run.id)}
              />
            ) : item.kind === 'message' ? (
              <Entry
                key={item.message.id}
                icon={MessageSquare}
                title={
                  <span className="font-medium">
                    <Trans>
                      <bdi>{item.message.by.name ?? t`A member`}</bdi> told it
                    </Trans>
                  </span>
                }
                time={<At at={item.at} />}
              >
                <EntryText clamp={4}>{item.message.text}</EntryText>
              </Entry>
            ) : (
              <Entry
                key={item.answer.id}
                icon={CircleHelp}
                title={
                  <span className="font-medium">
                    <Trans>
                      <bdi>{item.answer.recipient.name ?? t`A member`}</bdi> was asked
                    </Trans>
                  </span>
                }
                time={<At at={item.at} />}
              >
                <EntryText clamp={3}>{item.answer.question}</EntryText>
                {item.answer.answer === null ? (
                  <p className="text-muted-foreground">
                    <Trans>Closed without an answer</Trans>
                  </p>
                ) : (
                  <p
                    dir="auto"
                    className="w-fit max-w-full whitespace-pre-line font-medium wrap-anywhere"
                  >
                    {item.answer.answer}
                  </p>
                )}
              </Entry>
            ),
          )}
        </EntryList>
      ) : null}
      <ReadMore
        query={runs.query}
        label={t`Show more`}
        failure={t`Couldn’t load more of what happened`}
      />
    </section>
  );
}

function RunEntry({
  run,
  actions,
  described,
}: {
  run: AssignmentRun;
  actions: AssignmentAction[];
  described: Described;
}) {
  const { t, i18n } = useLingui();
  const agentView = useAgentView();
  // Looking things up and keeping its own notes are left out, except where every tool is shown.
  const shown = [...actions]
    .filter(
      ({ tool, effect, status }) =>
        agentView || (!isBookkeeping(tool) && (effect !== 'read' || status === 'failed')),
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const event = run.call?.eventId;
  return (
    <Entry
      icon={run.kind === 'call' ? Phone : Bot}
      title={
        <>
          <span className="font-medium">{runTitle(run, i18n)}</span>
          {agentView ? (
            <span className="text-xs text-muted-foreground">
              {[t`Run ${run.number}`, run.routine, run.failure].filter(Boolean).join(' · ')}
            </span>
          ) : null}
        </>
      }
      time={<At at={run.startedAt} />}
      footer={
        event ? (
          <Link to="/e/$id" params={{ id: event }} className={linkClass}>
            <Trans>Open the call</Trans>
          </Link>
        ) : null
      }
    >
      {run.failure ? <p className="text-destructive">{runFailureText(run.failure, i18n)}</p> : null}
      {run.ending?.text ? <EntryText clamp={4}>{run.ending.text}</EntryText> : null}
      {!run.finishedAt ? (
        <p className="text-muted-foreground">
          <Trans>In progress</Trans>
        </p>
      ) : null}
      {shown.length ? (
        <ul className="flex flex-col gap-2 pt-1">
          {shown.map((action) => {
            const state = actionState(action, i18n);
            const error =
              action.status === 'failed'
                ? actionErrorText(action.error, i18n)
                : (action.delivery?.reason ?? null);
            return (
              <li key={action.id} className="flex flex-col gap-1 rounded-lg bg-muted/50 px-3 py-2">
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span>{actionLabel(action, described, i18n)}</span>
                  {action.target ? (
                    <span className="text-muted-foreground wrap-anywhere">
                      <Target target={action.target} />
                    </span>
                  ) : null}
                  <Badge tone={state.tone}>{state.label}</Badge>
                </p>
                {error ? <p className="text-muted-foreground">{error}</p> : null}
                <ActionText input={action.input} names={action.names} />
                {agentView ? (
                  <JsonBlock
                    label={action.step ? `${action.tool} · ${action.step}` : action.tool}
                    value={{
                      input: action.input,
                      resolved: action.resolved,
                      result: action.result,
                      error: action.error,
                    }}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </Entry>
  );
}

function ActionText({ input, names }: Pick<AssignmentAction, 'input' | 'names'>) {
  const { schema } = useWorkspace();
  const words = actionWords(input, schema, names);
  return words ? <EntryText clamp={4}>{words}</EntryText> : null;
}

/** When something happened, in the workspace's time as everywhere on the agent's page. */
function At({ at }: { at: string }) {
  const { i18n } = useLingui();
  const { data: timeZone } = useTimeZone();
  return (
    <time dateTime={at} className="text-xs text-muted-foreground tabular-nums">
      {whenText(at, new Date(), timeZone, i18n)}
    </time>
  );
}
