import type { JobPlanDetail, JobPlanVersion } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, Loading, Notice, Page, Stack } from '../../ui/index.js';
import { newChat } from '../agent/first-message.js';
import { QueryError } from '../state.js';
import { JobApproval } from './approval.js';
import { JobBulkReviewCard } from './bulk-review.js';
import { jobsKey } from './model.js';
import { sendNoun } from './plain.js';
import { JobPlanControls, JobVersionControls } from './plan-controls.js';
import { JobPreview } from './preview.js';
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
          <>
            {selectedVersion ? (
              <Link
                className="w-fit text-sm underline"
                to="/jobs/plans/$planId"
                params={{ planId }}
                search={{}}
              >
                View all plan versions
              </Link>
            ) : (
              <JobPlanControls plan={plan} />
            )}
            {selectedVersion && !visibleVersions.length ? (
              <Notice error>This plan version is unavailable.</Notice>
            ) : null}
            {visibleVersions.map((version) => (
              <VersionReview key={version.id} plan={plan} version={version} />
            ))}
            {!selectedVersion && plan.triggers.length ? (
              <JobTriggers planId={plan.id} triggers={plan.triggers} />
            ) : null}
          </>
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
  const canPreview = canMutate(session) && (plan.kind !== 'one_off' || plan.canEdit === true);
  const grant = version.consent;
  const error = approve.error ?? consent.error;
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
          source: version.source,
          member: grant?.member ?? 'The member who starts the job',
          account: grant?.accounts.join(', '),
          access: version.access,
          limits: version.limits,
          sendNoun: sendNoun(version.grantCeiling),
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
