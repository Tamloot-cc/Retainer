import type { JobPlanDetail, JobPlanVersion } from '@retainer/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { Button, Loading, Notice, Page, SelectMenu, Stack } from '../../ui/index.js';
import { EditWithAgent } from '../agent/automation.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { ChatThread } from '../agent/chat.js';
import { AutomationManagement } from '../automations/manage.js';
import { AutomationLink } from '../automations/page.js';
import { AutomationSetup } from '../automations/setup.js';
import { QueryError } from '../state.js';
import { JobApproval } from './approval.js';
import { JobBulkReviewCard } from './bulk-review.js';
import { jobsKey, useJobWords } from './model.js';
import { focusWords, rulesText, sendNoun } from './plain.js';
import { usePlanControls } from './plan-controls.js';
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
  const [chatId, setChatId] = useState<string>();
  const edit = useMutation({
    mutationFn: () => api.automationChat(planId),
    onSuccess: (chat) => setChatId(chat.id),
  });
  const [restoreRequest, setRestoreRequest] = useState<string>();
  const restore = useMutation({
    mutationFn: async ({ version }: { version: string; base: string }) => {
      const target = { kind: 'plan', id: planId } as const;
      const detail = await api.getAutomation(target);
      return api.prepareAutomation({
        intent: 'restore',
        target,
        expectedRevision: detail.revision,
        versionId: version,
        idempotencyKey: crypto.randomUUID(),
        note: 'Restored a previous version',
      });
    },
    onSuccess: (result) => setRestoreRequest(result.requestId),
  });
  const base =
    plan?.kind === 'shared' &&
    plan.canEdit &&
    plan.status !== 'archived' &&
    !bulkReview &&
    !selectedVersion &&
    session.agentAvailable
      ? true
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
        base ? <EditWithAgent pending={edit.isPending} onEdit={() => edit.mutate()} /> : null
      }
    >
      <Stack>
        {chatId && (
          <aside className="fixed inset-y-0 end-0 z-40 w-full bg-background border-s border-border md:w-[420px]">
            <Button touch onClick={() => setChatId(undefined)}>
              Close chat
            </Button>
            <ChatThread id={chatId} panelTitle={title} />
          </aside>
        )}
        {restoreRequest && <AutomationSetup requestId={restoreRequest} redirectDecision />}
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

function VersionReview({ version }: { plan: JobPlanDetail; version: JobPlanVersion }) {
  const { objects } = useJobWords();
  const valid = version.validation.status === 'valid';
  const grant = version.consent;
  const noun = sendNoun(version.grantCeiling);
  const status = version.withdrawnAt
    ? 'Withdrawn'
    : version.validation.status === 'pending'
      ? 'Checking the plan…'
      : undefined;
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
      {version.note && <p className="text-sm text-muted-foreground">{version.note}</p>}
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
        status={status}
      />
    </section>
  );
}
