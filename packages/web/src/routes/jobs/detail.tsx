import { msg, t as translate } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import type { JobActionView, JobDetail, JobQuestion, JobRunView } from '@retainer/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { ChevronDown, Ellipsis, type LucideIcon, Mail, User } from 'lucide-react';
import { type FormEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { isolate } from '../../locales/format.js';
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
import { channelIcons } from '../automations/channel.js';
import { OperationFailure } from '../automations/failure.js';
import { useAutomationChanges, useChangeLabel } from '../automations/manage.js';
import { useSimple } from '../developer.js';
import { WhatsAppDelivery } from '../events/whatsapp-delivery.js';
import { englishI18n } from '../records/words.js';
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
  jobErrorLabel,
  jobErrorText,
  lastRunText,
  planFocus,
  usageText,
  versionRows,
  weekdayText,
  whenText,
  wokeText,
} from './plain.js';
import { JobStartWindow, useJobTimingCopy } from './start-window.js';
import { isLive, JobStateBadge } from './state.js';

export function JobPage() {
  const { t } = useLingui();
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
      <Page title={t`Automation`} breadcrumbs={<AutomationBreadcrumbs current={t`Automation`} />}>
        {query.error ? (
          <QueryError
            error={query.error}
            title={t`Couldn’t load this`}
            retry={() => void query.refetch()}
            retrying={query.isFetching}
          />
        ) : (
          <Loading>
            <Trans>Loading…</Trans>
          </Loading>
        )}
      </Page>
    );
  return <JobContents key={jobId} job={query.data} queryKey={queryKey} />;
}

function JobContents({ job, queryKey }: { job: JobDetail; queryKey: readonly string[] }) {
  const changeLabel = useChangeLabel();
  const { t, i18n } = useLingui();
  const simple = useSimple();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: queryKey.slice(0, -1) });
  const reuse = useStartChat();
  const reschedule = useStartChat();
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
  const { timeZone } = useJobWords();
  const live = isLive(job);
  const timing = useJobTimingCopy();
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
  const removals = changes.controls.filter(({ action }) => ['archive', 'delete'].includes(action));
  const title = job.focus ? (job.focus.label ?? t`Untitled record`) : job.name;
  const { automationPlanId, focus } = job;
  const focusLabel = focus?.label;
  const stopLabel = notStarted
    ? timing.cancel
    : focus
      ? t`Stop for ${isolate(focus.label ?? t`this record`)}`
      : t`Stop this`;
  const since = weekdayText(job.startedAt, now, timeZone, i18n);
  const fact = !live
    ? missed
      ? null
      : endedJobText(job, now, timeZone, i18n).when
    : notStarted
      ? null
      : t`Since ${since}`;
  const error = control.error ?? reuse.error ?? reschedule.error;
  const hasMenu = canStop || canReuse || removals.length > 0;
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
          {!automationPlanId && focus ? (
            <span>
              <bdi>{job.name}</bdi>
            </span>
          ) : null}
          {fact ? <span>{fact}</span> : null}
          {focus ? (
            <Link className={linkClass} to="/r/$id" params={{ id: focus.id }}>
              {focusLabel ? (
                <Trans>
                  <bdi>{focusLabel}</bdi>’s record
                </Trans>
              ) : (
                t`Open record`
              )}
            </Link>
          ) : null}
        </StatusLine>
      }
      titleActions={
        <fieldset className="flex items-center justify-end gap-1">
          <legend className="sr-only">
            <Trans>Actions</Trans>
          </legend>
          {hasMenu ? (
            <Menu
              label={t`More actions`}
              align="end"
              trigger={
                <Button ref={menu} size="icon" variant="ghost" aria-label={t`More actions`} touch>
                  <Ellipsis size={18} aria-hidden />
                </Button>
              }
            >
              {canReuse ? (
                <MenuAction
                  disabled={reuse.isPending}
                  onSelect={() =>
                    reuse.mutate(
                      `Help me make my one-off job ${job.id} reusable. Read the automations guide and my job’s reuse context. Show me the generalized title and goal for approval before you prepare a shared draft.`,
                    )
                  }
                >
                  <Trans>Make reusable</Trans>
                </MenuAction>
              ) : null}
              {(canStop || removals.length > 0) && canReuse ? <MenuSeparator /> : null}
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
                  {changeLabel(option)}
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
            <Trans>The agent stops working on</Trans> {focus ? <bdi>{title}</bdi> : t`this`}
            <Trans>. Anything it already sent stays sent. You can’t undo this.</Trans>
          </p>
          <div className="flex justify-end gap-2">
            <Button touch autoFocus onClick={() => setStopping(false)}>
              <Trans>Cancel</Trans>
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
      {error ? <Notice error>{<OperationFailure error={error} />}</Notice> : null}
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
      {live && job.error ? (
        <Strip
          title={jobErrorLabel(job.error, i18n)}
          text={jobErrorText(job.error, job.state === 'running', now, timeZone, i18n)}
        >
          {job.actions.retry.ok ? (
            <Button
              touch
              variant="primary"
              disabled={control.isPending}
              onClick={() => control.mutate('retry')}
            >
              <Trans>Retry now</Trans>
            </Button>
          ) : null}
        </Strip>
      ) : null}
      {missed || canReschedule ? (
        <Strip
          title={missed ? t`It never started` : t`Cancelled before it started`}
          text={missed ? timing.missedExplanation : t`Schedule it again to review a new time.`}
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
      {live ? <NowAndNext job={job} now={now} /> : null}
      {canStop ? (
        <JobNote
          // Its own key: the sent note beside it is keyed by the same receipt.
          key={`note-${sent ?? 'first'}`}
          job={job}
          onSent={(receiptId) => {
            setSent(receiptId);
            void refresh();
          }}
        />
      ) : null}
      {sent ? (
        <SentNote key={`sent-${sent}`} job={job} receiptId={sent} onUndone={refresh} />
      ) : null}
      {!automationPlanId && job.description ? (
        <p dir="auto" className="max-w-[860px] text-[15px] leading-6 wrap-anywhere">
          {job.description}
        </p>
      ) : null}
      <JobStory job={job} queryKey={queryKey} refresh={refresh} now={now} />
      {!simple && !automationPlanId ? <OneOffHow job={job} /> : null}
      {changes.history}
      {!simple && (
        <p className="border-t border-border pt-4 text-sm text-muted-foreground">
          {usageText(job, now, timeZone, i18n)}
        </p>
      )}
    </Page>
  );
}

/** When the agent reads a note sent now. */
const noteTiming = (job: JobDetail) =>
  job.error && job.state !== 'running'
    ? job.error.code === 'job_authority_lost'
      ? msg`The agent reads it once access is back.`
      : job.error.code === 'job_version_refused'
        ? msg`The agent reads it once the change is approved.`
        : msg`The agent reads it on its next try, within 15 minutes.`
    : job.startAt && job.runsStarted === 0
      ? msg`The agent reads it when it starts.`
      : job.state === 'running'
        ? msg`The agent reads it as soon as its current run ends.`
        : msg`The agent reads it right away.`;

function JobNote({ job, onSent }: { job: JobDetail; onSent: (receiptId: string) => void }) {
  const { t, i18n } = useLingui();
  const id = useId();
  const [text, setText] = useState('');
  const request = useRef<{ text: string; key: string } | null>(null);
  const note = useMutation({
    mutationFn: ({ text, key }: { text: string; key: string }) =>
      api.deliverToJob(job.id, text, key),
    onSuccess: ({ receiptId }) => onSent(receiptId),
  });
  usePageShortcuts(
    note.isPending || !text.trim()
      ? undefined
      : { label: t`Automation`, entries: [[t`Send note`, SUBMIT_SHORTCUT]] },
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
    <form className="flex flex-col gap-2" onSubmit={submit}>
      <label className="text-sm font-medium" htmlFor={id}>
        {job.focus?.label ? (
          <Trans>
            Tell it something about <bdi>{job.focus.label}</bdi>
          </Trans>
        ) : (
          <Trans>Tell it something new</Trans>
        )}
      </label>
      <div className="flex items-end gap-2">
        <textarea
          id={id}
          dir="auto"
          rows={1}
          aria-describedby={`${id}-when`}
          placeholder={t`For example: offer only morning visits`}
          className="field-sizing-content max-h-40 min-h-9 min-w-0 flex-1 resize-none rounded-md border border-input bg-background px-3 py-1.5 text-base md:text-sm pointer-coarse:min-h-11"
          maxLength={4000}
          required
          disabled={note.isPending}
          value={text}
          onChange={(event) => setText(event.currentTarget.value)}
          onKeyDown={submitOnShortcut}
        />
        <Button
          touch
          type="submit"
          shortcut={SUBMIT_SHORTCUT}
          disabled={note.isPending || !text.trim()}
        >
          <Trans>Send</Trans>
        </Button>
      </div>
      <p id={`${id}-when`} className={text.trim() ? 'text-sm text-muted-foreground' : 'sr-only'}>
        {i18n._(noteTiming(job))}
      </p>
      {note.error ? <Notice error>{<OperationFailure error={note.error} />}</Notice> : null}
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
  const { t, i18n } = useLingui();
  const [timing] = useState(() => noteTiming(job));
  const undo = useMutation({
    mutationFn: () => api.withdrawJobNote(job.id, receiptId),
    onSuccess: onUndone,
  });
  if (undo.isSuccess)
    return (
      <DoneStrip>
        <Trans>Note taken back. The agent won’t read it.</Trans>
      </DoneStrip>
    );
  const read = undo.error instanceof RetainerApiError && undo.error.status === 409;
  return (
    <DoneStrip
      undo={
        read ? undefined : { run: () => undo.mutate(), pending: undo.isPending, error: undo.error }
      }
    >
      <Trans>Note sent.</Trans> {read ? t`The agent already read it.` : i18n._(timing)}
    </DoneStrip>
  );
}

/** A one-off job has no automation page, so how it works is said here. */
function OneOffHow({ job }: { job: JobDetail }) {
  const { t, i18n } = useLingui();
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
      summary={t`How it works`}
      onToggle={setOpen}
      className="max-w-[860px] text-sm font-medium text-foreground"
    >
      {version ? (
        <div className="flex flex-col gap-8 pt-4 font-normal">
          <VersionGroups
            rows={versionRows(
              version,
              {
                objects,
                tools,
                focus: focusWords(objects, planFocus(version, [], objects), i18n),
                member:
                  job.startedBy.type === 'user' ? (job.startedBy.name ?? undefined) : undefined,
              },
              i18n,
            )}
          />
          <PlanCode source={version.source} />
        </div>
      ) : plan.error ? (
        <p dir="auto" className="whitespace-pre-line pt-2 font-normal text-muted-foreground">
          {job.goal}
        </p>
      ) : (
        <Loading>
          <Trans>Loading how it works…</Trans>
        </Loading>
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
function unsettledText(run: JobRunView, i18n = englishI18n()) {
  if (run.state === 'leased') return translate(i18n)`Working on it now`;
  if (run.state === 'retry_due') return translate(i18n)`Failed once. It tries again soon.`;
  if (run.state === 'fenced') return translate(i18n)`Cut short when it was stopped or changed`;
  return translate(i18n)`This run failed`;
}

/** How a run ended, as a bullet; nothing when it just waits. */
function endingText(run: JobRunView, i18n = englishI18n()): string | null {
  const { ending } = run;
  if (!ending || run.state !== 'settled') return unsettledText(run, i18n);
  const last = lastRunText(run.finalReason, i18n) ?? '';
  if (run.settledState === 'stopped')
    return translate(i18n)`Stopped: its record matches the stop rule`;
  if (ending.kind === 'ask') return translate(i18n)`Asked: ${ending.question}${last}`;
  if (ending.kind === 'finish')
    return run.settledState && run.settledState !== 'done' && run.settledState !== 'expired'
      ? translate(i18n)`Meant to finish (${ending.outcome}), but news had arrived, so it runs again`
      : translate(i18n)`Finished: ${ending.outcome}${last}`;
  return last.trim() || null;
}

/** Where it stands and what it does next, before anything else. An error or a question says so above. */
function NowAndNext({ job, now }: { job: JobDetail; now: Date }) {
  const { t, i18n } = useLingui();
  const { timeZone } = useJobWords();
  if (job.error || job.question) return null;
  const starts = job.startAt && job.runsStarted === 0 ? job.startAt : null;
  const stands = job.standing ?? null;
  const next = starts
    ? { at: starts.at, reason: null }
    : job.state === 'running'
      ? null
      : job.timer;
  return (
    <section
      aria-label={t`Now and next`}
      className="grid gap-4 rounded-xl bg-muted px-5 py-4 text-sm sm:grid-cols-2 sm:gap-8"
    >
      <div className="min-w-0">
        <h2 className="text-xs font-medium text-muted-foreground">
          <Trans>Now</Trans>
        </h2>
        <p dir="auto" className="line-clamp-4 font-medium wrap-anywhere">
          {job.state === 'running' || starts || !stands
            ? starts
              ? t`Hasn’t started yet`
              : job.state === 'running'
                ? t`Working on it now`
                : t`Waits for news`
            : stands}
        </p>
      </div>
      <div className="min-w-0">
        <h2 className="text-xs font-medium text-muted-foreground">
          <Trans>Next step</Trans>
        </h2>
        {next ? (
          <>
            <p className="font-medium">{whenText(next.at, now, timeZone, i18n)}</p>
            {starts ? (
              <JobStartWindow startAt={starts} />
            ) : (
              <p dir="auto" className="line-clamp-4 text-muted-foreground wrap-anywhere">
                {next.reason}
              </p>
            )}
          </>
        ) : (
          <p className="font-medium">
            {job.state === 'running' ? t`After this one` : t`When there is news`}
          </p>
        )}
      </div>
    </section>
  );
}

/** One step of the story: its time, a mark for the channel it was in, what, and its details. */
function Step({
  at,
  timeZone,
  title,
  icon: Icon,
  failed,
  children,
}: {
  at: string;
  timeZone?: string;
  title: string;
  icon?: LucideIcon | undefined;
  failed?: boolean;
  children?: ReactNode;
}) {
  const time = new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  }).format(new Date(at));
  return (
    <li className="group/step relative grid grid-cols-[4.25rem_1.75rem_minmax(0,1fr)] gap-x-3 pb-6 text-sm last:pb-0">
      <time dateTime={at} className="pt-1 text-muted-foreground tabular-nums">
        {time}
      </time>
      <span aria-hidden className="flex flex-col items-center gap-1">
        {Icon ? (
          <span
            className={`flex size-7 shrink-0 items-center justify-center rounded-full border ${failed ? 'border-destructive text-destructive' : 'border-border text-muted-foreground'}`}
          >
            <Icon size={14} />
          </span>
        ) : (
          <span className="flex size-7 shrink-0 items-center justify-center">
            <span
              className={`size-1.5 rounded-full ${failed ? 'bg-destructive' : 'bg-muted-foreground'}`}
            />
          </span>
        )}
        <span className="absolute top-8 bottom-1 w-px bg-border group-last/step:hidden" />
      </span>
      <div className="flex min-w-0 flex-col gap-0.5 pt-1">
        <h4 dir="auto" className="font-medium wrap-anywhere">
          {title}
        </h4>
        {children}
      </div>
    </li>
  );
}

/** The channel a run was in: what it sent, or else what came in and woke it. */
function runIcon(run: JobRunView, actions: readonly JobActionView[]): LucideIcon | undefined {
  const contact = actions.find((action) => action.effectClass === 'send');
  if (contact)
    return contact.call ? channelIcons.phone : contact.whatsapp ? channelIcons.whatsapp : Mail;
  const woke = new Set(run.woke.map(({ kind }) => kind));
  if (woke.has('call')) return channelIcons.phone;
  if (woke.has('whatsapp_failure')) return channelIcons.whatsapp;
  if (woke.has('reply')) return Mail;
  if (
    woke.has('answer') ||
    woke.has('note') ||
    run.woke.some(({ source }) => source === 'manual_start')
  )
    return User;
  return undefined;
}

/** What happened, newest first and by day: each run and what it did. */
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
  const { t, i18n } = useLingui();
  const timing = useJobTimingCopy();
  const simple = useSimple();
  const [every, setEvery] = useState(false);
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
  const ended =
    job.endedAt && job.startStatus !== 'missed_start'
      ? endedJobText(job, now, timeZone, i18n)
      : null;
  // The last run's own ending already says how a finished job ended.
  const latest = runRows[0];
  const endedByRun =
    job.state === 'done' &&
    latest?.ending?.kind === 'finish' &&
    (!latest.settledState || latest.settledState === 'done');
  const rows: { at: string; run?: JobRunView }[] = [
    ...(ended && job.endedAt && !endedByRun ? [{ at: job.endedAt }] : []),
    ...runRows.map((run) => ({ at: run.claimedAt, run })),
  ];
  const days: { day: string; rows: typeof rows }[] = [];
  for (const row of rows) {
    const day = weekdayText(row.at, now, timeZone, i18n);
    const last = days.at(-1);
    if (last?.day === day) last.rows.push(row);
    else days.push({ day, rows: [row] });
  }
  return (
    <section className="flex flex-col gap-4" aria-label={t`What happened`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold">
          <Trans>What happened</Trans>
        </h2>
        {!simple && runRows.length ? (
          <button
            type="button"
            aria-pressed={every}
            className={`text-sm ${linkClass}`}
            onClick={() => setEvery(!every)}
          >
            {every ? t`Show less` : t`Show every step`}
          </button>
        ) : null}
      </div>
      {runs.error ? (
        <QueryError
          error={runs.error}
          title={t`Couldn’t load what happened`}
          retry={() => void runs.refetch()}
          retrying={runs.isFetching}
        />
      ) : null}
      {actions.error ? (
        <QueryError
          error={actions.error}
          title={t`Couldn’t load what it did`}
          retry={() => void actions.refetch()}
          retrying={actions.isFetching}
        />
      ) : null}
      {days.map(({ day, rows }) => (
        <section key={day} aria-label={day} className="flex flex-col gap-2">
          <h3 className="text-xs font-medium text-muted-foreground">{day}</h3>
          <ol className="flex flex-col">
            {rows.map((row) =>
              row.run ? (
                <RunStep
                  key={row.run.id}
                  jobId={job.id}
                  run={row.run}
                  actions={byRun.get(row.run.id) ?? []}
                  // The next look is said above for the latest run.
                  next={row.run !== latest || !job.timer}
                  sweep={!!job.focus}
                  every={every}
                  tools={tools}
                  timeZone={timeZone}
                  refresh={refresh}
                  now={now}
                />
              ) : (
                <Step key="ended" at={row.at} timeZone={timeZone} title={ended?.verb ?? ''}>
                  <p dir="auto" className="text-muted-foreground wrap-anywhere">
                    {ended?.reason}
                  </p>
                </Step>
              ),
            )}
          </ol>
        </section>
      ))}
      {runs.data && !runRows.length && !(job.startAt && isLive(job)) ? (
        <p className="text-sm text-muted-foreground">
          {job.startAt ? timing.neverRan : t`Nothing yet. It starts soon.`}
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
            {runs.hasNextPage ? t`Show earlier` : t`Earlier actions`}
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
  every,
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
  /** Show each thing it did, and why it waited. */
  every: boolean;
  tools: readonly { operation: string; label: string }[];
  timeZone?: string;
  refresh: () => Promise<void>;
  now: Date;
}) {
  const { t, i18n } = useLingui();
  const simple = useSimple();
  const ending = endingText(run, i18n);
  const bullets = [...didText(actions, tools, timeZone, i18n), ...(ending ? [ending] : [])];
  const wait = next && run.ending && run.ending.kind !== 'finish' ? run.ending.next : null;
  // What can be opened, and what needs a decision, is never hidden.
  const steps = actions
    .filter((action) => every || action.status !== 'done' || action.whatsapp || action.call)
    .map((action) => (
      <ToolStep key={action.id} jobId={jobId} action={action} tools={tools} refresh={refresh} />
    ));
  return (
    <Step
      at={run.claimedAt}
      timeZone={timeZone}
      title={wokeText(run.woke, { sweep }, i18n) || t`Run ${run.number}`}
      icon={runIcon(run, actions)}
      failed={run.state === 'failed'}
    >
      {run.logLine && (!simple || run.state === 'failed') ? (
        <p dir="auto" className="whitespace-pre-wrap wrap-anywhere">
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
      {steps.length ? (
        <ul aria-label={t`What run ${run.number} did`} className="flex flex-col gap-2 pt-1">
          {steps}
        </ul>
      ) : null}
      {every && wait ? (
        <p dir="auto" className="text-muted-foreground wrap-anywhere">
          <Trans>Then waited until</Trans> {weekdayText(wait.at, now, timeZone, i18n)}:{' '}
          {wait.reason}
        </p>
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
  const { i18n } = useLingui();
  const call = callText(action, i18n);
  return (
    <li className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <span>{actionText(action, tools, i18n)}</span>
        {/* A call that was placed says how it went, not that placing it is done. */}
        {call ? (
          <span className="text-muted-foreground">{call}</span>
        ) : (
          <ActionStatus action={action} />
        )}
        {action.whatsapp && <WhatsAppDelivery delivery={action.whatsapp} />}
        {action.whatsapp?.eventId && (
          <Link className={linkClass} to="/e/$id" params={{ id: action.whatsapp.eventId }}>
            <Trans>Open message</Trans>
          </Link>
        )}
        {action.call?.eventId ? (
          <Link className={linkClass} to="/e/$id" params={{ id: action.call.eventId }}>
            <Trans>Open call</Trans>
          </Link>
        ) : null}
      </div>
      {action.status === 'failed' && actionErrorText(action.errorCode, i18n) ? (
        <p className="text-muted-foreground">{actionErrorText(action.errorCode, i18n)}</p>
      ) : null}
      {action.status === 'unknown' && action.retryRequestHash ? (
        <ActionRetry jobId={jobId} action={action} refresh={refresh} />
      ) : null}
    </li>
  );
}

const actionStatus = {
  pending: [msg`In progress`, 'neutral'],
  done: [msg`Done`, 'success'],
  failed: [msg`Not done`, 'error'],
  unknown: [msg`Unknown: may have gone out`, 'pending'],
} as const;

function ActionStatus({ action }: { action: JobActionView }) {
  const { i18n } = useLingui();
  const [label, tone] = actionStatus[action.status];
  return <Badge tone={tone}>{i18n._(label)}</Badge>;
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
        <Trans>Review retry</Trans>
      </Button>
      <dialog
        ref={dialog}
        aria-labelledby={title}
        aria-describedby={description}
        className="m-auto max-w-sm rounded-lg border border-border bg-popover p-4 text-foreground backdrop:bg-black/45 modal:overscroll-contain backdrop:overflow-hidden backdrop:overscroll-contain"
      >
        <h1 id={title} className="font-semibold">
          <Trans>Authorize another attempt?</Trans>
        </h1>
        <p id={description} className="my-3 text-sm">
          <Trans>The first attempt may have reached the provider. Retrying could repeat it.</Trans>
        </p>
        <form method="dialog" className="flex justify-end gap-2">
          <Button type="submit" variant="outline" autoFocus>
            <Trans>Cancel</Trans>
          </Button>
          <Button
            type="submit"
            onClick={() => {
              if (action.retryRequestHash) retry.mutate(action.retryRequestHash);
            }}
          >
            <Trans>Authorize retry</Trans>
          </Button>
        </form>
      </dialog>
      {retry.error ? (
        <Notice error>{<OperationFailure error={retry.error} />}</Notice>
      ) : retry.isSuccess ? (
        <Notice>
          <Trans>Retry authorized</Trans>
        </Notice>
      ) : null}
    </>
  );
}
