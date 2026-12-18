import type {
  JobPlanDetail,
  JobPlanStats,
  JobPlanVersion,
  JobSweep,
  JobView,
} from '@retainer/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import { ListChecks } from 'lucide-react';
import { type ReactNode, useId, useLayoutEffect, useRef, useState } from 'react';
import { TimeZoneLine } from '../../accounts/time-zone.js';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Entry, EntryList, EntryText, RelativeTime } from '../../ui/entry.js';
import { Badge, Button, Notice, Page, Tabs } from '../../ui/index.js';
import { EditWithAgent } from '../agent/automation.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { ChatThread } from '../agent/chat.js';
import { automationCopy } from '../automations/copy.js';
import { AutomationManagement } from '../automations/manage.js';
import { AutomationLink } from '../automations/page.js';
import { AutomationSetup } from '../automations/setup.js';
import { byCursor, QueryError } from '../state.js';
import { jobsKey, notAllowed, useJobWords } from './model.js';
import {
  blockedText,
  calendarText,
  continuesText,
  count,
  countOf,
  endedJobText,
  type FocusWords,
  focusWords,
  inputQuestions,
  liveJobText,
  messageLines,
  perJobLimitsText,
  planFacts,
  planFocus,
  recordsText,
  sendNoun,
  stopEarlyText,
  triggerText,
  versionChangeText,
  versionLine,
} from './plain.js';
import { usePlanControls } from './plan-controls.js';
import { JobPreview } from './preview.js';
import { endedTotal, liveTotal, PlanStatusBadge } from './state.js';
import { TriggerMatches, useDisableTrigger } from './triggers.js';

export type PlanTab = 'people' | 'how';

/**
 * One automation: its status and facts, what needs a decision, then its
 * records (in progress and ended) and how it works. Every sentence is made
 * from the plan's data (plain.ts).
 */
export function PlanOverview({
  plan,
  active,
  tab,
  show,
  readError,
}: {
  plan: JobPlanDetail;
  active: JobPlanVersion;
  tab: PlanTab;
  show: 'live' | 'ended';
  /** A failed refresh, said over the last plan read so it isn't taken as current. */
  readError?: ReactNode;
}) {
  const { session, accounts } = useWorkspace();
  const client = useQueryClient();
  const navigate = useNavigate();
  const { objects, tools } = useJobWords();
  const key = [...jobsKey(session.workspace.id), 'plan', plan.id];
  const stats = useQuery({
    queryKey: [...key, 'stats'],
    queryFn: ({ signal }) => api.jobPlanStats(plan.id, signal),
    retry: false,
  });
  const [dryRun, setDryRun] = useState(false);
  const initialChat = useLocation({ select: (location) => location.state.automationChatId });
  const [chatId, setChatId] = useState(initialChat);
  const edit = useMutation({
    mutationFn: () => api.automationChat(plan.id),
    onSuccess: (chat) => setChatId(chat.id),
  });
  const detail = useQuery({
    queryKey: [session.workspace.id, 'automations', 'plan', plan.id, active.id, plan.status],
    queryFn: ({ signal }) => api.getAutomation({ kind: 'plan', id: plan.id }, { signal }),
    enabled: !!accounts,
  });
  const recent = detail.data?.recentChange;
  const undo = useMutation({
    mutationFn: (requestId: string) => api.undoAutomationChange(requestId),
    onSuccess: () => client.invalidateQueries({ queryKey: [session.workspace.id] }),
  });
  const shared = plan.kind === 'shared';
  const focus = focusWords(objects, planFocus(active, plan.triggers, objects));
  const noun = sendNoun(active.grantCeiling);
  const live = stats.data ? liveTotal(stats.data) : 0;
  const now = new Date();
  const versions = [...plan.versions].sort((a, b) => b.number - a.number);
  const previous = versions.find((v) => v.number < active.number && v.approvedAt && !v.withdrawnAt);
  // Only the newest waiting version can be published: an older one was refined since, and one
  // still being checked or found invalid has nothing to approve yet.
  const newest = versions.find((v) => v.number > active.number && !v.withdrawnAt && !v.approvedAt);
  const draft =
    plan.status !== 'archived' && newest?.validation.status === 'valid' ? newest : undefined;
  const toVersion = (id: string) =>
    void navigate({
      to: '/jobs/plans/$planId',
      params: { planId: plan.id },
      search: { version: id },
    });
  const canPreview =
    active.validation.status === 'valid' &&
    plan.status !== 'archived' &&
    canMutate(session) &&
    (plan.kind !== 'one_off' || plan.canEdit);
  const { controls, feedback } = usePlanControls({
    plan,
    live,
    focus,
    onDryRun: canPreview ? () => setDryRun(true) : undefined,
    onPastVersions: previous ? () => toVersion(previous.id) : undefined,
  });
  const canAskAgent =
    shared && plan.canEdit && plan.status !== 'archived' && session.agentAvailable;
  const fixWithAgent = () => (
    <Button variant="primary" touch disabled={edit.isPending} onClick={() => edit.mutate()}>
      {edit.isPending ? 'Opening chat…' : 'Fix with agent'}
    </Button>
  );
  const how = (
    <PlanHow
      plan={plan}
      version={active}
      focus={focus}
      tools={tools}
      objects={objects}
      previous={previous}
      now={now}
    />
  );
  const facts = planFacts({ status: plan.status, stats: stats.data, noun, focus, now });
  const blocked = plan.triggers.filter(({ status }) => status === 'blocked');
  const setTab = (next: PlanTab) =>
    void navigate({
      to: '/jobs/plans/$planId',
      params: { planId: plan.id },
      search: (prev: Record<string, unknown>) => ({
        ...prev,
        tab: next === 'how' ? 'how' : undefined,
      }),
      replace: true,
      resetScroll: false,
    });

  return (
    <div className="flex min-w-0">
      <div className="min-w-0 flex-1">
        <Page
          breadcrumbs={<AutomationBreadcrumbs current={plan.name ?? active.name} />}
          title={active.name}
          description={
            <span className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1 text-muted-foreground">
              <PlanStatusBadge plan={plan} />
              {facts.map((fact) => (
                <span key={fact}>{fact}</span>
              ))}
            </span>
          }
          titleActions={controls}
          actions={
            canAskAgent ? (
              <EditWithAgent pending={edit.isPending} onEdit={() => edit.mutate()} />
            ) : null
          }
        >
          {recent && (
            <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
              Changed by {recent.actor.name ?? recent.actor.id} · <RelativeTime at={recent.at} />{' '}
              {recent.note && ` · ${recent.note}`}{' '}
              {recent.canUndo && (
                <Button
                  size="small"
                  touch
                  onClick={() => undo.mutate(recent.requestId)}
                  disabled={undo.isPending}
                >
                  Undo
                </Button>
              )}
            </p>
          )}
          {undo.error && <Notice error>{undo.error.message}</Notice>}
          {!recent && active.note && <p className="text-sm text-muted-foreground">{active.note}</p>}
          {readError}
          {edit.error ? <Notice error>{edit.error.message}</Notice> : null}
          {feedback}
          {plan.operatorPauses?.map((pause) => (
            <Notice key={pause.at} announce={false}>
              Operator paused this plan on {new Date(pause.at).toLocaleString()}. {pause.reason}
            </Notice>
          ))}
          {plan.status === 'paused' && plan.heldInboundCalls ? (
            <Notice announce={false}>{automationCopy().heldCalls(plan.heldInboundCalls)}</Notice>
          ) : null}
          {plan.status === 'paused' && plan.pausedReason === 'failures' ? (
            <Strip
              title="Five runs failed, so it paused itself"
              text={
                canAskAgent
                  ? 'The agent can find the cause and fix the plan. Then resume.'
                  : 'Ask an editor to fix the plan, then resume.'
              }
            >
              {canAskAgent ? fixWithAgent() : null}
            </Strip>
          ) : null}
          {blocked.length ? (
            <Strip
              title={
                blocked.length === 1
                  ? 'A start rule is blocked'
                  : `${blocked.length} start rules are blocked`
              }
              text={blockedText(blocked[0]?.blockedCode)}
            >
              {canAskAgent && !(plan.status === 'paused' && plan.pausedReason === 'failures')
                ? fixWithAgent()
                : null}
            </Strip>
          ) : null}
          {draft ? (
            <Strip
              title="Changes to approve"
              text={versionChangeText(active, draft, { noun, focus, live })}
            >
              {detail.data?.setupRequestId ? (
                <Link
                  className={stripLink}
                  to="/automations/decide/$requestId"
                  params={{ requestId: detail.data.setupRequestId }}
                >
                  Apply changes
                </Link>
              ) : draft.reviewDraftId ? (
                <Link
                  className={stripLink}
                  to="/jobs/drafts/$draftId"
                  params={{ draftId: draft.reviewDraftId }}
                >
                  Review changes
                </Link>
              ) : (
                <Link
                  className={stripLink}
                  to="/jobs/plans/$planId"
                  params={{ planId: plan.id }}
                  search={{ version: draft.id }}
                >
                  Review changes
                </Link>
              )}
            </Strip>
          ) : null}
          {dryRun ? (
            <JobPreview key={active.id} version={active} onClose={() => setDryRun(false)} />
          ) : null}
          {stats.error && !notAllowed(stats.error) ? (
            <QueryError
              error={stats.error}
              title="Couldn’t load the counts"
              retry={() => void stats.refetch()}
              retrying={stats.isFetching}
            />
          ) : null}
          {shared ? (
            <div className="flex flex-col gap-4">
              <Tabs
                label="Show"
                value={tab}
                onChange={(next) => setTab(next === 'how' ? 'how' : 'people')}
                items={[
                  {
                    value: 'people',
                    label: focus.title,
                    ...(stats.data ? { count: live } : {}),
                  },
                  { value: 'how', label: 'How it works' },
                ]}
              />
              {tab === 'people' ? (
                <PlanPeople plan={plan} stats={stats.data} focus={focus} show={show} />
              ) : (
                how
              )}
            </div>
          ) : (
            how
          )}
        </Page>
      </div>
      {chatId && (
        <aside
          aria-label={`${active.name} chat`}
          className="fixed inset-y-0 end-0 z-40 flex w-full flex-col border-s border-border bg-background md:sticky md:top-0 md:h-screen md:w-[420px] md:shrink-0"
        >
          <div className="flex justify-end border-b border-border p-2">
            <Button onClick={() => setChatId(undefined)} touch>
              Close chat
            </Button>
          </div>
          {(recent?.note ?? active.note) && (
            <p className="max-h-24 overflow-auto px-3 py-2 text-sm text-muted-foreground">
              {recent?.note ?? active.note}
            </p>
          )}
          <div className="min-h-0 flex-1 overflow-hidden [--page-height:100%]">
            <ChatThread id={chatId} panelTitle={active.name} />
          </div>
        </aside>
      )}
    </div>
  );
}

const stripLink =
  'inline-flex h-8 shrink-0 items-center justify-center rounded-md border border-input bg-background px-3 text-sm font-medium hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring pointer-coarse:min-h-11';

/** A decision waiting on this automation: what it is, one sentence, and its action. */
function Strip({ title, text, children }: { title: string; text: string; children?: ReactNode }) {
  return (
    <section
      aria-label={title}
      className="flex flex-col gap-3 rounded-xl bg-muted p-4 sm:flex-row sm:items-center sm:justify-between sm:gap-6"
    >
      <div className="min-w-0 text-sm">
        <h2 className="font-semibold">{title}</h2>
        <p className="text-muted-foreground">{text}</p>
      </div>
      {children ? <div className="flex shrink-0 flex-col gap-2 sm:flex-row">{children}</div> : null}
    </section>
  );
}

/** The records the plan works on: in progress (Stuck first, each with why it waits) or ended. */
function PlanPeople({
  plan,
  stats,
  focus,
  show,
}: {
  plan: JobPlanDetail;
  stats: JobPlanStats | undefined;
  focus: FocusWords;
  show: 'live' | 'ended';
}) {
  const { session } = useWorkspace();
  const navigate = useNavigate();
  const client = useQueryClient();
  const key = [...jobsKey(session.workspace.id), 'plan', plan.id];
  const planActive = plan.status === 'active';
  const control =
    canMutate(session, 'admin') && plan.activeVersionId && plan.status !== 'archived'
      ? plan.activeVersionId
      : null;
  const [message, setMessage] = useState<string>();
  // No stuck job to pin first when the counts say there are none.
  const pinStuck = show === 'live' && (stats?.live.stuck ?? 1) > 0;
  const stuck = useQuery({
    queryKey: [...key, 'jobs', 'stuck', 50],
    queryFn: ({ signal }) => api.jobs({ signal, planId: plan.id, state: 'stuck', limit: 50 }),
    enabled: pinStuck,
  });
  const jobs = useInfiniteQuery({
    queryKey: [...key, 'jobs', show],
    queryFn: ({ pageParam, signal }) =>
      api.jobs({
        signal,
        planId: plan.id,
        ended: show === 'ended',
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
    ...byCursor,
  });
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: jobsKey(session.workspace.id) }),
      client.invalidateQueries({ queryKey: [session.workspace.id, 'automations'] }),
    ]);
  const retryAll = useMutation({
    mutationFn: () => api.retryJobPlanJobs(plan.id, control ?? ''),
    onSuccess: async (result) => {
      setMessage(`${count(result.affectedJobs, 'job')} put back in line`);
      await refresh();
    },
  });
  const pinned = pinStuck ? (stuck.data?.items ?? []) : [];
  const rows = (jobs.data?.pages.flatMap(({ items }) => items) ?? []).filter(
    (job) => !pinned.some((pin) => pin.id === job.id),
  );
  const ended = stats ? endedTotal(stats) : undefined;
  const live = stats ? liveTotal(stats) : undefined;
  const stuckCount = stats?.live.stuck ?? pinned.length;
  const setShow = (next: 'live' | 'ended') =>
    void navigate({
      to: '/jobs/plans/$planId',
      params: { planId: plan.id },
      search: (prev: Record<string, unknown>) => ({
        ...prev,
        show: next === 'ended' ? 'ended' : undefined,
      }),
      replace: true,
      resetScroll: false,
    });
  const now = new Date();
  return (
    <section className="flex flex-col gap-3" aria-label={focus.title}>
      <div className="flex min-h-9 flex-wrap items-center justify-between gap-3">
        <div>
          {show === 'live' && control && planActive && stuckCount > 1 ? (
            <Button touch disabled={retryAll.isPending} onClick={() => retryAll.mutate()}>
              {retryAll.isPending ? 'Retrying…' : `Retry all ${stuckCount}`}
            </Button>
          ) : null}
        </div>
        <fieldset className="flex w-full rounded-lg bg-muted p-0.5 sm:w-auto">
          <legend className="sr-only">{`${focus.title} to show`}</legend>
          {(
            [
              ['live', 'In progress', live],
              ['ended', 'Ended', ended],
            ] as const
          ).map(([value, label, n]) => (
            <button
              key={value}
              type="button"
              aria-pressed={show === value}
              onClick={() => setShow(value)}
              className={`min-h-8 flex-1 rounded-md border px-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:min-h-11 sm:flex-none ${show === value ? 'border-border bg-background text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}`}
            >
              {label}
              {n !== undefined ? (
                <>
                  {' '}
                  <span className="tabular-nums">{n}</span>
                </>
              ) : null}
            </button>
          ))}
        </fieldset>
      </div>
      {retryAll.error ? <Notice error>{retryAll.error.message}</Notice> : null}
      {message ? <Notice>{message}</Notice> : null}
      {jobs.error ? (
        <QueryError
          error={jobs.error}
          title={`Couldn’t load the ${focus.many}`}
          retry={() => void jobs.refetch()}
          retrying={jobs.isFetching}
        />
      ) : null}
      {jobs.data && !rows.length && !pinned.length ? (
        <p className="text-sm text-muted-foreground">
          {show === 'live' ? `No ${focus.many} in progress.` : `No ${focus.many} have ended yet.`}
        </p>
      ) : null}
      {rows.length || pinned.length ? (
        <ul
          aria-label={show === 'live' ? `${focus.title} in progress` : `${focus.title} that ended`}
          className="divide-y divide-border rounded-xl border border-border"
        >
          {(show === 'live' ? [...pinned, ...rows] : rows).map((job) =>
            show === 'live' ? (
              <LiveRow
                key={job.id}
                job={job}
                planActive={planActive}
                control={!!control}
                now={now}
                onRetried={refresh}
              />
            ) : (
              <EndedRow key={job.id} job={job} now={now} />
            ),
          )}
        </ul>
      ) : null}
      {jobs.hasNextPage ? (
        <div>
          <Button disabled={jobs.isFetchingNextPage} onClick={() => void jobs.fetchNextPage()}>
            {jobs.isFetchingNextPage ? 'Loading…' : `More ${focus.many}`}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

const rowClass =
  'flex min-h-16 flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 py-3 sm:flex-nowrap sm:px-4';

function JobName({ job }: { job: JobView }) {
  return (
    <Link
      to="/jobs/$jobId"
      params={{ jobId: job.id }}
      className="inline-flex items-center font-medium hover:underline focus-visible:underline pointer-coarse:min-h-11"
    >
      <bdi>{job.focus?.label ?? job.name}</bdi>
    </Link>
  );
}

function LiveRow({
  job,
  planActive,
  control,
  now,
  onRetried,
}: {
  job: JobView;
  planActive: boolean;
  control: boolean;
  now: Date;
  onRetried: () => Promise<unknown>;
}) {
  const retry = useMutation({
    mutationFn: () => api.retryJob(job.id),
    onSuccess: onRetried,
  });
  const next = continuesText(job, planActive, now);
  return (
    <li className={rowClass}>
      <div className="min-w-0 flex-1 text-sm">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <JobName job={job} />
          {job.state === 'stuck' ? <Badge tone="error">Stuck</Badge> : null}
          {job.state === 'needs_you' ? <Badge tone="pending">Needs you</Badge> : null}
        </p>
        <p className="wrap-anywhere text-muted-foreground">{liveJobText(job, planActive)}</p>
        {retry.error ? <p className="text-destructive">{retry.error.message}</p> : null}
      </div>
      {job.state === 'stuck' && planActive && control ? (
        <Button touch disabled={retry.isPending} onClick={() => retry.mutate()}>
          {retry.isPending ? 'Retrying…' : 'Retry'}
        </Button>
      ) : next ? (
        <span className="shrink-0 text-sm tabular-nums text-muted-foreground">{next}</span>
      ) : null}
    </li>
  );
}

function EndedRow({ job, now }: { job: JobView; now: Date }) {
  const { reason, when } = endedJobText(job, now);
  return (
    <li className={rowClass}>
      <div className="min-w-0 flex-1 text-sm">
        <p>
          <JobName job={job} />
        </p>
        <p className="wrap-anywhere text-muted-foreground">{reason}</p>
      </div>
      <span className="shrink-0 text-sm tabular-nums text-muted-foreground">{when}</span>
    </li>
  );
}

/** A label in a 180px column beside its value, stacked on narrow screens. */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 text-sm md:grid-cols-[180px_minmax(0,1fr)] md:gap-x-6">
      <dt className="font-medium">{label}</dt>
      <dd className="min-w-0 text-muted-foreground">{children}</dd>
    </div>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-3">
      <h2 className="border-b border-border pb-2 text-base font-semibold">{title}</h2>
      <dl className="flex flex-col gap-5">{children}</dl>
    </section>
  );
}

function Bullets({ items }: { items: string[] }) {
  if (items.length === 1) return <p className="wrap-anywhere">{items[0]}</p>;
  return (
    <ul className="flex list-disc flex-col gap-1 ps-4.5">
      {items.map((item) => (
        <li key={item} className="wrap-anywhere">
          {item}
        </li>
      ))}
    </ul>
  );
}

/** Long text clamped to three lines, with Show all when it overflows. */
function Clamped({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const ref = useRef<HTMLParagraphElement>(null);
  const id = useId();
  // biome-ignore lint/correctness/useExhaustiveDependencies: measure again when the text changes.
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || open) return;
    const measure = () => setOverflows(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [text, open]);
  return (
    <div className="flex flex-col items-start gap-2">
      <p
        ref={ref}
        id={id}
        dir="auto"
        className={`wrap-anywhere whitespace-pre-line ${open ? '' : 'line-clamp-3'}`}
      >
        {text}
      </p>
      {overflows || open ? (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
          className="font-medium text-foreground underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:min-h-11"
        >
          {open ? 'Show less' : 'Show all'}
        </button>
      ) : null}
    </div>
  );
}

/** How the plan works, in words: what it does and what it may do. */
function PlanHow({
  plan,
  version,
  focus,
  tools,
  objects,
  previous,
  now,
}: {
  plan: JobPlanDetail;
  version: JobPlanVersion;
  focus: FocusWords;
  tools: ReturnType<typeof useJobWords>['tools'];
  objects: ReturnType<typeof useJobWords>['objects'];
  previous: JobPlanVersion | undefined;
  now: Date;
}) {
  const { session } = useWorkspace();
  const { disable, reviewId } = useDisableTrigger(plan.id);
  const grant = version.grantCeiling;
  const noun = sendNoun(grant);
  const questions = inputQuestions(version.inputSchema);
  const messages = messageLines(grant, tools);
  const calendar = calendarText(grant, version.consent?.member);
  const stop = stopEarlyText(version.rules, objects);
  const sweeps =
    plan.kind === 'shared' &&
    plan.triggers.some(({ source }) => source.kind === 'schedule' && source.records);
  const canTurnOff = canMutate(session) && plan.status !== 'archived';
  return (
    <div className="flex max-w-[860px] flex-col gap-8">
      {version.description ? (
        <p dir="auto" className="text-[15px] leading-6">
          {version.description}
        </p>
      ) : null}
      <Group title="What it does">
        <Fact label="Goal">
          <Clamped text={version.goal} />
        </Fact>
        {plan.triggers.length ? (
          <Fact label="Starts">
            <ul className="flex flex-col gap-2">
              {plan.triggers.map((trigger) => {
                const [first, ...rest] = triggerText(
                  trigger.source,
                  objects,
                  trigger.mode,
                  trigger.keyMode,
                );
                return (
                  <li key={trigger.id} className="flex flex-col gap-0.5">
                    <div className="flex min-h-8 items-start justify-between gap-3">
                      <span className="wrap-anywhere">
                        {trigger.source.kind === 'inbound_call' && trigger.sourceLabel ? (
                          <>
                            <bdi dir="ltr">{trigger.sourceLabel}</bdi>:{' '}
                          </>
                        ) : null}
                        {first}
                        {trigger.status === 'disabled' ? ' (Off)' : ''}
                      </span>
                      {trigger.status === 'enabled' && canTurnOff ? (
                        <button
                          type="button"
                          disabled={disable.isPending}
                          onClick={() => disable.mutate(trigger.id)}
                          className="shrink-0 whitespace-nowrap font-medium text-foreground underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:min-h-11"
                        >
                          {trigger.source.kind === 'inbound_call'
                            ? automationCopy().disableFollowUp
                            : 'Turn off'}
                        </button>
                      ) : null}
                    </div>
                    {rest.length ? <span className="text-xs">{rest.join(' ')}</span> : null}
                    {trigger.status === 'blocked' ? (
                      <span className="text-destructive">{blockedText(trigger.blockedCode)}</span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            {disable.error ? <Notice error>{disable.error.message}</Notice> : null}
            {reviewId ? <AutomationSetup requestId={reviewId} /> : null}
            {sweeps || plan.triggers.some(({ source }) => source.kind === 'schedule') ? (
              <details className="mt-2">
                <summary className="w-fit cursor-pointer text-foreground underline underline-offset-4 pointer-coarse:min-h-11">
                  Recent checks
                </summary>
                <div className="mt-3 flex flex-col gap-4">
                  <TimeZoneLine />
                  {plan.triggers
                    .filter(({ status }) => status === 'enabled')
                    .map((trigger) => (
                      <TriggerMatches
                        key={trigger.id}
                        planId={plan.id}
                        source={trigger.source}
                        objects={objects}
                      />
                    ))}
                  {sweeps ? <PlanSweeps plan={plan} /> : null}
                </div>
              </details>
            ) : null}
          </Fact>
        ) : null}
        <Fact label="Done when">
          <p dir="auto" className="wrap-anywhere">
            {version.completionCriteria}
          </p>
          {stop ? <p className="mt-1 wrap-anywhere">{stop}</p> : null}
        </Fact>
        {questions.length ? (
          <Fact label={`Asks for each ${focus.one}`}>
            <Bullets items={questions} />
          </Fact>
        ) : null}
      </Group>
      <Group title="What it can do">
        <Fact label="Messages">
          {messages.length ? <Bullets items={messages} /> : <p>Sends no messages</p>}
          {grant.calls ? (
            <AutomationLink
              target={{ kind: 'voice_agent', id: grant.calls.agentId }}
              className="mt-1 inline-flex items-center font-medium text-foreground underline underline-offset-4 pointer-coarse:min-h-11"
            >
              Voice settings
            </AutomationLink>
          ) : null}
        </Fact>
        {calendar ? (
          <Fact label="Calendar">
            <p className="wrap-anywhere">{calendar}</p>
          </Fact>
        ) : null}
        <Fact label="Records">
          <p className="wrap-anywhere">{recordsText(grant, objects, focus)}</p>
        </Fact>
        <Fact label="Limits">
          <p>{perJobLimitsText(version.limits, version.rules, noun, focus)}</p>
        </Fact>
      </Group>
      <p className="flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-border pt-2 text-sm">
        <span className="text-muted-foreground">{versionLine(version, now)}</span>
        <span className="flex gap-4">
          {previous ? (
            <Link
              className="inline-flex items-center font-medium text-foreground underline underline-offset-4 pointer-coarse:min-h-11"
              to="/jobs/plans/$planId"
              params={{ planId: plan.id }}
              search={{ version: previous.id }}
            >
              Past versions
            </Link>
          ) : null}
          <Link
            className="inline-flex items-center font-medium text-foreground underline underline-offset-4 pointer-coarse:min-h-11"
            to="/jobs/plans/$planId"
            params={{ planId: plan.id }}
            search={{ version: version.id }}
          >
            Full plan
          </Link>
        </span>
      </p>
      <AutomationManagement
        target={{ kind: 'plan', id: plan.id }}
        actions={['delete', 'restore_archive']}
      />
    </div>
  );
}

/** Why a matching record got no job, in words, with how many. */
function skippedText(sweep: JobSweep, records: (count: number) => string) {
  const parts = [
    sweep.skippedLive ? `${records(sweep.skippedLive)} already had a live job` : null,
    sweep.skippedStop ? `${records(sweep.skippedStop)} matched the stop rule` : null,
    sweep.skippedReentry ? `${records(sweep.skippedReentry)} had a job too recently` : null,
    sweep.capped ? `${records(sweep.capped)} wait for the next run (over the limit)` : null,
  ].filter((part): part is string => !!part);
  return parts.length ? `Skipped: ${parts.join('; ')}.` : 'Nothing skipped.';
}

/** The latest runs of a "for each record that matches" schedule, with what each started. */
function PlanSweeps({ plan }: { plan: JobPlanDetail }) {
  const { session } = useWorkspace();
  const { objects } = useJobWords();
  const sweeps = useInfiniteQuery({
    queryKey: [...jobsKey(session.workspace.id), 'plan', plan.id, 'sweeps'],
    queryFn: ({ pageParam, signal }) =>
      api.jobPlanSweeps(
        plan.id,
        { limit: 10, ...(pageParam ? { cursor: pageParam } : {}) },
        signal,
      ),
    ...byCursor,
    retry: false,
  });
  if (sweeps.error && notAllowed(sweeps.error)) return null;
  const rows = sweeps.data?.pages.flatMap(({ items }) => items) ?? [];
  const objectOf = (triggerId: string) => {
    const source = plan.triggers.find(({ id }) => id === triggerId)?.source;
    return source?.kind === 'schedule' ? source.records?.objectTypeId : undefined;
  };
  return (
    <section className="space-y-2" aria-label="Recent checks for matching records">
      {sweeps.error ? (
        <QueryError
          error={sweeps.error}
          title="Couldn’t load scheduled runs"
          retry={() => void sweeps.refetch()}
          retrying={sweeps.isFetching}
        />
      ) : null}
      {sweeps.data && !rows.length ? (
        <p className="text-sm text-muted-foreground">
          No check has run yet. The first runs at the next scheduled time.
        </p>
      ) : null}
      <EntryList label="Recent checks">
        {rows.map((sweep) => {
          const records = (n: number) => countOf(objects, objectOf(sweep.triggerId), n);
          return (
            <Entry
              key={sweep.id}
              icon={ListChecks}
              title={
                <>
                  <span className="font-medium">Started {count(sweep.started, 'job')}</span>
                  {sweep.finishedAt ? null : <Badge>Still running</Badge>}
                </>
              }
              time={<RelativeTime at={sweep.tickAt} />}
            >
              <EntryText>
                {records(sweep.matched)} matched. {skippedText(sweep, records)}
              </EntryText>
            </Entry>
          );
        })}
      </EntryList>
      {sweeps.hasNextPage ? (
        <Button disabled={sweeps.isFetchingNextPage} onClick={() => void sweeps.fetchNextPage()}>
          Earlier checks
        </Button>
      ) : null}
    </section>
  );
}
