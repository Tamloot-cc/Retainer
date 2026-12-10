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
import { newChat } from '../agent/first-message.js';
import { byCursor, QueryError } from '../state.js';
import { JobAccess, JobApproval } from './approval.js';
import { JobBulkReviewCard } from './bulk-review.js';
import { jobsKey, notAllowed, useJobWords } from './model.js';
import { countOf, limitsText, rulesText, sendNoun } from './plain.js';
import { JobPlanControls, JobVersionControls, PlanConfirmation } from './plan-controls.js';
import { JobPreview } from './preview.js';
import { JobRow, LiveCounts } from './state.js';
import { JobTriggers } from './triggers.js';

export function JobPlanPage() {
  const { planId } = useParams({ from: '/jobs/plans/$planId' });
  const { bulkReview, version: selectedVersion } = useSearch({ from: '/jobs/plans/$planId' });
  const { session } = useWorkspace();
  const key = jobsKey(session.workspace.id);
  const query = useQuery({
    queryKey: [...key, 'plan', planId],
    queryFn: ({ signal }) => api.jobPlan(planId, signal),
    refetchInterval: (query) =>
      query.state.data?.versions.some(({ validation }) => validation.status === 'pending')
        ? 1500
        : false,
  });
  const plan = query.data;
  const navigate = useNavigate();
  const edit = useMutation({
    mutationFn: async (base: string) =>
      newChat(
        `Help me edit the Jobs plan ${planId}, based on active version ${base}. Read the editable plan. If the active version changed, tell me before preparing an edit. Ask what I want to change.`,
      ),
    onSuccess: ({ id }) => void navigate({ to: '/chat/$id', params: { id }, search: {} }),
  });
  const base =
    plan?.kind === 'shared' &&
    plan.canEdit &&
    plan.status !== 'archived' &&
    !bulkReview &&
    session.agentAvailable
      ? plan.activeVersionId
      : null;
  const visibleVersions = (plan?.versions ?? []).filter(
    ({ id }) => !selectedVersion || id === selectedVersion,
  );
  const shown = selectedVersion ? visibleVersions[0] : plan;
  const active = plan?.versions.find(({ id }) => id === plan.activeVersionId);
  return (
    <Page
      title={shown?.name ?? 'Job plan'}
      {...(shown?.description ? { description: shown.description } : {})}
      actions={
        base ? (
          <Button variant="outline" disabled={edit.isPending} onClick={() => edit.mutate(base)}>
            Edit with the agent
          </Button>
        ) : null
      }
    >
      <Stack>
        {edit.error ? <Notice error>{edit.error.message}</Notice> : null}
        <Link className="w-fit text-sm underline" to="/jobs">
          All jobs
        </Link>
        {bulkReview ? <JobBulkReviewCard planId={planId} reviewId={bulkReview} /> : null}
        {query.error ? <QueryError error={query.error} retry={() => void query.refetch()} /> : null}
        {!plan && !query.error ? <Loading>Loading job plan…</Loading> : null}
        {plan && !bulkReview ? (
          selectedVersion ? (
            <>
              <Link
                className="w-fit text-sm underline"
                to="/jobs/plans/$planId"
                params={{ planId }}
                search={{}}
              >
                Back to the plan
              </Link>
              {!visibleVersions.length ? (
                <Notice error>This plan version is unavailable.</Notice>
              ) : null}
              {visibleVersions.map((version) => (
                <VersionReview key={version.id} plan={plan} version={version} />
              ))}
            </>
          ) : (
            <>
              <PauseBanner plan={plan} />
              <JobPlanControls plan={plan} />
              {active ? <PlanSummary version={active} /> : null}
              {plan.triggers.length ? (
                <JobTriggers planId={plan.id} triggers={plan.triggers} />
              ) : null}
              {plan.kind === 'shared' ? (
                <>
                  <PlanJobs plan={plan} />
                  {plan.triggers.some(
                    ({ source }) => source.kind === 'schedule' && source.records,
                  ) ? (
                    <PlanSweeps plan={plan} />
                  ) : null}
                </>
              ) : null}
              <section className="space-y-3" aria-label="Versions">
                <h2 className="font-semibold">Versions</h2>
                {visibleVersions.map((version) => (
                  <VersionReview key={version.id} plan={plan} version={version} />
                ))}
              </section>
            </>
          )
        ) : null}
      </Stack>
    </Page>
  );
}

/** Why a plan is paused, and how to resume it. */
function PauseBanner({ plan }: { plan: JobPlanDetail }) {
  if (plan.status !== 'paused') return null;
  return (
    <Notice warning announce={false}>
      {plan.pausedReason === 'failures' ? (
        <>
          <p className="font-medium">This plan paused itself after five runs in a row failed.</p>
          <p>
            Its jobs wait and no new job starts. Ask the agent to fix the plan, approve the fix,
            then resume: every live job continues on the fixed version.
          </p>
        </>
      ) : (
        <>
          <p className="font-medium">An admin paused this plan.</p>
          <p>Its jobs wait and no new job starts. Resume to let them run again.</p>
        </>
      )}
    </Notice>
  );
}

/** The active version in words: what each job does, when it stops, its limits and access. */
function PlanSummary({ version }: { version: JobPlanVersion }) {
  const { objects } = useJobWords();
  const noun = sendNoun(version.grantCeiling);
  const rules = rulesText(version.rules, objects, noun);
  return (
    <section className="space-y-2" aria-label="What each job does">
      <h2 className="font-semibold">What each job does</h2>
      <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[max-content_minmax(0,1fr)]">
        <dt className="font-medium">Instructions</dt>
        <dd dir="auto" className="max-h-64 overflow-auto whitespace-pre-wrap break-words">
          {version.goal}
        </dd>
        <dt className="font-medium">Finished when</dt>
        <dd dir="auto" className="whitespace-pre-wrap break-words">
          {version.completionCriteria}
        </dd>
        <dt className="font-medium">Rules</dt>
        <dd>
          {rules.length ? (
            <ul className="space-y-1">
              {rules.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          ) : (
            'None. A job stops only when it finishes or reaches a limit.'
          )}
        </dd>
        <dt className="font-medium">Limits for each job</dt>
        <dd>{limitsText(version.limits, noun)}</dd>
        <dt className="font-medium">Access</dt>
        <dd className="min-w-0 break-words">
          <JobAccess access={version.access} />
        </dd>
      </dl>
    </section>
  );
}

const endedWords = { done: 'Done', stopped: 'Stopped', expired: 'Expired' } as const;
const count = (value: number, noun: string) => `${value} ${noun}${value === 1 ? '' : 's'}`;

/** How the plan's jobs ended, grouped by outcome: "12 done: All tasks are done". */
function EndedSummary({ stats }: { stats: JobPlanStats }) {
  if (!stats.ended.length) return null;
  return (
    <ul className="space-y-1 text-sm">
      {stats.ended.map(({ state, outcome, count: n }) => (
        <li key={`${state}:${outcome}`} className="break-words">
          {n} {endedWords[state].toLowerCase()}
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
  const live = stats.data ? Object.values(stats.data.live).reduce((a, b) => a + b, 0) : 0;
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
  const rows = jobs.data?.pages.flatMap(({ items }) => items) ?? [];
  return (
    <section className="space-y-3" aria-label="Jobs">
      <h2 className="font-semibold">Jobs</h2>
      {stats.data ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <LiveCounts stats={stats.data} />
            <Badge>
              {count(stats.data.sendsLast30Days, sendNoun(activeGrant(plan)) ?? 'message')} sent or
              tried in 30 days
            </Badge>
          </div>
          <EndedSummary stats={stats.data} />
        </div>
      ) : null}
      {control && (live > 0 || stuckCount > 0) ? (
        <div className="flex flex-wrap gap-2">
          {stuckCount > 0 ? (
            <PlanConfirmation
              label={`Retry ${count(stuckCount, 'Stuck job')}`}
              variant="primary"
              description="Each Stuck job is put back in line and runs again on the active version."
              decide={async () => {
                const result = await api.retryJobPlanJobs(plan.id, control);
                setMessage(`${count(result.affectedJobs, 'job')} put back in line`);
                await refresh();
              }}
            />
          ) : null}
          {live > 0 ? (
            <PlanConfirmation
              label={`Stop ${count(live, 'live job')}`}
              description="Every live job of this plan stops now and sends nothing more. Their history stays. Triggers can still start new jobs: pause the plan to stop that too."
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
        <QueryError error={stats.error} retry={() => void stats.refetch()} />
      ) : null}
      {message ? <Notice>{message}</Notice> : null}
      {stuck.data?.items.length ? (
        <Section
          title="Stuck jobs"
          hint="A job is Stuck after two failed runs in a row. Retry it once the cause is fixed."
        >
          <EntryList label="Stuck jobs">
            {stuck.data.items.map((job) => (
              <JobRow key={job.id} job={job} />
            ))}
          </EntryList>
        </Section>
      ) : null}
      <Section title={state ? `${stateFilterWords[state]} jobs` : 'All jobs'}>
        <div className="w-fit">
          <SelectMenu
            label="Show"
            size="small"
            value={state ?? 'all'}
            options={stateFilters.map((value) => ({
              value: value ?? 'all',
              label: value ? stateFilterWords[value] : 'All jobs',
            }))}
            onChange={(value) => setState(value === 'all' ? undefined : (value as JobState))}
          />
        </div>
        {jobs.error ? <QueryError error={jobs.error} retry={() => void jobs.refetch()} /> : null}
        {jobs.data && !rows.length ? (
          <p className="text-sm text-muted-foreground">No jobs here yet.</p>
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
      </Section>
    </section>
  );
}

const stateFilters = [undefined, 'waiting', 'needs_you', 'stuck', 'done', 'stopped'] as const;
const stateFilterWords = {
  running: 'Running',
  waiting: 'Waiting',
  needs_you: 'Needs you',
  stuck: 'Stuck',
  done: 'Done',
  stopped: 'Stopped',
  expired: 'Expired',
} satisfies Record<JobState, string>;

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
        <QueryError error={sweeps.error} retry={() => void sweeps.refetch()} />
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
    mutationFn: () => api.approveJobPlanVersion(plan.id, version.id, plan.activeVersionId),
    onSuccess: () => void client.invalidateQueries({ queryKey }),
  });
  const consent = useMutation({
    mutationFn: (digest: string) => api.consentJobPlanVersion(plan.id, version.id, digest),
    onSuccess: () => void client.invalidateQueries({ queryKey }),
  });
  const valid = version.validation.status === 'valid';
  const ready = valid && !version.approvedAt && !version.withdrawnAt && plan.status !== 'archived';
  const active = plan.activeVersionId === version.id;
  const canPreview = canMutate(session) && (plan.kind !== 'one_off' || plan.canEdit === true);
  const grant = version.consent;
  const error = approve.error ?? consent.error;
  const noun = sendNoun(version.grantCeiling);
  const status = active
    ? 'Active version'
    : version.withdrawnAt
      ? 'Withdrawn'
      : version.validation.status === 'pending'
        ? 'Checking the plan in the sandbox…'
        : undefined;
  return (
    <section className="space-y-2" aria-label={`Version ${version.number}`}>
      {!valid &&
        version.validation.problems?.map((problem) => (
          <Notice error key={problem}>
            {problem}
          </Notice>
        ))}
      <JobApproval
        reviewing={ready}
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
            {ready && grant?.canGrant && !grant.granted ? (
              <Button
                disabled={consent.isPending || consent.isSuccess}
                onClick={() => consent.mutate(grant.bindingDigest)}
              >
                Consent to use my account
              </Button>
            ) : null}
            {ready && plan.kind === 'shared' && canMutate(session, 'admin') ? (
              <Button
                disabled={approve.isPending || approve.isSuccess || (!!grant && !grant.granted)}
                onClick={() => approve.mutate()}
              >
                Approve version
              </Button>
            ) : null}
            <JobVersionControls
              version={version}
              canEdit={plan.canEdit === true}
              activeWhilePaused={active && plan.status === 'paused'}
            />
          </>
        }
      />
      {valid && !version.withdrawnAt && plan.status !== 'archived' && canPreview ? (
        <JobPreview version={version} />
      ) : null}
    </section>
  );
}
