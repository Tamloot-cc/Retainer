import type { JobPlanDetail, JobPlanVersion } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { Button, Loading, Notice, Page, SelectMenu, Stack } from '../../ui/index.js';
import { EditWithAgent } from '../agent/automation.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { useStartChat } from '../agent/use-start-chat.js';
import { AutomationManagement } from '../automations/manage.js';
import { AutomationLink } from '../automations/page.js';
import { QueryError } from '../state.js';
import { approveLabel, approveWithConsent, canGrantConsent, JobApproval } from './approval.js';
import { JobBulkReviewCard } from './bulk-review.js';
import { StoredJobDraftCard } from './draft-review.js';
import { jobsKey, useJobWords } from './model.js';
import { focusWords, rulesText, sendNoun } from './plain.js';
import { JobVersionControls, usePlanControls } from './plan-controls.js';
import { PlanOverview } from './plan-overview.js';
import { JobPreview } from './preview.js';
import { PlanStatusBadge } from './state.js';
import { JobTriggers } from './triggers.js';

export function JobPlanPage() {
  const { planId } = useParams({ from: '/jobs/plans/$planId' });
  const {
    bulkReview,
    version: selectedVersion,
    tab,
    show,
  } = useSearch({ from: '/jobs/plans/$planId' });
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
  if (plan && overview && active)
    return (
      <PlanOverview
        key={plan.id}
        plan={plan}
        active={active}
        tab={tab === 'how' ? 'how' : 'people'}
        show={show === 'ended' ? 'ended' : 'live'}
        readError={
          query.error ? (
            <QueryError
              error={query.error}
              title="Couldn’t load this plan"
              retry={() => void query.refetch()}
              retrying={query.isFetching}
            />
          ) : null
        }
      />
    );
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
                <UnapprovedPlanControls plan={plan} />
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
              <JobTriggers planId={plan.id} triggers={plan.triggers} />
            ) : null}
          </>
        ) : null}
      </Stack>
    </Page>
  );
}

/** A plan with no approved version yet: its status and the controls it allows. */
function UnapprovedPlanControls({ plan }: { plan: JobPlanDetail }) {
  const { controls, feedback } = usePlanControls({
    plan,
    live: 0,
    focus: focusWords(new Map(), undefined),
  });
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <PlanStatusBadge plan={plan} />
        {controls}
      </div>
      {feedback}
    </>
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
