import type {
  JobPlanDetail,
  JobPlanStats,
  JobPlanVersion,
  JobState,
  JobSweep,
  JobTrigger,
} from '@retainer/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { ListChecks } from 'lucide-react';
import { useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { Entry, EntryList, EntryText, RelativeTime } from '../../ui/entry.js';
import {
  Badge,
  Button,
  Loading,
  Notice,
  Page,
  Section,
  SelectMenu,
  Stack,
} from '../../ui/index.js';
import { EditWithAgent } from '../agent/automation.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { useStartChat } from '../agent/use-start-chat.js';
import { automationCopy } from '../automations/copy.js';
import { AutomationManagement } from '../automations/manage.js';
import { AutomationLink } from '../automations/page.js';
import { byCursor, QueryError } from '../state.js';
import { approveLabel, approveWithConsent, canGrantConsent, JobApproval } from './approval.js';
import { JobBulkReviewCard } from './bulk-review.js';
import { StoredJobDraftCard } from './draft-review.js';
import { jobsKey, notAllowed, useJobWords } from './model.js';
import { count, countOf, rulesText, sendNoun } from './plain.js';
import { JobPlanControls, JobVersionControls, PlanConfirmation } from './plan-controls.js';
import { JobPreview } from './preview.js';
import { endedTotal, JobRow, jobStateLabel, LiveCounts, liveTotal } from './state.js';
import { JobTriggers } from './triggers.js';

export function JobPlanPage() {
  const { planId } = useParams({ from: '/jobs/plans/$planId' });
  const { bulkReview, version: selectedVersion } = useSearch({ from: '/jobs/plans/$planId' });
  const { session } = useWorkspace();
  const key = jobsKey(session.workspace.id);
  const query = useQuery({
    queryKey: [...key, 'plan', planId],
    queryFn: (context) => readWithStaleData(context, () => api.jobPlan(planId, context.signal)),
    refetchInterval: (query) =>
      query.state.data?.versions.some(({ validation }) => validation.status === 'pending')
        ? 1500
        : false,
  });
  const plan = !query.error || isTransientReadError(query.error) ? query.data : undefined;
  const navigate = useNavigate();
  const edit = useStartChat();
  const restore = useMutation({
    mutationFn: ({ version, base }: { version: string; base: string }) =>
      api.restoreJobPlanVersion(planId, version, base, crypto.randomUUID()),
    onSuccess: (draft) =>
      void navigate({ to: '/jobs/drafts/$draftId', params: { draftId: draft.draftId } }),
  });
  const base =
    plan?.kind === 'shared' &&
    plan.canEdit &&
    plan.status !== 'archived' &&
    !bulkReview &&
    !selectedVersion &&
    session.agentAvailable
      ? plan.activeVersionId
      : null;
  const versions = [...(plan?.versions ?? [])].sort((a, b) => b.number - a.number);
  const active = versions.find((v) => v.id === plan?.activeVersionId);
  const version = selectedVersion
    ? versions.find((v) => v.id === selectedVersion)
    : (active ?? versions.find((v) => !v.withdrawnAt) ?? versions[0]);
  const latestDraft = versions.find(
    (v) => active && v.number > active.number && !v.withdrawnAt && !v.approvedAt,
  );
  const overview = !selectedVersion && !bulkReview;
  const title = bulkReview ? 'Review jobs' : (version?.name ?? plan?.name ?? 'Job plan');
  const description = version?.description;
  return (
    <Page
      breadcrumbs={
        <AutomationBreadcrumbs
          {...(overview ? {} : { planId, planName: plan?.name })}
          current={
            overview || bulkReview ? title : version ? `Version ${version.number}` : 'Version'
          }
        />
      }
      title={title}
      {...(!bulkReview && description ? { description } : {})}
      actions={
        base ? (
          <EditWithAgent
            pending={edit.isPending}
            onEdit={() =>
              edit.mutate(
                `Help me edit the Jobs plan ${planId}, based on active version ${base}. Read the editable plan. If the active version changed, tell me before preparing an edit. Ask what I want to change.`,
              )
            }
          />
        ) : null
      }
    >
      <Stack>
        {restore.error && <Notice error>{restore.error.message}</Notice>}
        {edit.error ? <Notice error>{edit.error.message}</Notice> : null}
        {plan?.operatorPauses?.map((pause) => (
          <Notice key={pause.at} announce={false}>
            Operator paused this plan on {new Date(pause.at).toLocaleString()}. {pause.reason}
          </Notice>
        ))}
        {bulkReview ? <JobBulkReviewCard planId={planId} reviewId={bulkReview} /> : null}
        {query.error ? (
          <QueryError
            error={query.error}
            title="Couldn’t load this plan"
            retry={() => void query.refetch()}
            retrying={query.isFetching}
          />
        ) : null}
        {!plan && !query.error ? <Loading>Loading job plan…</Loading> : null}
        {plan && !bulkReview ? (
          <>
            {overview ? (
              <>
                <PauseBanner plan={plan} />
                <JobPlanControls key={plan.id} plan={plan} />
                <AutomationManagement target={{ kind: 'plan', id: plan.id }} actions={['delete']} />
              </>
            ) : null}
            {version ? (
              <section className="space-y-3 border-t border-border pt-3" aria-label="Plan version">
                <fieldset className="flex min-w-0 flex-wrap items-center gap-2">
                  <legend className="sr-only">Version tools</legend>
                  <SelectMenu
                    label="Version"
                    className="pointer-coarse:min-h-11"
                    value={version.id}
                    options={versions.map((v) => ({
                      value: v.id,
                      label: `V${v.number} · ${versionStatus(v, plan)}`,
                    }))}
                    onChange={(id) =>
                      void navigate({
                        to: '/jobs/plans/$planId',
                        params: { planId },
                        search: { version: id },
                      })
                    }
                  />
                  {overview && active ? (
                    <Link
                      className="inline-flex min-h-8 items-center px-1 text-sm font-medium underline underline-offset-4 pointer-coarse:min-h-11"
                      to="/jobs/plans/$planId"
                      params={{ planId }}
                      search={{ version: active.id }}
                    >
                      Details
                    </Link>
                  ) : null}
                  {plan.kind === 'shared' &&
                    plan.canEdit &&
                    plan.status !== 'archived' &&
                    active &&
                    version.id !== active.id &&
                    version.approvedAt &&
                    !version.withdrawnAt && (
                      <Button
                        touch
                        disabled={restore.isPending}
                        onClick={() => restore.mutate({ version: version.id, base: active.id })}
                      >
                        Restore version
                      </Button>
                    )}
                  {version.validation.status === 'valid' &&
                  !version.withdrawnAt &&
                  plan.status !== 'archived' &&
                  (!version.reviewDraftId || version.approvedAt || plan.kind !== 'shared') &&
                  canMutate(session) &&
                  (plan.kind !== 'one_off' || plan.canEdit) ? (
                    <JobPreview key={version.id} version={version} />
                  ) : null}
                </fieldset>
                {overview && latestDraft ? (
                  <Link
                    className="inline-flex min-h-8 items-center text-sm font-medium underline pointer-coarse:min-h-11"
                    to="/jobs/plans/$planId"
                    params={{ planId }}
                    search={{ version: latestDraft.id }}
                  >
                    Review latest draft
                  </Link>
                ) : null}
                {version.grantCeiling.calls && (
                  <div className="flex flex-wrap items-center gap-x-3 text-sm">
                    <span className="font-medium">Voice</span>
                    <AutomationLink
                      target={{ kind: 'voice_agent', id: version.grantCeiling.calls.agentId }}
                      className="inline-flex items-center underline pointer-coarse:min-h-11"
                    >
                      Voice settings
                    </AutomationLink>
                  </div>
                )}
                {!overview || !active ? (
                  <VersionReview key={version.id} plan={plan} version={version} />
                ) : null}
              </section>
            ) : selectedVersion ? (
              <Notice error>This plan version is unavailable.</Notice>
            ) : null}
            {overview && plan.triggers.length ? (
              <details
                key={plan.id}
                open={plan.triggers.some((t) => t.status === 'blocked')}
                className="rounded-lg border border-border px-4 py-3"
              >
                <summary className="cursor-pointer text-sm font-medium">
                  Triggers and recent checks ({plan.triggers.length})
                </summary>
                <div className="mt-4 space-y-5">
                  <JobTriggers planId={plan.id} triggers={plan.triggers} />
                  {plan.kind === 'shared' &&
                  plan.triggers.some(
                    ({ source }) => source.kind === 'schedule' && source.records,
                  ) ? (
                    <PlanSweeps plan={plan} />
                  ) : null}
                </div>
              </details>
            ) : null}
            {overview && plan.kind === 'shared' ? <PlanJobs key={plan.id} plan={plan} /> : null}
          </>
        ) : null}
      </Stack>
    </Page>
  );
}

/** Why a plan is paused, and how to resume it. */
function PauseBanner({ plan }: { plan: JobPlanDetail }) {
  if (plan.status !== 'paused') return null;
  return (
    <Notice announce={false}>
      {!!plan.heldInboundCalls && <p>{automationCopy().heldCalls(plan.heldInboundCalls)}</p>}
      {plan.pausedReason === 'failures' ? (
        <>
          <p className="font-medium">Paused after five failed runs.</p>
          <p>Ask the agent to fix the plan, approve the fix, then resume all live jobs.</p>
        </>
      ) : (
        'Resume to continue live jobs and allow new ones.'
      )}
    </Notice>
  );
}

function versionStatus(version: JobPlanVersion, plan: JobPlanDetail) {
  if (version.withdrawnAt) return 'Withdrawn';
  if (version.id === plan.activeVersionId) return 'Active';
  if (version.approvedAt) return 'Previous';
  if (version.validation.status === 'pending') return 'Checking';
  if (version.validation.status === 'invalid') return 'Invalid';
  return 'Draft';
}

/** How the plan's jobs ended, grouped by outcome: "12 done: All tasks are done". */
function EndedSummary({ stats }: { stats: JobPlanStats }) {
  if (!stats.ended.length) return null;
  return (
    <ul className="space-y-1 text-sm">
      {stats.ended.map(({ state, outcome, count: n }) => (
        <li key={`${state}:${outcome}`} className="break-words">
          {n} {jobStateLabel(state).toLowerCase()}
          {outcome ? `: ${outcome}` : ''}
        </li>
      ))}
    </ul>
  );
}

/** The plan's jobs: counts, Stuck ones first, the controls over all of them, then every job. */
function PlanJobs({ plan }: { plan: JobPlanDetail }) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const key = [...jobsKey(session.workspace.id), 'plan', plan.id];
  const [state, setState] = useState<JobState>();
  const [message, setMessage] = useState<string>();
  const stats = useQuery({
    queryKey: [...key, 'stats'],
    queryFn: ({ signal }) => api.jobPlanStats(plan.id, signal),
    retry: false,
  });
  const stuck = useQuery({
    queryKey: [...key, 'jobs', 'stuck', 50],
    queryFn: ({ signal }) => api.jobs({ signal, planId: plan.id, state: 'stuck', limit: 50 }),
  });
  const jobs = useInfiniteQuery({
    queryKey: [...key, 'jobs', 'all', state],
    queryFn: ({ pageParam, signal }) =>
      api.jobs({
        signal,
        planId: plan.id,
        ...(state ? { state } : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
    ...byCursor,
  });
  const live = stats.data ? liveTotal(stats.data) : 0;
  const stuckCount = stats.data?.live.stuck ?? stuck.data?.items.length ?? 0;
  const control =
    canMutate(session, 'admin') && plan.activeVersionId && plan.status !== 'archived'
      ? plan.activeVersionId
      : null;
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: jobsKey(session.workspace.id) }),
      // Stopping a job closes its open questions.
      client.invalidateQueries({ queryKey: [session.workspace.id, 'review'] }),
    ]);
  const pinned = !state ? (stuck.data?.items ?? []) : [];
  const rows = (jobs.data?.pages.flatMap(({ items }) => items) ?? []).filter(
    (job) => !pinned.some((pin) => pin.id === job.id),
  );
  return (
    <section className="space-y-3" aria-label="Jobs">
      <div className="flex items-center justify-between">
        <h2 className="font-semibold">Jobs</h2>
        <div className="w-fit">
          <SelectMenu
            label="Show"
            size="small"
            value={state ?? 'all'}
            options={stateFilters.map((value) => ({
              value: value ?? 'all',
              label: value ? jobStateLabel(value) : 'All jobs',
            }))}
            onChange={(value) => setState(value === 'all' ? undefined : (value as JobState))}
          />
        </div>
      </div>
      {stats.data ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <LiveCounts stats={stats.data} />
            {stats.data.sendsLast30Days > 0 && (
              <Badge>
                {count(stats.data.sendsLast30Days, sendNoun(activeGrant(plan)) ?? 'message')} sent
                or tried in 30 days
              </Badge>
            )}
          </div>
          {stats.data.ended.length ? (
            <details className="text-sm text-muted-foreground">
              <summary className="cursor-pointer">
                {endedTotal(stats.data)} ended · View outcomes
              </summary>
              <EndedSummary stats={stats.data} />
            </details>
          ) : null}
        </div>
      ) : null}
      {control && (live > 0 || stuckCount > 0) ? (
        <div className="flex flex-wrap gap-2">
          {stuckCount > 0 ? (
            <RetryJobs
              count={stuckCount}
              plan={plan.id}
              version={control}
              onComplete={async (affected) => {
                setMessage(`${count(affected, 'job')} put back in line`);
                await refresh();
              }}
            />
          ) : null}
          {live > 0 ? (
            <PlanConfirmation
              label={`Stop ${count(live, 'live job')}`}
              description="All live jobs stop. History stays available. Triggers can still start new jobs."
              decide={async () => {
                const result = await api.stopJobPlanJobs(plan.id, control);
                setMessage(`${count(result.affectedJobs, 'job')} stopped`);
                await refresh();
              }}
            />
          ) : null}
        </div>
      ) : null}
      {stats.error && !notAllowed(stats.error) ? (
        <QueryError
          error={stats.error}
          title="Couldn’t load job counts"
          retry={() => void stats.refetch()}
          retrying={stats.isFetching}
        />
      ) : null}
      {message ? <Notice>{message}</Notice> : null}
      {pinned.length ? (
        <Section
          title="Stuck jobs"
          hint="A job is Stuck after two failed runs in a row. Retry it once the cause is fixed."
        >
          <EntryList label="Stuck jobs">
            {pinned.map((job) => (
              <JobRow key={job.id} job={job} />
            ))}
          </EntryList>
        </Section>
      ) : null}
      <div className="space-y-2">
        {jobs.error ? (
          <QueryError
            error={jobs.error}
            title="Couldn’t load jobs for this plan"
            retry={() => void jobs.refetch()}
            retrying={jobs.isFetching}
          />
        ) : null}
        {jobs.data && !rows.length && !pinned.length ? (
          <p className="text-sm text-muted-foreground">
            {state ? 'No matching jobs.' : 'No jobs here yet.'}
          </p>
        ) : null}
        <EntryList label="Plan jobs">
          {rows.map((job) => (
            <JobRow key={job.id} job={job} />
          ))}
        </EntryList>
        {jobs.hasNextPage ? (
          <Button disabled={jobs.isFetchingNextPage} onClick={() => void jobs.fetchNextPage()}>
            More jobs
          </Button>
        ) : null}
      </div>
    </section>
  );
}

function RetryJobs({
  count: total,
  plan,
  version,
  onComplete,
}: {
  count: number;
  plan: string;
  version: string;
  onComplete: (n: number) => Promise<void>;
}) {
  const retry = useMutation({
    mutationFn: () => api.retryJobPlanJobs(plan, version),
    onSuccess: (result) => onComplete(result.affectedJobs),
  });
  return (
    <div>
      <Button touch disabled={retry.isPending} onClick={() => retry.mutate()}>
        {retry.isPending ? 'Retrying…' : `Retry ${count(total, 'stuck job')}`}
      </Button>
      {retry.error && <Notice error>{retry.error.message}</Notice>}
    </div>
  );
}

const stateFilters = [
  undefined,
  'running',
  'waiting',
  'needs_you',
  'stuck',
  'done',
  'stopped',
  'expired',
] as const;

const activeGrant = (plan: JobPlanDetail) =>
  plan.versions.find(({ id }) => id === plan.activeVersionId)?.grantCeiling ?? { tools: [] };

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
  const objectOf = (trigger: JobTrigger | undefined) =>
    trigger?.source.kind === 'schedule' ? trigger.source.records?.objectTypeId : undefined;
  return (
    <section className="space-y-2" aria-label="Recent checks for matching records">
      <h2 className="font-semibold">Recent checks for matching records</h2>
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
          const objectId = objectOf(plan.triggers.find(({ id }) => id === sweep.triggerId));
          const records = (n: number) => countOf(objects, objectId, n);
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

function VersionReview({ plan, version }: { plan: JobPlanDetail; version: JobPlanVersion }) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const queryKey = jobsKey(session.workspace.id);
  const { objects } = useJobWords();
  const approve = useMutation({
    mutationFn: () =>
      approveWithConsent(plan.id, version, () =>
        api.approveJobPlanVersion(plan.id, version.id, plan.activeVersionId),
      ),
    onSettled: () => client.invalidateQueries({ queryKey }),
  });
  const consent = useMutation({
    mutationFn: (digest: string) => api.consentJobPlanVersion(plan.id, version.id, digest),
    onSettled: () => client.invalidateQueries({ queryKey }),
  });
  const valid = version.validation.status === 'valid';
  const ready = valid && !version.approvedAt && !version.withdrawnAt && plan.status !== 'archived';
  const active = plan.activeVersionId === version.id;
  const grant = version.consent;
  const withConsent = canGrantConsent(grant);
  const canApprove = ready && plan.kind === 'shared' && canMutate(session, 'admin');
  const error = approve.error ?? consent.error;
  const noun = sendNoun(version.grantCeiling);
  const status =
    ready && grant && !grant.granted && !grant.canGrant
      ? `Waiting for account access from ${grant.member}`
      : version.withdrawnAt
        ? 'Withdrawn'
        : version.validation.status === 'pending'
          ? 'Checking the plan…'
          : undefined;
  if (version.reviewDraftId && ready && plan.kind === 'shared')
    return <StoredJobDraftCard draftId={version.reviewDraftId} standalone />;
  return (
    <section className="space-y-2" aria-label={`Version ${version.number}`}>
      {!valid && !!version.validation.problems?.length && (
        <Notice error>
          <ul>
            {[...new Set(version.validation.problems)].map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </Notice>
      )}
      <JobApproval
        embedded
        details={{
          title: `Version ${version.number}`,
          name: version.name,
          description: version.description,
          goal: version.goal,
          completion: version.completionCriteria,
          rules: rulesText(version.rules, objects, noun),
          source: version.source,
          member: grant?.member ?? 'The member who starts the job',
          accounts: grant?.accounts,
          access: version.access,
          limits: version.limits,
          sendNoun: noun,
        }}
        error={error?.message}
        status={status}
        actions={
          <>
            {ready && !canApprove && withConsent ? (
              <Button
                disabled={consent.isPending || consent.isSuccess}
                onClick={() => consent.mutate(grant.bindingDigest)}
              >
                Consent to use my account
              </Button>
            ) : null}
            {canApprove ? (
              <Button
                variant="primary"
                disabled={
                  approve.isPending ||
                  approve.isSuccess ||
                  (!!grant && !grant.granted && !grant.canGrant)
                }
                onClick={() => approve.mutate()}
              >
                {approve.isPending ? 'Approving…' : approveLabel(withConsent)}
              </Button>
            ) : null}
            {approve.isSuccess && active && (
              <Link
                className="underline"
                to="/jobs/plans/$planId"
                params={{ planId: plan.id }}
                search={{}}
              >
                View plan
              </Link>
            )}
            <JobVersionControls
              version={version}
              canEdit={plan.canEdit === true}
              activeWhilePaused={active && plan.status === 'paused'}
            />
          </>
        }
      />
    </section>
  );
}
