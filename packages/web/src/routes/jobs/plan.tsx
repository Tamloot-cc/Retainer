import type { JobPlanDetail, JobPlanVersion, JobTrigger } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams, useSearch } from '@tanstack/react-router';
import { TimeZoneLine } from '../../accounts/time-zone.js';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Badge, Button, Loading, Notice, Page, Stack } from '../../ui/index.js';
import { QueryError } from '../state.js';
import { JobApproval } from './approval.js';
import { JobBulkReviewCard } from './bulk-review.js';
import { jobsKey } from './list.js';
import { JobPlanControls, JobVersionControls } from './plan-controls.js';
import { JobPreview } from './preview.js';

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
  const visibleVersions = (plan?.versions ?? []).filter(
    ({ id }) => !selectedVersion || id === selectedVersion,
  );
  return (
    <Page
      title={
        selectedVersion ? (visibleVersions[0]?.goal ?? 'Job plan') : (plan?.goal ?? 'Job plan')
      }
    >
      <Stack>
        <Link className="w-fit text-sm underline" to="/jobs">
          All jobs
        </Link>
        {bulkReview ? <JobBulkReviewCard planId={planId} reviewId={bulkReview} /> : null}
        {query.error ? <QueryError error={query.error} retry={() => void query.refetch()} /> : null}
        {!plan && !query.error ? <Loading>Loading job plan…</Loading> : null}
        {plan && !selectedVersion && !bulkReview ? <JobPlanControls plan={plan} /> : null}
        {plan && selectedVersion && !bulkReview ? (
          <Link
            className="w-fit text-sm underline"
            to="/jobs/plans/$planId"
            params={{ planId }}
            search={{ bulkReview, version: undefined }}
          >
            View all plan versions
          </Link>
        ) : null}
        {plan && selectedVersion && !bulkReview && !visibleVersions.length ? (
          <Notice error>This plan version is unavailable.</Notice>
        ) : null}
        {plan && !bulkReview
          ? visibleVersions.map((version) => (
              <VersionReview key={version.id} plan={plan} version={version} />
            ))
          : null}
        {plan && !selectedVersion && !bulkReview && plan.triggers.length ? (
          <Triggers planId={plan.id} triggers={plan.triggers} />
        ) : null}
      </Stack>
    </Page>
  );
}

function VersionReview({ plan, version }: { plan: JobPlanDetail; version: JobPlanVersion }) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const queryKey = jobsKey(session.workspace.id);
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
  const grant = version.consent;
  const error = approve.error ?? consent.error;
  const status = active
    ? 'Active version'
    : version.withdrawnAt
      ? 'Withdrawn'
      : version.validation.status === 'pending'
        ? 'Checking the plan in the sandbox…'
        : null;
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
          goal: version.goal,
          completion: version.completionCriteria,
          ...(version.source ? { source: version.source } : {}),
          member: grant?.member ?? 'The member who starts the job',
          ...(grant?.accounts.length ? { account: grant.accounts.join(', ') } : {}),
          permissions: version.permissions,
          limits: {
            runs: version.limits.maxRuns,
            days: version.limits.maxDays,
            sends: version.limits.maxSends,
          },
        }}
        {...(error ? { error: error.message } : status ? { status } : {})}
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
              canEdit={canMutate(session, 'admin') || plan.kind === 'one_off'}
            />
          </>
        }
      />
      {valid && !version.withdrawnAt && plan.status !== 'archived' && canMutate(session) ? (
        <JobPreview version={version} />
      ) : null}
    </section>
  );
}

function Triggers({ planId, triggers }: { planId: string; triggers: JobTrigger[] }) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const disable = useMutation({
    mutationFn: (triggerId: string) => api.disableJobTrigger(planId, triggerId),
    onSuccess: () => void client.invalidateQueries({ queryKey: jobsKey(session.workspace.id) }),
  });
  return (
    <section className="space-y-2">
      <h2 className="font-semibold">Triggers</h2>
      {triggers.some(({ source }) => source.kind === 'schedule') ? <TimeZoneLine /> : null}
      {disable.error ? <Notice error>{disable.error.message}</Notice> : null}
      <ul className="divide-y divide-border">
        {triggers.map((trigger) => {
          const source = trigger.source;
          const title =
            source.kind === 'schedule'
              ? source.cron
              : source.kind === 'record_event'
                ? 'New record activity'
                : source.operation === 'create'
                  ? 'Record created'
                  : 'Record updated';
          return (
            <li key={trigger.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
              <span>
                {title}
                {trigger.sourceLabel ? ` · ${trigger.sourceLabel}` : ''}
              </span>
              <Badge>{trigger.status}</Badge>
              {trigger.status === 'enabled' && canMutate(session, 'admin') ? (
                <Button
                  variant="outline"
                  size="small"
                  disabled={disable.isPending}
                  onClick={() => disable.mutate(trigger.id)}
                >
                  Disable
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
