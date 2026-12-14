import type { JobActionView, JobDetail, JobRunView } from '@retainer/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { CircleAlert, Flag, Play, Sparkles } from 'lucide-react';
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import {
  Badge,
  Button,
  Loading,
  Notice,
  Page,
  RecordLink,
  Stack,
  Timeline,
  TimelineItem,
} from '../../ui/index.js';
import { SUBMIT_SHORTCUT, submitOnShortcut } from '../../ui/keyboard.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { useStartChat } from '../agent/use-start-chat.js';
import { AutomationManagement } from '../automations/manage.js';
import { AutomationLink } from '../automations/page.js';
import { WhatsAppDelivery } from '../events/whatsapp-delivery.js';
import { AgentQuestionCard } from '../review/agent-question.js';
import { byCursor, QueryError } from '../state.js';
import { JobAccess } from './approval.js';
import { jobsKey, useJobWords } from './model.js';
import {
  actionErrorText,
  actionText,
  callText,
  lastRunText,
  stateReasonText,
  wokeText,
} from './plain.js';
import { JobStartWindow, jobTimingCopy } from './start-window.js';
import { isLive, JobStateBadge } from './state.js';

const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function JobTime({ value }: { value: string }) {
  return <time dateTime={value}>{date.format(new Date(value))}</time>;
}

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
  const { session } = useWorkspace();
  const [noteOpen, setNoteOpen] = useState(false);
  const reuse = useStartChat();
  const reschedule = useStartChat();
  const canReuse = job.canMakeReusable && session.agentAvailable;
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: queryKey.slice(0, -1) });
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
  const live = isLive(job);
  const timing = jobTimingCopy();
  const missed = job.startStatus === 'missed_start';
  const canReschedule =
    job.canManageSchedule &&
    job.runsStarted === 0 &&
    (missed || job.stateReason === 'person_stopped') &&
    session.agentAvailable;
  const canAcknowledge = job.canManageSchedule && missed && !job.missedStartAcknowledgedAt;
  const { tools } = useJobWords();
  const noun = job.limits.maxSends > 0 ? 'send' : null;
  const liveControls =
    job.canControl && live ? (
      <div className="flex flex-wrap gap-2">
        {job.state === 'stuck' ? (
          <Button
            touch
            variant="primary"
            disabled={control.isPending}
            onClick={() => control.mutate('retry')}
          >
            Retry job
          </Button>
        ) : null}
        <Button
          touch
          variant="outline"
          disabled={control.isPending}
          onClick={() => control.mutate('stop')}
        >
          {job.startAt && job.runsStarted === 0 ? timing.cancel : 'Stop this job'}
        </Button>
      </div>
    ) : null;
  const scheduleControls =
    canReschedule || canAcknowledge ? (
      <div className="flex flex-wrap gap-2">
        {canReschedule && (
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
        )}
        {canAcknowledge && (
          <Button
            touch
            variant="outline"
            disabled={control.isPending}
            onClick={() => control.mutate('acknowledge')}
          >
            {timing.acknowledge}
          </Button>
        )}
      </div>
    ) : null;
  return (
    <Page
      breadcrumbs={
        <AutomationBreadcrumbs
          planId={job.automationPlanId}
          planName={job.name}
          current={job.focus?.label ?? 'Job'}
        />
      }
      title={job.focus ? (job.focus.label ?? 'Untitled record') : job.name}
      {...(job.description ? { description: job.description } : {})}
      actions={job.startAt ? undefined : liveControls}
    >
      <Stack>
        <AutomationManagement
          target={{ kind: 'job', id: job.id }}
          actions={['archive', 'delete']}
          resourceRevision={job.endedAt}
        />
        {(control.error || reuse.error || reschedule.error) && (
          <Notice error>{(control.error ?? reuse.error ?? reschedule.error)?.message}</Notice>
        )}
        <dl className="grid rounded-xl border border-border p-4 gap-x-4 gap-y-2 text-sm grid-cols-[max-content_minmax(0,1fr)] [&>dt]:text-muted-foreground [&>dd]:min-w-0">
          <dt className="font-medium">Status</dt>
          <dd className="space-y-1">
            <JobStateBadge {...job} />
            {missed ? (
              <p>{timing.missedExplanation}</p>
            ) : stateReasonText(job) ? (
              <p className="break-words">{stateReasonText(job)}</p>
            ) : null}
          </dd>
          {job.startAt && (
            <>
              <dt className="font-medium">{timing.timing}</dt>
              <dd>
                <JobStartWindow startAt={job.startAt} />
              </dd>
            </>
          )}
          {live && job.state !== 'stuck' && job.timer ? (
            <>
              <dt className="font-medium">Next look</dt>
              <dd className="break-words">
                <JobTime value={job.timer.at} /> · {job.timer.reason}
              </dd>
            </>
          ) : null}
          {job.voiceId && (
            <>
              <dt className="font-medium">Voice</dt>
              <dd>
                <AutomationLink
                  target={{ kind: 'voice_agent', id: job.voiceId }}
                  className="inline-flex items-center underline pointer-coarse:min-h-11"
                >
                  Voice settings
                </AutomationLink>
              </dd>
            </>
          )}
          {job.outcome ? (
            <>
              <dt className="font-medium">Outcome</dt>
              <dd className="break-words">{job.outcome}</dd>
            </>
          ) : null}
          {job.focus ? (
            <>
              <dt className="font-medium">Record</dt>
              <dd className="min-w-0">
                <RecordLink id={job.focus.id}>{job.focus.label ?? 'Untitled record'}</RecordLink>
              </dd>
            </>
          ) : null}
          <dt className="font-medium">{job.startAt ? timing.requested : 'Started'}</dt>
          <dd>
            <JobTime value={job.startedAt} />
          </dd>
          <dt className="font-medium">Usage</dt>
          <dd>
            {job.runsStarted} of {job.limits.maxRuns} runs
            {noun
              ? `, ${job.sendCount} of ${job.limits.maxSends} ${job.calls ? 'messages or calls' : 'messages'}`
              : ''}
          </dd>
        </dl>
        {job.startAt && (liveControls ?? scheduleControls)}
        {canReuse && (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Create a shared automation from this one-time job.
            </p>
            <Button
              touch
              disabled={reuse.isPending}
              onClick={() =>
                reuse.mutate(
                  `Help me make my one-off job ${job.id} reusable. Read the automations guide and my job’s reuse context. Show me the generalized title and goal for approval before you prepare a shared draft.`,
                )
              }
            >
              <Sparkles size={15} aria-hidden />
              {reuse.isPending ? 'Opening chat…' : 'Make reusable'}
            </Button>
          </div>
        )}

        <details className="text-sm">
          <summary className="w-fit cursor-pointer font-medium pointer-coarse:min-h-11">
            What this job does
          </summary>
          <dl className="mt-2 grid gap-x-4 gap-y-2 sm:grid-cols-[max-content_minmax(0,1fr)]">
            <dt className="font-medium">Instructions</dt>
            <dd dir="auto" className="whitespace-pre-wrap break-words">
              {job.goal}
            </dd>
            <dt className="font-medium">Finished when</dt>
            <dd className="break-words">{job.completionCriteria}</dd>
            <dt className="font-medium">Access</dt>
            <dd className="min-w-0 break-words">
              <JobAccess access={job.access} />
            </dd>
          </dl>
        </details>
        {job.question && (
          <AgentQuestionCard
            key={job.question.id}
            inline
            item={job.question}
            writable={canMutate(session)}
            onAnswered={() => {
              void refresh();
              void client.invalidateQueries({ queryKey: [session.workspace.id, 'review'] });
            }}
          />
        )}
        {job.canControl && live ? (
          <details className="text-sm" onToggle={(event) => setNoteOpen(event.currentTarget.open)}>
            <summary className="cursor-pointer font-medium pointer-coarse:min-h-11">
              Send a note to this job
            </summary>
            <JobNote jobId={job.id} expanded={noteOpen} onSent={refresh} />
          </details>
        ) : null}
        <JobStory job={job} queryKey={queryKey} refresh={refresh} tools={tools} />
      </Stack>
    </Page>
  );
}

function JobNote({
  jobId,
  expanded,
  onSent,
}: {
  jobId: string;
  expanded: boolean;
  onSent: () => Promise<void>;
}) {
  const id = useId();
  const [text, setText] = useState('');
  const request = useRef<{ text: string; key: string } | null>(null);
  const note = useMutation({
    mutationFn: ({ text, key }: { text: string; key: string }) =>
      api.deliverToJob(jobId, text, key),
    onSuccess: () => {
      request.current = null;
      setText('');
      void onSent();
    },
  });
  usePageShortcuts(
    !expanded || note.isPending
      ? undefined
      : { label: 'Job', entries: [['Send note', SUBMIT_SHORTCUT]] },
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
    <form className="grid gap-2" onSubmit={submit}>
      <label className="text-sm font-medium" htmlFor={id}>
        Tell the job something new
      </label>
      <textarea
        id={id}
        className="min-h-20 rounded-md border border-border bg-background p-2 text-sm"
        maxLength={4000}
        required
        disabled={note.isPending}
        value={text}
        onChange={(event) => setText(event.currentTarget.value)}
        onKeyDown={submitOnShortcut}
      />
      <Button
        touch
        variant="primary"
        type="submit"
        className="w-fit"
        shortcut={SUBMIT_SHORTCUT}
        tooltipSide="right"
        disabled={note.isPending || !text.trim()}
      >
        Send note
      </Button>
      {note.error ? (
        <Notice error>{note.error.message}</Notice>
      ) : note.isSuccess ? (
        <Notice>Note sent</Notice>
      ) : null}
    </form>
  );
}

/** Why a run failed, in words. */
function failureText(run: JobRunView) {
  if (run.state === 'leased') return 'Running now';
  if (run.state === 'retry_due') return 'Failed once. It tries again soon.';
  if (run.state === 'fenced') return 'Cut short when the job was stopped or changed';
  if (run.state === 'failed') return 'This run failed';
  return null;
}

/** How a run ended, in words, with the next look and its reason. */
function RunEnding({ run }: { run: JobRunView }) {
  const ending = run.ending;
  const last = lastRunText(run.finalReason);
  if (!ending || run.state !== 'settled') {
    const failed = failureText(run);
    return failed ? <p className="text-muted-foreground">{failed}</p> : null;
  }
  if (run.settledState === 'stopped')
    return (
      <p className="break-words">
        <span className="font-medium">Stopped:</span> its record matches the plan’s stop rule.
      </p>
    );
  if (ending.kind === 'finish')
    return run.settledState && run.settledState !== 'done' && run.settledState !== 'expired' ? (
      <p className="break-words">
        <span className="font-medium">Meant to finish</span> ({ending.outcome}), but news had
        arrived, so it runs again.
      </p>
    ) : (
      <p className="break-words">
        <span className="font-medium">Finished:</span> {ending.outcome}
        {last}
      </p>
    );
  const next = ending.next ? (
    <>
      {' '}
      Next look <JobTime value={ending.next.at} />: {ending.next.reason}
    </>
  ) : ending.kind === 'ask' ? (
    ' It waits for the answer and checks back later.'
  ) : (
    ' It waits for news.'
  );
  if (ending.kind === 'ask')
    return (
      <p className="break-words">
        <span className="font-medium">Asked a person:</span> {ending.question}
        {next}
        {last}
      </p>
    );
  return (
    <p className="break-words">
      <span className="font-medium">Waits.</span>
      {next}
      {last}
    </p>
  );
}

/** One record's story: each run with what woke it, what it did, and how it ended. */
function JobStory({
  job,
  queryKey,
  refresh,
  tools,
}: {
  job: JobDetail;
  queryKey: readonly string[];
  refresh: () => Promise<void>;
  tools: readonly { operation: string; label: string }[];
}) {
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
  const sweep = !!job.focus;
  return (
    <section className="space-y-3" aria-label="Story">
      <h2 className="font-semibold">Story</h2>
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
      {runs.data && !runRows.length ? (
        <p className="text-sm text-muted-foreground">
          {job.startAt
            ? isLive(job)
              ? jobTimingCopy().noRunsYet
              : jobTimingCopy().neverRan
            : 'No runs yet. The first run starts soon.'}
        </p>
      ) : null}
      <Timeline label="Runs">
        {runRows.map((run) => {
          const done = byRun.get(run.id) ?? [];
          return (
            <TimelineItem
              key={run.id}
              icon={
                run.state === 'failed' ? CircleAlert : run.ending?.kind === 'finish' ? Flag : Play
              }
              tone={run.state === 'failed' ? 'error' : 'neutral'}
            >
              <p>
                <span className="font-medium">Run {run.number}</span>
                {' · '}
                <JobTime value={run.claimedAt} />
              </p>
              <p className="text-muted-foreground">{wokeText(run.woke, { sweep })}</p>
              {done.length ? (
                <ul aria-label={`What run ${run.number} did`} className="space-y-1">
                  {done.map((action) => (
                    <li key={action.id} className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span>{actionText(action, tools)}</span>
                        {/* A call that was placed says how it went, not that placing it is done. */}
                        {callText(action) ? (
                          <span className="text-muted-foreground">{callText(action)}</span>
                        ) : (
                          <ActionStatus action={action} />
                        )}
                        {action.whatsapp && <WhatsAppDelivery delivery={action.whatsapp} />}
                        {action.whatsapp?.eventId && (
                          <Link
                            className="inline-flex min-h-6 items-center underline"
                            to="/e/$id"
                            params={{ id: action.whatsapp.eventId }}
                          >
                            Open message
                          </Link>
                        )}
                        {action.call?.eventId ? (
                          <Link
                            className="underline"
                            to="/e/$id"
                            params={{ id: action.call.eventId }}
                          >
                            Open call
                          </Link>
                        ) : null}
                      </div>
                      {action.status === 'failed' && actionErrorText(action.errorCode) ? (
                        <p className="text-muted-foreground">{actionErrorText(action.errorCode)}</p>
                      ) : null}
                      {action.status === 'unknown' && action.retryRequestHash ? (
                        <ActionRetry jobId={job.id} action={action} refresh={refresh} />
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
              {run.logLine ? (
                <p dir="auto" className="whitespace-pre-wrap break-words text-muted-foreground">
                  {run.logLine}
                </p>
              ) : null}
              <RunEnding run={run} />
            </TimelineItem>
          );
        })}
      </Timeline>
      {runs.hasNextPage || actions.hasNextPage ? (
        <Button
          disabled={runs.isFetchingNextPage || actions.isFetchingNextPage}
          onClick={() => {
            if (runs.hasNextPage) void runs.fetchNextPage();
            if (actions.hasNextPage) void actions.fetchNextPage();
          }}
        >
          {runs.hasNextPage ? 'Earlier runs' : 'Earlier actions'}
        </Button>
      ) : null}
    </section>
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
