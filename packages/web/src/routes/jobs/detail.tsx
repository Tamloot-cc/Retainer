import { RetainerApiError } from '@retainer/sdk';
import type { JobActionView, JobDetail, JobQuestion, JobRunView } from '@retainer/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { ChevronDown, Ellipsis } from 'lucide-react';
import { type FormEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import {
  Badge,
  Button,
  Loading,
  Menu,
  MenuAction,
  MenuSeparator,
  Notice,
  Page,
} from '../../ui/index.js';
import { SUBMIT_SHORTCUT, submitOnShortcut } from '../../ui/keyboard.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { useStartChat } from '../agent/use-start-chat.js';
import { changeLabel, useAutomationChanges } from '../automations/manage.js';
import { useSimple } from '../developer.js';
import { WhatsAppDelivery } from '../events/whatsapp-delivery.js';
import { AgentQuestionCard } from '../review/agent-question.js';
import { byCursor, QueryError } from '../state.js';
import { DoneStrip, linkClass, StatusLine, Strip } from './decision.js';
import { JobDialog } from './dialog.js';
import { PlanCode, VersionGroups } from './how.js';
import { jobsKey, useJobWords } from './model.js';
import {
  actionErrorText,
  actionText,
  callText,
  didText,
  endedJobText,
  focusWords,
  lastRunText,
  planFocus,
  stateReasonText,
  usageText,
  versionRows,
  weekdayText,
  whenText,
  wokeText,
} from './plain.js';
import { JobStartWindow, jobTimingCopy } from './start-window.js';
import { isLive, JobStateBadge } from './state.js';

export function JobPage() {
  const { jobId } = useParams({ from: '/jobs/$jobId' });
  const { session } = useWorkspace();
  const workspaceId = session.workspace.id;
  const client = useQueryClient();
  const queryKey = useMemo(() => [...jobsKey(workspaceId), jobId], [workspaceId, jobId]);
  const query = useQuery({
    queryKey,
    queryFn: (context) => readWithStaleData(context, () => api.job(jobId, context.signal)),
    refetchInterval: ({ state }) => (state.data && isLive(state.data) ? 5000 : false),
  });
  const { dataUpdatedAt } = query;
  useEffect(() => {
    if (!dataUpdatedAt) return;
    // The final background update also refreshes history before polling stops.
    void client.invalidateQueries(
      { queryKey, predicate: (entry) => entry.queryKey.length > queryKey.length },
      { cancelRefetch: false },
    );
  }, [client, queryKey, dataUpdatedAt]);
  if (!query.data || (query.error && !isTransientReadError(query.error)))
    return (
      <Page title="Job" breadcrumbs={<AutomationBreadcrumbs current="Job" />}>
        {query.error ? (
          <QueryError
            error={query.error}
            title="Couldn’t load this job"
            retry={() => void query.refetch()}
            retrying={query.isFetching}
          />
        ) : (
          <Loading>Loading job…</Loading>
        )}
      </Page>
    );
  return <JobContents key={jobId} job={query.data} queryKey={queryKey} />;
}

function JobContents({ job, queryKey }: { job: JobDetail; queryKey: readonly string[] }) {
  const simple = useSimple();
  const { session } = useWorkspace();
  const navigate = useNavigate();
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: queryKey.slice(0, -1) });
  const reuse = useStartChat();
  const reschedule = useStartChat();
  const [writing, setWriting] = useState(false);
  const [sent, setSent] = useState<string>();
  const [stopping, setStopping] = useState(false);
  const menu = useRef<HTMLButtonElement>(null);
  const changes = useAutomationChanges({ kind: 'job', id: job.id }, job.endedAt);
  const control = useMutation({
    mutationFn: (action: 'stop' | 'retry' | 'acknowledge') => {
      if (action === 'acknowledge') return api.acknowledgeMissedJobStart(job.id);
      return action === 'stop' ? api.stopJob(job.id) : api.retryJob(job.id);
    },
    onSuccess: (updated) => {
      client.setQueryData(queryKey, updated);
      void refresh();
    },
  });
  // An answered question leaves the job at once; it stays here so the answer can be taken back.
  const [asked, setAsked] = useState<JobQuestion | null>(job.question);
  if (job.question && job.question.id !== asked?.id) setAsked(job.question);
  const [answered, setAnswered] = useState<string>();
  const question = asked && (job.question || answered === asked.id) ? asked : null;

  const now = new Date();
  const live = isLive(job);
  const timing = jobTimingCopy(simple);
  const missed = job.startStatus === 'missed_start';
  const notStarted = !!job.startAt && job.runsStarted === 0;
  const canReschedule =
    job.canManageSchedule &&
    job.runsStarted === 0 &&
    (missed || job.stateReason === 'person_stopped') &&
    session.agentAvailable;
  const canAcknowledge = job.canManageSchedule && missed && !job.missedStartAcknowledgedAt;
  const canReuse = !simple && job.canMakeReusable && session.agentAvailable;
  const canStop = job.canControl && live;
  const removals = simple
    ? []
    : changes.controls.filter(({ action }) => ['archive', 'delete'].includes(action));
  const title = job.focus ? (job.focus.label ?? 'Untitled record') : job.name;
  const { automationPlanId, voiceId, focus } = job;
  const stopLabel = notStarted ? timing.cancel : 'Stop this job';
  const fact = !live
    ? missed
      ? null
      : endedJobText(job, now).when
    : job.question
      ? 'Waiting for your answer'
      : job.state !== 'stuck' && job.timer
        ? `Next look ${weekdayText(job.timer.at, now)}`
        : null;
  const error = control.error ?? reuse.error ?? reschedule.error;
  const hasMenu =
    !!focus || !!automationPlanId || !!voiceId || canStop || canReuse || removals.length > 0;
  return (
    <Page
      breadcrumbs={
        <AutomationBreadcrumbs
          planId={automationPlanId}
          planName={job.name}
          current={focus?.label ?? job.name}
        />
      }
      title={title}
      description={
        <StatusLine>
          <JobStateBadge {...job} />
          {automationPlanId ? (
            <span>
              in{' '}
              <Link
                className={linkClass}
                to="/jobs/plans/$planId"
                params={{ planId: automationPlanId }}
                search={{}}
              >
                <bdi>{job.name}</bdi>
              </Link>
            </span>
          ) : focus ? (
            <span>
              <bdi>{job.name}</bdi>
            </span>
          ) : null}
          {fact ? <span>{fact}</span> : null}
        </StatusLine>
      }
      titleActions={
        <fieldset className="flex items-center justify-end gap-1">
          <legend className="sr-only">Job actions</legend>
          {canStop ? (
            <Button touch aria-expanded={writing} onClick={() => setWriting(!writing)}>
              Send a note
            </Button>
          ) : null}
          {hasMenu ? (
            <Menu
              label="More job actions"
              align="end"
              trigger={
                <Button ref={menu} size="icon" variant="ghost" aria-label="More job actions" touch>
                  <Ellipsis size={18} aria-hidden />
                </Button>
              }
            >
              {focus ? (
                <MenuAction
                  onSelect={() => void navigate({ to: '/r/$id', params: { id: focus.id } })}
                >
                  Open {focus.label ?? 'record'}
                </MenuAction>
              ) : null}
              {!simple && automationPlanId ? (
                <MenuAction
                  onSelect={() =>
                    void navigate({
                      to: '/jobs/plans/$planId',
                      params: { planId: automationPlanId },
                      search: { tab: 'how' },
                    })
                  }
                >
                  How it works
                </MenuAction>
              ) : null}
              {voiceId ? (
                <MenuAction
                  onSelect={() =>
                    void navigate({ to: '/voice-agents/$id', params: { id: voiceId } })
                  }
                >
                  Voice settings
                </MenuAction>
              ) : null}
              {canReuse ? (
                <MenuAction
                  disabled={reuse.isPending}
                  onSelect={() =>
                    reuse.mutate(
                      `Help me make my one-off job ${job.id} reusable. Read the automations guide and my job’s reuse context. Show me the generalized title and goal for approval before you prepare a shared draft.`,
                    )
                  }
                >
                  Make reusable
                </MenuAction>
              ) : null}
              {(canStop || removals.length > 0) &&
              (focus || automationPlanId || voiceId || canReuse) ? (
                <MenuSeparator />
              ) : null}
              {canStop ? (
                <MenuAction destructive onSelect={() => setStopping(true)}>
                  {stopLabel}…
                </MenuAction>
              ) : null}
              {removals.map((option) => (
                <MenuAction
                  key={option.action}
                  destructive={option.action === 'delete'}
                  disabled={changes.pending}
                  onSelect={() => changes.run(option)}
                >
                  {changeLabel(option, simple)}
                </MenuAction>
              ))}
            </Menu>
          ) : null}
        </fieldset>
      }
    >
      {stopping ? (
        <JobDialog
          title={`${stopLabel}?`}
          pending={false}
          onClose={() => setStopping(false)}
          returnFocus={menu.current}
        >
          <p className="text-sm">
            The agent stops working on {focus ? <bdi>{title}</bdi> : 'this job'}. Anything it
            already sent stays sent. You can’t undo this.
          </p>
          <div className="flex justify-end gap-2">
            <Button touch autoFocus onClick={() => setStopping(false)}>
              Cancel
            </Button>
            <Button
              touch
              variant="destructive"
              onClick={() => {
                setStopping(false);
                control.mutate('stop');
              }}
            >
              {stopLabel}
            </Button>
          </div>
        </JobDialog>
      ) : null}
      {error ? <Notice error>{error.message}</Notice> : null}
      {changes.feedback}
      {question ? (
        <AgentQuestionCard
          key={question.id}
          inline
          item={question}
          writable={canMutate(session)}
          onAnswered={() => {
            setAnswered(question.id);
            void refresh();
            void client.invalidateQueries({ queryKey: [session.workspace.id, 'review'] });
          }}
          onWithdrawn={() => {
            setAnswered(undefined);
            void refresh();
            void client.invalidateQueries({ queryKey: [session.workspace.id, 'review'] });
          }}
        />
      ) : null}
      {live && job.state === 'stuck' ? (
        <Strip title="It stopped trying" text={stateReasonText(job)}>
          {job.actions.retry.ok ? (
            <Button
              touch
              variant="primary"
              disabled={control.isPending}
              onClick={() => control.mutate('retry')}
            >
              Retry
            </Button>
          ) : null}
        </Strip>
      ) : null}
      {missed || canReschedule ? (
        <Strip
          title={missed ? 'It never started' : 'Cancelled before it started'}
          text={missed ? timing.missedExplanation : 'Schedule it again to review a new time.'}
        >
          {canAcknowledge ? (
            <Button
              touch
              disabled={control.isPending}
              onClick={() => control.mutate('acknowledge')}
            >
              {timing.acknowledge}
            </Button>
          ) : null}
          {canReschedule ? (
            <Button
              touch
              variant="primary"
              disabled={reschedule.isPending}
              onClick={() =>
                reschedule.mutate(
                  `Help me schedule my one-off job ${job.id} again. Read its owner-visible goal with get_automation. Confirm the target and ask for a new time, then prepare a fresh one-off draft for review. Leave the original job alone.`,
                )
              }
            >
              {timing.newTime}
            </Button>
          ) : null}
        </Strip>
      ) : null}
      {writing && canStop ? (
        <JobNote
          job={job}
          onSent={(receiptId) => {
            setSent(receiptId);
            setWriting(false);
            void refresh();
          }}
        />
      ) : null}
      {sent ? <SentNote key={sent} job={job} receiptId={sent} onUndone={refresh} /> : null}
      {!automationPlanId && job.description ? (
        <p dir="auto" className="max-w-[860px] text-[15px] leading-6 wrap-anywhere">
          {job.description}
        </p>
      ) : null}
      <JobStory job={job} queryKey={queryKey} refresh={refresh} now={now} />
      {!simple && !automationPlanId ? <OneOffHow job={job} /> : null}
      {changes.confirmation}
      {changes.history}
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-border pt-4 text-sm">
        {!simple && <p className="text-muted-foreground">{usageText(job, now)}</p>}
        {focus ? (
          <Link className={linkClass} to="/r/$id" params={{ id: focus.id }}>
            {focus.label ? (
              <span>
                <bdi>{focus.label}</bdi>’s record
              </span>
            ) : (
              'Open record'
            )}
          </Link>
        ) : null}
      </div>
    </Page>
  );
}

/** When the agent reads a note sent now. */
const noteTiming = (job: JobDetail) =>
  job.state === 'stuck'
    ? 'The agent reads it after a retry.'
    : job.startAt && job.runsStarted === 0
      ? 'The agent reads it when the job starts.'
      : job.state === 'running'
        ? 'The agent reads it as soon as its current run ends.'
        : 'The agent reads it right away.';

function JobNote({ job, onSent }: { job: JobDetail; onSent: (receiptId: string) => void }) {
  const id = useId();
  const box = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState('');
  const request = useRef<{ text: string; key: string } | null>(null);
  const note = useMutation({
    mutationFn: ({ text, key }: { text: string; key: string }) =>
      api.deliverToJob(job.id, text, key),
    onSuccess: ({ receiptId }) => onSent(receiptId),
  });
  useEffect(() => box.current?.focus(), []);
  usePageShortcuts(
    note.isPending ? undefined : { label: 'Job', entries: [['Send note', SUBMIT_SHORTCUT]] },
  );
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const message = text.trim();
    if (!message || note.isPending) return;
    if (request.current?.text !== message)
      request.current = { text: message, key: crypto.randomUUID() };
    note.mutate(request.current);
  };
  return (
    <form className="flex flex-col gap-2 rounded-xl border border-border p-4" onSubmit={submit}>
      <label className="text-sm font-medium" htmlFor={id}>
        Tell the agent something new
      </label>
      <textarea
        ref={box}
        id={id}
        dir="auto"
        className="min-h-20 rounded-md border border-input bg-background px-3 py-2 text-base md:text-sm"
        maxLength={4000}
        required
        disabled={note.isPending}
        value={text}
        onChange={(event) => setText(event.currentTarget.value)}
        onKeyDown={submitOnShortcut}
      />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">{noteTiming(job)}</p>
        <Button
          touch
          variant="primary"
          type="submit"
          shortcut={SUBMIT_SHORTCUT}
          disabled={note.isPending || !text.trim()}
        >
          Send note
        </Button>
      </div>
      {note.error ? <Notice error>{note.error.message}</Notice> : null}
    </form>
  );
}

function SentNote({
  job,
  receiptId,
  onUndone,
}: {
  job: JobDetail;
  receiptId: string;
  onUndone: () => Promise<void>;
}) {
  const [timing] = useState(() => noteTiming(job));
  const undo = useMutation({
    mutationFn: () => api.withdrawJobNote(job.id, receiptId),
    onSuccess: onUndone,
  });
  if (undo.isSuccess) return <DoneStrip>Note taken back. The agent won’t read it.</DoneStrip>;
  const read = undo.error instanceof RetainerApiError && undo.error.status === 409;
  return (
    <DoneStrip
      undo={
        read ? undefined : { run: () => undo.mutate(), pending: undo.isPending, error: undo.error }
      }
    >
      Note sent. {read ? 'The agent already read it.' : timing}
    </DoneStrip>
  );
}

/** A one-off job has no automation page, so how it works is said here. */
function OneOffHow({ job }: { job: JobDetail }) {
  const { session } = useWorkspace();
  const { objects, tools } = useJobWords();
  const [open, setOpen] = useState(false);
  const plan = useQuery({
    queryKey: [...jobsKey(session.workspace.id), 'plan', job.planId],
    queryFn: ({ signal }) => api.jobPlan(job.planId, signal),
    enabled: open,
    retry: false,
  });
  const version = plan.data?.versions.find(({ id }) => id === job.versionId);
  return (
    <Fold
      summary="How it works"
      onToggle={setOpen}
      className="max-w-[860px] text-sm font-medium text-foreground"
    >
      {version ? (
        <div className="flex flex-col gap-8 pt-4 font-normal">
          <VersionGroups
            rows={versionRows(version, {
              objects,
              tools,
              focus: focusWords(objects, planFocus(version, [], objects)),
              member: job.startedBy.type === 'user' ? (job.startedBy.name ?? undefined) : undefined,
            })}
          />
          <PlanCode source={version.source} />
        </div>
      ) : plan.error ? (
        <p dir="auto" className="whitespace-pre-line pt-2 font-normal text-muted-foreground">
          {job.goal}
        </p>
      ) : (
        <Loading>Loading how it works…</Loading>
      )}
    </Fold>
  );
}

/** A quiet "What the agent did ⌄" row that opens in place. */
export function Fold({
  summary,
  open = false,
  onToggle,
  className = 'text-sm',
  children,
}: {
  summary: string;
  open?: boolean;
  onToggle?: (open: boolean) => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <details
      className={`group ${className}`}
      open={open || undefined}
      onToggle={(event) => onToggle?.(event.currentTarget.open)}
    >
      <summary className="inline-flex w-fit cursor-pointer list-none items-center gap-1 font-medium text-secondary-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
        {summary}
        <ChevronDown size={14} aria-hidden className="group-open:rotate-180" />
      </summary>
      {children}
    </details>
  );
}

/** Why a run has no ending yet, in words. */
function unsettledText(run: JobRunView) {
  if (run.state === 'leased') return 'Working on it now';
  if (run.state === 'retry_due') return 'Failed once. It tries again soon.';
  if (run.state === 'fenced') return 'Cut short when the job was stopped or changed';
  return 'This run failed';
}

/** How a run ended, as a bullet; nothing when it just waits. */
function endingText(run: JobRunView): string | null {
  const { ending } = run;
  if (!ending || run.state !== 'settled') return unsettledText(run);
  const last = lastRunText(run.finalReason) ?? '';
  if (run.settledState === 'stopped') return 'Stopped: its record matches the stop rule';
  if (ending.kind === 'ask') return `Asked: ${ending.question}${last}`;
  if (ending.kind === 'finish')
    return run.settledState && run.settledState !== 'done' && run.settledState !== 'expired'
      ? `Meant to finish (${ending.outcome}), but news had arrived, so it runs again`
      : `Finished: ${ending.outcome}${last}`;
  return last.trim() || null;
}

/** One step of the story: a dot on a line, when, what, and its bullets. */
function Step({
  when,
  title,
  tone = 'done',
  children,
}: {
  when: string;
  title: string;
  tone?: 'done' | 'next' | 'failed';
  children?: ReactNode;
}) {
  return (
    <li className="group/step relative grid grid-cols-[20px_minmax(0,1fr)] gap-x-3 pb-6 text-sm last:pb-0">
      <span
        aria-hidden
        className="absolute inset-y-0 start-[5px] top-3 w-px bg-border group-last/step:hidden"
      />
      <span
        aria-hidden
        className={`relative mt-1 size-[11px] rounded-full ${tone === 'next' ? 'border border-dashed border-foreground bg-background' : tone === 'failed' ? 'bg-destructive' : 'bg-foreground'}`}
      />
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="text-xs text-muted-foreground">{when}</p>
        <h3
          dir="auto"
          className={`font-medium wrap-anywhere ${tone === 'next' ? 'text-secondary-foreground' : ''}`}
        >
          {title}
        </h3>
        {children}
      </div>
    </li>
  );
}

/** What comes next: an answer, a start time, or the next look. */
function NextStep({ job, now }: { job: JobDetail; now: Date }) {
  if (!isLive(job) || job.state === 'stuck') return null;
  if (job.question)
    return (
      <Step tone="next" when="Now" title="Waiting for your answer">
        <p className="text-muted-foreground">The agent continues once you answer.</p>
      </Step>
    );
  if (job.startAt && job.runsStarted === 0)
    return (
      <Step tone="next" when={`Starts · ${whenText(job.startAt.at, now)}`} title="First look">
        <div className="text-muted-foreground">
          <JobStartWindow startAt={job.startAt} />
        </div>
      </Step>
    );
  if (job.state === 'running' || !job.timer) return null;
  return (
    <Step tone="next" when={`Next look · ${weekdayText(job.timer.at, now)}`} title="Looks again">
      <p dir="auto" className="text-muted-foreground wrap-anywhere">
        {job.timer.reason}
      </p>
    </Step>
  );
}

/** What happened, newest first: what comes next, then each run and what it did. */
function JobStory({
  job,
  queryKey,
  refresh,
  now,
}: {
  job: JobDetail;
  queryKey: readonly string[];
  refresh: () => Promise<void>;
  now: Date;
}) {
  const timing = jobTimingCopy(useSimple());
  const { tools, timeZone } = useJobWords();
  const runs = useInfiniteQuery({
    queryKey: [...queryKey, 'runs'],
    queryFn: ({ pageParam, signal }) =>
      api.jobRuns(job.id, { signal, ...(pageParam ? { cursor: pageParam } : {}) }),
    ...byCursor,
  });
  const actions = useInfiniteQuery({
    queryKey: [...queryKey, 'actions'],
    queryFn: ({ pageParam, signal }) =>
      api.jobActions(job.id, { signal, limit: 100, ...(pageParam ? { cursor: pageParam } : {}) }),
    ...byCursor,
  });
  const runRows = runs.data?.pages.flatMap(({ items }) => items) ?? [];
  const byRun = new Map<string, JobActionView[]>();
  for (const action of actions.data?.pages.flatMap(({ items }) => items) ?? [])
    byRun.set(action.runId, [action, ...(byRun.get(action.runId) ?? [])]);
  const ended = job.endedAt && job.startStatus !== 'missed_start' ? endedJobText(job, now) : null;
  // The last run's own ending already says how a finished job ended.
  const latest = runRows[0];
  const endedByRun =
    job.state === 'done' &&
    latest?.ending?.kind === 'finish' &&
    (!latest.settledState || latest.settledState === 'done');
  return (
    <section className="flex flex-col gap-4" aria-label="What happened">
      <h2 className="text-base font-semibold">What happened</h2>
      {runs.error ? (
        <QueryError
          error={runs.error}
          title="Couldn’t load job runs"
          retry={() => void runs.refetch()}
          retrying={runs.isFetching}
        />
      ) : null}
      {actions.error ? (
        <QueryError
          error={actions.error}
          title="Couldn’t load job actions"
          retry={() => void actions.refetch()}
          retrying={actions.isFetching}
        />
      ) : null}
      <ol aria-label="Runs" className="flex flex-col">
        <NextStep job={job} now={now} />
        {ended && job.endedAt && !endedByRun ? (
          <Step when={whenText(job.endedAt, now)} title={ended.when.split(' ')[0] ?? ''}>
            <p dir="auto" className="text-muted-foreground wrap-anywhere">
              {ended.reason}
            </p>
          </Step>
        ) : null}
        {runRows.map((run, index) => (
          <RunStep
            key={run.id}
            jobId={job.id}
            run={run}
            actions={byRun.get(run.id) ?? []}
            // The next look is said above for the latest run.
            next={index > 0 || !job.timer}
            sweep={!!job.focus}
            tools={tools}
            timeZone={timeZone}
            refresh={refresh}
            now={now}
          />
        ))}
      </ol>
      {runs.data && !runRows.length && !(job.startAt && isLive(job)) ? (
        <p className="text-sm text-muted-foreground">
          {job.startAt ? timing.neverRan : 'No runs yet. The first run starts soon.'}
        </p>
      ) : null}
      {runs.hasNextPage || actions.hasNextPage ? (
        <div>
          <Button
            touch
            disabled={runs.isFetchingNextPage || actions.isFetchingNextPage}
            onClick={() => {
              if (runs.hasNextPage) void runs.fetchNextPage();
              if (actions.hasNextPage) void actions.fetchNextPage();
            }}
          >
            {runs.hasNextPage ? 'Earlier runs' : 'Earlier actions'}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function RunStep({
  jobId,
  run,
  actions,
  next,
  sweep,
  tools,
  timeZone,
  refresh,
  now,
}: {
  jobId: string;
  run: JobRunView;
  actions: JobActionView[];
  next: boolean;
  sweep: boolean;
  tools: readonly { operation: string; label: string }[];
  timeZone?: string;
  refresh: () => Promise<void>;
  now: Date;
}) {
  const simple = useSimple();
  const ending = endingText(run);
  const bullets = [...didText(actions, tools, timeZone), ...(ending ? [ending] : [])];
  const wait = next && run.ending && run.ending.kind !== 'finish' ? run.ending.next : null;
  const operationalActions = actions.filter(
    (action) => action.status !== 'done' || action.whatsapp || action.call,
  );
  return (
    <Step
      when={whenText(run.claimedAt, now)}
      title={wokeText(run.woke, { sweep }) || `Run ${run.number}`}
      tone={run.state === 'failed' ? 'failed' : 'done'}
    >
      {run.logLine && (!simple || run.state === 'failed') ? (
        <p dir="auto" className="whitespace-pre-wrap text-muted-foreground wrap-anywhere">
          {run.logLine}
        </p>
      ) : null}
      {bullets.length ? (
        <ul className="flex list-disc flex-col ps-4.5 text-muted-foreground">
          {bullets.map((text) => (
            <li key={text} dir="auto" className="wrap-anywhere">
              {text}
            </li>
          ))}
        </ul>
      ) : null}
      {simple && operationalActions.length ? (
        <ul className="space-y-2">
          {operationalActions.map((action) => (
            <ToolStep
              key={action.id}
              jobId={jobId}
              action={action}
              tools={tools}
              refresh={refresh}
            />
          ))}
        </ul>
      ) : null}
      {!simple && (actions.length || wait) ? (
        <div className="pt-1">
          <Fold
            summary="What the agent did"
            // A send nobody can vouch for needs a decision, so it is never hidden.
            open={actions.some(
              ({ status, retryRequestHash }) => status === 'unknown' && !!retryRequestHash,
            )}
          >
            {actions.length ? (
              <ul aria-label={`What run ${run.number} did`} className="flex flex-col gap-2 pt-2">
                {actions.map((action) => (
                  <ToolStep
                    key={action.id}
                    jobId={jobId}
                    action={action}
                    tools={tools}
                    refresh={refresh}
                  />
                ))}
              </ul>
            ) : null}
            {wait ? (
              <p dir="auto" className="pt-2 text-muted-foreground wrap-anywhere">
                Then waited until {weekdayText(wait.at, now)}: {wait.reason}
              </p>
            ) : null}
          </Fold>
        </div>
      ) : null}
    </Step>
  );
}

function ToolStep({
  jobId,
  action,
  tools,
  refresh,
}: {
  jobId: string;
  action: JobActionView;
  tools: readonly { operation: string; label: string }[];
  refresh: () => Promise<void>;
}) {
  const call = callText(action);
  return (
    <li className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <span>{actionText(action, tools)}</span>
        {/* A call that was placed says how it went, not that placing it is done. */}
        {call ? (
          <span className="text-muted-foreground">{call}</span>
        ) : (
          <ActionStatus action={action} />
        )}
        {action.whatsapp && <WhatsAppDelivery delivery={action.whatsapp} />}
        {action.whatsapp?.eventId && (
          <Link className={linkClass} to="/e/$id" params={{ id: action.whatsapp.eventId }}>
            Open message
          </Link>
        )}
        {action.call?.eventId ? (
          <Link className={linkClass} to="/e/$id" params={{ id: action.call.eventId }}>
            Open call
          </Link>
        ) : null}
      </div>
      {action.status === 'failed' && actionErrorText(action.errorCode) ? (
        <p className="text-muted-foreground">{actionErrorText(action.errorCode)}</p>
      ) : null}
      {action.status === 'unknown' && action.retryRequestHash ? (
        <ActionRetry jobId={jobId} action={action} refresh={refresh} />
      ) : null}
    </li>
  );
}

const actionStatus = {
  pending: ['In progress', 'neutral'],
  done: ['Done', 'success'],
  failed: ['Not done', 'error'],
  unknown: ['Unknown: may have gone out', 'pending'],
} as const;

function ActionStatus({ action }: { action: JobActionView }) {
  const [label, tone] = actionStatus[action.status];
  return <Badge tone={tone}>{label}</Badge>;
}

function ActionRetry({
  jobId,
  action,
  refresh,
}: {
  jobId: string;
  action: JobActionView;
  refresh: () => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const description = useId();
  const [key] = useState(() => crypto.randomUUID());
  const retry = useMutation({
    mutationFn: (expectedRequestHash: string) =>
      api.retryJobAction(jobId, action.id, { expectedRequestHash, acknowledgeUnknown: true }, key),
    onSuccess: () => void refresh(),
  });
  return (
    <>
      <Button
        touch
        className="w-fit"
        disabled={retry.isPending || retry.isSuccess}
        onClick={() => dialog.current?.showModal()}
      >
        Review retry
      </Button>
      <dialog
        ref={dialog}
        aria-labelledby={title}
        aria-describedby={description}
        className="m-auto max-w-sm rounded-lg border border-border bg-popover p-4 text-foreground backdrop:bg-black/45 modal:overscroll-contain backdrop:overflow-hidden backdrop:overscroll-contain"
      >
        <h1 id={title} className="font-semibold">
          Authorize another attempt?
        </h1>
        <p id={description} className="my-3 text-sm">
          The first attempt may have reached the provider. Retrying could repeat it.
        </p>
        <form method="dialog" className="flex justify-end gap-2">
          <Button type="submit" variant="outline" autoFocus>
            Cancel
          </Button>
          <Button
            type="submit"
            onClick={() => {
              if (action.retryRequestHash) retry.mutate(action.retryRequestHash);
            }}
          >
            Authorize retry
          </Button>
        </form>
      </dialog>
      {retry.error ? (
        <Notice error>{retry.error.message}</Notice>
      ) : retry.isSuccess ? (
        <Notice>Retry authorized</Notice>
      ) : null}
    </>
  );
}
