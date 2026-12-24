import { t as translate } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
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
import { type ReactNode, useState } from 'react';
import { TimeZoneLine } from '../../accounts/time-zone.js';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { formatFor } from '../../locales/format.js';
import { Entry, EntryList, EntryText, RelativeTime } from '../../ui/entry.js';
import { Badge, Button, Loading, Notice, Page, Tabs } from '../../ui/index.js';
import { EditWithAgent } from '../agent/automation.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { ChatThread } from '../agent/chat.js';
import { useAutomationCopy } from '../automations/copy.js';
import { OperationFailure } from '../automations/failure.js';
import { AutomationManagement } from '../automations/manage.js';
import { AutomationLink } from '../automations/page.js';
import { AutomationSetup } from '../automations/setup.js';
import { useSimple } from '../developer.js';
import { englishI18n } from '../records/words.js';
import { byCursor, QueryError } from '../state.js';
import { buttonLinkClass, linkClass, Strip } from './decision.js';
import { Fact, VersionGroups } from './how.js';
import { jobsKey, notAllowed, useJobWords, useRefreshJobs } from './model.js';
import {
  blockedText,
  continuesText,
  count,
  countOf,
  endedJobText,
  type FocusWords,
  focusWords,
  liveJobText,
  planFacts,
  planFocus,
  sendNoun,
  startText,
  versionChangeText,
  versionLine,
  versionRows,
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
  const copy = useAutomationCopy();
  const { t, i18n } = useLingui();
  const simple = useSimple();
  const { session, accounts, staff } = useWorkspace();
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
    mutationFn: (requestId: string) => api.undo(requestId),
    onSuccess: () => client.invalidateQueries({ queryKey: [session.workspace.id] }),
  });
  const shared = plan.kind === 'shared';
  const focus = focusWords(objects, planFocus(active, plan.triggers, objects), i18n);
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
    onDryRun: !simple && canPreview ? () => setDryRun(true) : undefined,
    onPastVersions: !simple && previous ? () => toVersion(previous.id) : undefined,
    allowedControls: simple && accounts && !staff ? (detail.data?.controls ?? []) : undefined,
  });
  const canAskAgent =
    shared && plan.canEdit && plan.status !== 'archived' && session.agentAvailable;
  const fixWithAgent = () => (
    <Button variant="primary" touch disabled={edit.isPending} onClick={() => edit.mutate()}>
      {edit.isPending ? t`Opening chat…` : t`Fix with agent`}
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
  const facts = planFacts({ status: plan.status, stats: stats.data, noun, focus, now }, i18n);
  const blocked = plan.triggers.filter(({ status }) => status === 'blocked');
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
              <Trans>Changed by</Trans> {recent.actor.name ?? recent.actor.id} ·{' '}
              <RelativeTime at={recent.at} /> {recent.note && ` · ${recent.note}`}{' '}
              {recent.canUndo && (
                <Button
                  size="small"
                  touch
                  onClick={() => undo.mutate(recent.requestId)}
                  disabled={undo.isPending}
                >
                  <Trans>Undo</Trans>
                </Button>
              )}
            </p>
          )}
          {undo.error && <Notice error>{<OperationFailure error={undo.error} />}</Notice>}
          {!recent && active.note && <p className="text-sm text-muted-foreground">{active.note}</p>}
          {simple && active.description && (
            <p dir="auto" className="wrap-anywhere">
              {active.description}
            </p>
          )}
          {readError}
          {simple && detail.error && !notAllowed(detail.error) && (
            <QueryError
              error={detail.error}
              title={t`Couldn’t load available actions`}
              retry={() => void detail.refetch()}
              retrying={detail.isFetching}
            />
          )}
          {edit.error ? <Notice error>{<OperationFailure error={edit.error} />}</Notice> : null}
          {feedback}
          {plan.agent?.paused && plan.status !== 'archived' ? (
            <Strip
              title={t`Its agent is paused`}
              text={t`Assignments wait until ${plan.agent.name} resumes.`}
            >
              <Link
                className={buttonLinkClass}
                to="/voice-agents/$id"
                params={{ id: plan.agent.id }}
                search={{}}
              >
                <Trans>Open agent</Trans>
              </Link>
            </Strip>
          ) : null}
          {plan.operatorPauses?.map((pause) => (
            <Notice key={pause.at} announce={false}>
              <Trans>Operator paused this plan on</Trans>{' '}
              {formatFor(i18n).timestamp(new Date(pause.at))}. {pause.reason}
            </Notice>
          ))}
          {plan.status === 'paused' && plan.heldInboundCalls ? (
            <Notice announce={false}>{copy.heldCalls(plan.heldInboundCalls)}</Notice>
          ) : null}
          {plan.status === 'paused' && plan.pausedReason === 'failures' ? (
            <Strip
              title={t`Five runs failed, so it paused itself`}
              text={
                canAskAgent
                  ? t`The agent can find the cause. When the fix applies, the automation resumes.`
                  : t`Ask an editor to fix the plan. When the fix applies, the automation resumes.`
              }
            >
              {canAskAgent ? fixWithAgent() : null}
            </Strip>
          ) : null}
          {blocked.length ? (
            <Strip
              title={
                blocked.length === 1
                  ? t`A start rule is blocked`
                  : t`${blocked.length} start rules are blocked`
              }
              text={blockedText(blocked[0]?.blockedCode, i18n)}
            >
              {canAskAgent && !(plan.status === 'paused' && plan.pausedReason === 'failures')
                ? fixWithAgent()
                : null}
            </Strip>
          ) : null}
          {draft ? (
            <Strip
              title={t`Changes to approve`}
              text={versionChangeText(active, draft, { noun, focus, live }, i18n)}
            >
              {detail.data?.setupRequestId ? (
                <Link
                  className={buttonLinkClass}
                  to="/automations/decide/$requestId"
                  params={{ requestId: detail.data.setupRequestId }}
                  search={{}}
                >
                  <Trans>Apply changes</Trans>
                </Link>
              ) : draft.reviewDraftId ? (
                <Link
                  className={buttonLinkClass}
                  to="/automations/decide/$requestId"
                  params={{ requestId: draft.reviewDraftId }}
                  search={{ kind: 'job' }}
                >
                  <Trans>Review changes</Trans>
                </Link>
              ) : (
                <Link
                  className={buttonLinkClass}
                  to="/jobs/plans/$planId"
                  params={{ planId: plan.id }}
                  search={{ version: draft.id }}
                >
                  <Trans>Review changes</Trans>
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
              title={t`Couldn’t load the counts`}
              retry={() => void stats.refetch()}
              retrying={stats.isFetching}
            />
          ) : null}
          {shared ? (
            <div className="flex flex-col gap-4">
              <Tabs
                label={t`Show`}
                value={tab}
                onChange={(next) => setTab(next === 'how' ? 'how' : 'people')}
                items={[
                  {
                    value: 'people',
                    label: simple ? t`Activity` : focus.title,
                    ...(stats.data ? { count: live } : {}),
                  },
                  ...(!simple || tab === 'how' ? [{ value: 'how', label: t`How it works` }] : []),
                ]}
              />
              {tab === 'people' ? (
                <PlanPeople
                  plan={plan}
                  stats={stats.data}
                  focus={focus}
                  show={show}
                  setShow={setShow}
                />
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
          aria-label={t`${active.name} chat`}
          className="fixed inset-y-0 end-0 z-40 flex w-full flex-col border-s border-border bg-background md:sticky md:top-0 md:h-screen md:w-[420px] md:shrink-0"
        >
          <div className="flex justify-end border-b border-border p-2">
            <Button onClick={() => setChatId(undefined)} touch>
              <Trans>Close chat</Trans>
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

/** An agent's assignments: the records its own plan works on, in progress or ended. */
export function AgentAssignments({ planId }: { planId: string }) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const { objects } = useJobWords();
  const [show, setShow] = useState<'live' | 'ended'>('live');
  const key = [...jobsKey(session.workspace.id), 'plan', planId];
  const query = useQuery({
    queryKey: key,
    queryFn: (context) => readWithStaleData(context, () => api.jobPlan(planId, context.signal)),
  });
  const stats = useQuery({
    queryKey: [...key, 'stats'],
    queryFn: ({ signal }) => api.jobPlanStats(planId, signal),
    retry: false,
  });
  const plan = !query.error || isTransientReadError(query.error) ? query.data : undefined;
  const active = plan?.versions.find(({ id }) => id === plan.activeVersionId);
  // A regular editor sees their own assignments, without the workspace's counts.
  const failure = query.error ?? (notAllowed(stats.error) ? null : stats.error);
  return (
    <>
      {failure ? (
        <QueryError
          error={failure}
          title={t`Couldn’t load its assignments`}
          retry={() => void Promise.all([query.refetch(), stats.refetch()])}
          retrying={query.isFetching || stats.isFetching}
        />
      ) : null}
      {query.isPending ? (
        <Loading>
          <Trans>Loading assignments…</Trans>
        </Loading>
      ) : null}
      {plan && active ? (
        <PlanPeople
          plan={plan}
          stats={stats.data}
          focus={focusWords(objects, planFocus(active, plan.triggers, objects), i18n)}
          show={show}
          setShow={setShow}
        />
      ) : null}
    </>
  );
}

/** The records the plan works on: in progress (Stuck first, each with why it waits) or ended. */
function PlanPeople({
  plan,
  stats,
  focus,
  show,
  setShow,
}: {
  plan: JobPlanDetail;
  stats: JobPlanStats | undefined;
  focus: FocusWords;
  show: 'live' | 'ended';
  setShow: (next: 'live' | 'ended') => void;
}) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const key = [...jobsKey(session.workspace.id), 'plan', plan.id];
  const planActive = plan.status === 'active';
  const control = plan.actions.retry.ok && plan.activeVersionId ? plan.activeVersionId : null;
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
  const refresh = useRefreshJobs();
  const retryAll = useMutation({
    mutationFn: () => api.retryJobPlanJobs(plan.id, control ?? ''),
    onSuccess: async (result) => {
      setMessage(t`${count(result.affectedJobs, 'job', i18n)} put back in line`);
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
  const now = new Date();
  return (
    <section className="flex flex-col gap-3" aria-label={focus.title}>
      <div className="flex min-h-9 flex-wrap items-center justify-between gap-3">
        <div>
          {show === 'live' && control && stuckCount > 1 ? (
            <Button touch disabled={retryAll.isPending} onClick={() => retryAll.mutate()}>
              {retryAll.isPending ? t`Retrying…` : t`Retry all ${stuckCount}`}
            </Button>
          ) : null}
        </div>
        <fieldset className="flex w-full rounded-lg bg-muted p-0.5 sm:w-auto">
          <legend className="sr-only">{t`${focus.title} to show`}</legend>
          {(
            [
              ['live', t`In progress`, live],
              ['ended', t`Ended`, ended],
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
      {retryAll.error ? <Notice error>{<OperationFailure error={retryAll.error} />}</Notice> : null}
      {message ? <Notice>{message}</Notice> : null}
      {jobs.error ? (
        <QueryError
          error={jobs.error}
          title={t`Couldn’t load the ${focus.many}`}
          retry={() => void jobs.refetch()}
          retrying={jobs.isFetching}
        />
      ) : null}
      {jobs.data && !rows.length && !pinned.length ? (
        <p className="text-sm text-muted-foreground">
          {show === 'live' ? t`No ${focus.many} in progress.` : t`No ${focus.many} have ended yet.`}
        </p>
      ) : null}
      {rows.length || pinned.length ? (
        <ul
          aria-label={
            show === 'live' ? t`${focus.title} in progress` : t`${focus.title} that ended`
          }
          className="divide-y divide-border rounded-xl border border-border"
        >
          {(show === 'live' ? [...pinned, ...rows] : rows).map((job) =>
            show === 'live' ? (
              <LiveRow
                key={job.id}
                job={job}
                planActive={planActive}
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
            {jobs.isFetchingNextPage ? t`Loading…` : t`More ${focus.many}`}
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
  now,
  onRetried,
}: {
  job: JobView;
  planActive: boolean;
  now: Date;
  onRetried: () => Promise<unknown>;
}) {
  const { t, i18n } = useLingui();
  const retry = useMutation({
    mutationFn: () => api.retryJob(job.id),
    onSuccess: onRetried,
  });
  const next = continuesText(job, planActive, now, undefined, i18n);
  return (
    <li className={rowClass}>
      <div className="min-w-0 flex-1 text-sm">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <JobName job={job} />
          {job.state === 'stuck' ? (
            <Badge tone="error">
              <Trans>Stuck</Trans>
            </Badge>
          ) : null}
          {job.state === 'needs_you' ? (
            <Badge tone="pending">
              <Trans>Needs you</Trans>
            </Badge>
          ) : null}
        </p>
        <p className="wrap-anywhere text-muted-foreground">{liveJobText(job, planActive, i18n)}</p>
        {retry.error ? (
          <p className="text-destructive">{<OperationFailure error={retry.error} />}</p>
        ) : null}
      </div>
      {job.actions.retry.ok ? (
        <Button touch disabled={retry.isPending} onClick={() => retry.mutate()}>
          {retry.isPending ? t`Retrying…` : t`Retry`}
        </Button>
      ) : next ? (
        <span className="shrink-0 text-sm tabular-nums text-muted-foreground">{next}</span>
      ) : null}
    </li>
  );
}

function EndedRow({ job, now }: { job: JobView; now: Date }) {
  const { i18n } = useLingui();
  const { reason, when } = endedJobText(job, now, undefined, i18n);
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
  const copy = useAutomationCopy();
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const { disable, reviewId } = useDisableTrigger(plan.id);
  const grant = version.grantCeiling;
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
      <VersionGroups
        rows={versionRows(version, { objects, tools, focus }, i18n)}
        extra={
          grant.calls
            ? {
                messages: (
                  <AutomationLink
                    target={{ kind: 'voice_agent', id: grant.calls.agentId }}
                    className={linkClass}
                  >
                    <Trans>Voice settings</Trans>
                  </AutomationLink>
                ),
              }
            : {}
        }
        start={
          plan.triggers.length ? (
            <Fact label={t`Starts`}>
              <ul className="flex flex-col gap-2">
                {plan.triggers.map((trigger) => {
                  const { title, text } = startText(
                    trigger.source,
                    objects,
                    trigger.mode,
                    trigger.keyMode,
                    i18n,
                  );
                  return (
                    <li key={trigger.id} className="flex flex-col gap-0.5">
                      <div className="flex flex-col sm:min-h-8 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
                        <span className="wrap-anywhere">
                          {trigger.source.kind === 'inbound_call' && trigger.sourceLabel ? (
                            <>
                              <bdi dir="ltr">{trigger.sourceLabel}</bdi>:{' '}
                            </>
                          ) : null}
                          <span className="font-medium text-foreground">{title}</span>
                          {trigger.status === 'disabled' ? t` (Off)` : ''}
                        </span>
                        {trigger.status === 'enabled' && canTurnOff ? (
                          <button
                            type="button"
                            disabled={disable.isPending}
                            onClick={() => disable.mutate(trigger.id)}
                            className={`shrink-0 self-start whitespace-nowrap max-sm:min-h-11 ${linkClass}`}
                          >
                            {trigger.source.kind === 'inbound_call'
                              ? copy.disableFollowUp
                              : t`Turn off`}
                          </button>
                        ) : null}
                      </div>
                      <span className="wrap-anywhere">{text}</span>
                      {trigger.status === 'enabled' ? (
                        <TriggerMatches
                          planId={plan.id}
                          source={trigger.source}
                          objects={objects}
                        />
                      ) : null}
                      {trigger.status === 'blocked' ? (
                        <span className="text-destructive">
                          {blockedText(trigger.blockedCode, i18n)}
                        </span>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
              {disable.error ? (
                <Notice error>{<OperationFailure error={disable.error} />}</Notice>
              ) : null}
              {reviewId ? <AutomationSetup requestId={reviewId} /> : null}
              {sweeps || plan.triggers.some(({ source }) => source.kind === 'schedule') ? (
                <details className="mt-2">
                  <summary className="w-fit cursor-pointer text-foreground underline underline-offset-4 pointer-coarse:min-h-11">
                    <Trans>Recent checks</Trans>
                  </summary>
                  <div className="mt-3 flex flex-col gap-4">
                    <TimeZoneLine />
                    {sweeps ? <PlanSweeps plan={plan} /> : null}
                  </div>
                </details>
              ) : null}
            </Fact>
          ) : null
        }
      />
      <p className="flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-border pt-2 text-sm">
        <span className="text-muted-foreground">{versionLine(version, now, undefined, i18n)}</span>
        <span className="flex gap-4">
          {previous ? (
            <Link
              className={linkClass}
              to="/jobs/plans/$planId"
              params={{ planId: plan.id }}
              search={{ version: previous.id }}
            >
              <Trans>Past versions</Trans>
            </Link>
          ) : null}
          <Link
            className={linkClass}
            to="/jobs/plans/$planId"
            params={{ planId: plan.id }}
            search={{ version: version.id }}
          >
            <Trans>Full plan</Trans>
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
function skippedText(sweep: JobSweep, records: (count: number) => string, i18n = englishI18n()) {
  const parts = [
    sweep.skippedLive
      ? translate(i18n)`${records(sweep.skippedLive)} already had a live job`
      : null,
    sweep.skippedStop ? translate(i18n)`${records(sweep.skippedStop)} matched the stop rule` : null,
    sweep.skippedReentry
      ? translate(i18n)`${records(sweep.skippedReentry)} had a job too recently`
      : null,
    sweep.capped
      ? translate(i18n)`${records(sweep.capped)} wait for the next run (over the limit)`
      : null,
  ].filter((part): part is string => !!part);
  return parts.length
    ? translate(i18n)`Skipped: ${parts.join('; ')}.`
    : translate(i18n)`Nothing skipped.`;
}

/** The latest runs of a "for each record that matches" schedule, with what each started. */
function PlanSweeps({ plan }: { plan: JobPlanDetail }) {
  const { t, i18n } = useLingui();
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
    <section className="space-y-2" aria-label={t`Recent checks for matching records`}>
      {sweeps.error ? (
        <QueryError
          error={sweeps.error}
          title={t`Couldn’t load scheduled runs`}
          retry={() => void sweeps.refetch()}
          retrying={sweeps.isFetching}
        />
      ) : null}
      {sweeps.data && !rows.length ? (
        <p className="text-sm text-muted-foreground">
          <Trans>No check has run yet. The first runs at the next scheduled time.</Trans>
        </p>
      ) : null}
      <EntryList label={t`Recent checks`}>
        {rows.map((sweep) => {
          const records = (n: number) => countOf(objects, objectOf(sweep.triggerId), n, i18n);
          return (
            <Entry
              key={sweep.id}
              icon={ListChecks}
              title={
                <>
                  <span className="font-medium">
                    <Trans>Started</Trans> {count(sweep.started, 'job', i18n)}
                  </span>
                  {sweep.finishedAt ? null : (
                    <Badge>
                      <Trans>Still running</Trans>
                    </Badge>
                  )}
                </>
              }
              time={<RelativeTime at={sweep.tickAt} />}
            >
              <EntryText>
                {records(sweep.matched)} <Trans>matched.</Trans> {skippedText(sweep, records, i18n)}
              </EntryText>
            </Entry>
          );
        })}
      </EntryList>
      {sweeps.hasNextPage ? (
        <Button disabled={sweeps.isFetchingNextPage} onClick={() => void sweeps.fetchNextPage()}>
          <Trans>Earlier checks</Trans>
        </Button>
      ) : null}
    </section>
  );
}
