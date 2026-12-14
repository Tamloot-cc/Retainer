import {
  JOB_SWEEP_DEFAULT_STARTS,
  type JobDraftReview,
  type JobTriggerSource,
} from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { api, useWorkspace } from '../../api/client.js';
import { ActionGroup, Badge, Button, Loading, Notice, Page, Stack } from '../../ui/index.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { automationCopy } from '../automations/copy.js';
import { QueryError } from '../state.js';
import {
  approveLabel,
  approveWithConsent,
  canGrantConsent,
  JobApproval,
  preparedDetails,
} from './approval.js';
import { jobsKey, useJobWords } from './model.js';
import { count, rulesText, scheduleText, sendNoun, triggerText } from './plain.js';
import { JobPreview } from './preview.js';
import { jobTimingCopy } from './start-window.js';
import { JobTriggers, TriggerMatches } from './triggers.js';

export function JobDraftReviewPage() {
  const { draftId } = useParams({ from: '/jobs/drafts/$draftId' });
  return (
    <Page title="Review draft" breadcrumbs={<AutomationBreadcrumbs current="Review draft" />}>
      <Stack>
        <StoredJobDraftCard draftId={draftId} standalone />
      </Stack>
    </Page>
  );
}

export function StoredJobDraftCard({
  draftId,
  standalone = false,
}: {
  draftId: string;
  standalone?: boolean;
}) {
  const { session } = useWorkspace();
  const query = useQuery({
    queryKey: [...jobsKey(session.workspace.id), 'draft', draftId],
    queryFn: ({ signal }) => api.jobDraftReview(draftId, signal),
    refetchInterval: ({ state }) =>
      !state.error && state.data?.state === 'pending' && state.data.validation.status === 'pending'
        ? 1500
        : false,
  });
  if (query.error)
    return (
      <QueryError
        error={query.error}
        title="Couldn’t load the job draft"
        retry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  if (!query.data) return <Loading>Loading job draft…</Loading>;
  return <DraftReview key={draftId} draft={query.data} standalone={standalone} />;
}

function sweepSummary(source: JobTriggerSource) {
  return source.kind === 'schedule' && source.records
    ? `${scheduleText(source.cron)} · up to ${count(source.records.maxStarts ?? JOB_SWEEP_DEFAULT_STARTS, 'job')}`
    : undefined;
}

function reviewStatus(draft: JobDraftReview) {
  const states = {
    started: 'Job started',
    superseded: 'Draft superseded',
    withdrawn: 'Draft withdrawn',
    approved: 'Version approved',
  } as const;
  if (draft.state !== 'pending') return states[draft.state];
  if (draft.stale)
    return 'The active version changed. Ask the author to read it and refine this draft.';
  if (draft.validation.status === 'invalid') return 'This version failed validation.';
  if (draft.validation.status === 'pending') return 'Checking the plan…';
  if (draft.version.consent && !draft.version.consent.granted && !draft.version.consent.canGrant)
    return `Waiting for account access from ${draft.version.consent.member}`;
  if (!draft.canApprove && !draft.canStart && !canGrantConsent(draft.version.consent))
    return draft.kind === 'shared' ? 'Waiting for admin approval' : 'Waiting for the job owner';
  return undefined;
}

function DraftReview({ draft, standalone }: { draft: JobDraftReview; standalone: boolean }) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const key = jobsKey(session.workspace.id);
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: key }),
      client.invalidateQueries({ queryKey: [session.workspace.id, 'automations'] }),
    ]);
  const { draftId, version, start } = draft;
  const replace = draft.routing?.kind === 'replace';
  const followUp = draft.proposals.find(({ input }) => input.source.kind === 'inbound_call');
  const startAt = start?.input.startAt;
  const timing = jobTimingCopy();
  const [startLabel, startingLabel] = startAt
    ? [timing.schedule, timing.scheduling]
    : ['Start job', 'Starting…'];
  const grant = version.consent;
  const prepared = useQuery({
    queryKey: [...key, 'draft', draftId, 'prepare'],
    queryFn: ({ signal }) => {
      if (!start) throw new Error('This review has no starting inputs.');
      return api.prepareJob(draft.planId, start.input, signal);
    },
    enabled: draft.canStart && !!start,
    retry: false,
  });
  const confirm = useMutation({
    mutationFn: (proof: string) => {
      if (!start) throw new Error('This review has no starting inputs.');
      return api.startJob(draft.planId, { ...start.input, approvalProof: proof }, start.requestId);
    },
    onSettled: refresh,
  });
  const approve = useMutation({
    mutationFn: () =>
      draft.separateDecisions
        ? api.approveJobDraft(draftId)
        : approveWithConsent(draft.planId, version, () => api.approveJobDraft(draftId)),
    onSettled: refresh,
  });
  const consent = useMutation({
    mutationFn: (digest: string) => api.consentJobPlanVersion(draft.planId, version.id, digest),
    onSettled: refresh,
  });
  const jobId = draft.startedJobId ?? confirm.data?.jobId;
  const sources = [
    ...(replace ? [] : draft.triggers.filter(({ status }) => status === 'enabled')),
    ...draft.proposals.filter(({ triggerId }) => !triggerId).map(({ input }) => input),
  ];
  const { objects } = useJobWords();
  const pending = draft.state === 'pending';
  const when = pending
    ? sources.map(({ source, mode, keyMode }) => ({
        text: triggerText(source, objects, mode, keyMode),
        summary: sweepSummary(source),
        note: (
          <TriggerMatches planId={draft.planId} source={source} objects={objects} predict={false} />
        ),
      }))
    : [];
  const noun = sendNoun(version.grantCeiling);
  const canConsent =
    pending && !draft.stale && draft.validation.status === 'valid' && canGrantConsent(grant);
  const currentProof = draft.canStart && !jobId && !prepared.error ? prepared.data : undefined;
  const error =
    confirm.error ?? approve.error ?? consent.error ?? (draft.canStart ? prepared.error : null);
  return (
    <div className="min-w-0 space-y-3">
      <JobApproval
        reviewing={pending}
        details={{
          title: draft.kind === 'one_off' ? 'One-off job' : 'Shared job plan',
          name: version.name,
          description: version.description,
          goal: version.goal,
          when,
          ...(start && { startAt: startAt ?? null }),
          completion: version.completionCriteria,
          source: version.source,
          member:
            draft.kind === 'shared' && !grant ? 'The member who starts the job' : draft.member.name,
          accounts: draft.accounts,
          access: version.access,
          limits: version.limits,
          sendNoun: noun,
          ...(draft.kind === 'shared' ? { rules: rulesText(version.rules, objects, noun) } : {}),
          ...(pending && draft.liveJobs ? { liveJobs: draft.liveJobs } : {}),
          ...(currentProof ? preparedDetails(currentProof) : {}),
          version: String(version.number),
          ...(draft.baseVersionId ? { baseVersion: draft.baseVersionId } : {}),
          ...(start?.input.focusRecordId
            ? { focus: start.focusLabel ?? start.input.focusRecordId }
            : {}),
        }}
        input={start?.input.input}
        status={
          jobId
            ? startAt
              ? automationCopy().states.scheduled
              : 'Job started'
            : reviewStatus(draft)
        }
        error={error?.message}
        actions={
          <>
            {pending && draft.canPreview && !jobId ? (
              <JobPreview key={version.id} version={version} />
            ) : null}
            {!standalone && !jobId && draft.state !== 'approved' ? (
              <Link
                className="inline-flex items-center underline pointer-coarse:min-h-11"
                to="/jobs/drafts/$draftId"
                params={{ draftId }}
              >
                Open review
              </Link>
            ) : null}
            {draft.state === 'approved' && <ApprovedPlanActions draft={draft} />}
            {draft.successor ? (
              <Link to="/jobs/drafts/$draftId" params={{ draftId: draft.successor.draftId }}>
                Open revised draft
              </Link>
            ) : null}
            {jobId ? (
              <Link to="/jobs/$jobId" params={{ jobId }}>
                Open job
              </Link>
            ) : null}
            {currentProof ? (
              <Button
                touch
                variant="primary"
                disabled={confirm.isPending || prepared.isFetching}
                onClick={() => confirm.mutate(currentProof.approvalProof)}
              >
                {confirm.isPending ? startingLabel : startLabel}
              </Button>
            ) : null}
            {canConsent && (!draft.canApprove || draft.separateDecisions) ? (
              <Button
                variant="primary"
                disabled={consent.isPending || consent.isSuccess}
                onClick={() => consent.mutate(grant.bindingDigest)}
              >
                Consent to use my account
              </Button>
            ) : null}
            {draft.canApprove ? (
              <Button
                variant="primary"
                disabled={
                  approve.isPending ||
                  approve.isSuccess ||
                  (!!grant && !grant.granted && (!canConsent || draft.separateDecisions))
                }
                onClick={() => approve.mutate()}
              >
                {approve.isPending
                  ? 'Approving…'
                  : approveLabel(canConsent && !draft.separateDecisions)}
              </Button>
            ) : null}
          </>
        }
      />
      {draft.routing && (
        <section className="space-y-2 text-sm" aria-label="Start rules">
          {replace ? (
            <>
              <p className="font-medium">
                Current rules stay live until you activate the replacement.
              </p>
              {draft.triggers
                .filter(({ status }) => status !== 'disabled')
                .map((rule) => (
                  <p key={rule.id}>
                    {triggerText(rule.source, objects, rule.mode, rule.keyMode).join(' ')}
                  </p>
                ))}
              <p>Replacement rules start from the activation time.</p>
              <p>
                {draft.routing.work.captured} captured calls or record changes,{' '}
                {draft.routing.work.sweeps} open sweeps, {draft.routing.work.lateCalls} calls
                awaiting logging
                {draft.routing.work.unread ? ', plus unread work' : ''}.
              </p>
              <p>
                {draft.routing.pending === 'discard'
                  ? 'Activation discards pending work on the old rules.'
                  : 'Pending work must finish dispatching before activation.'}
              </p>
            </>
          ) : (
            <p>The current start rules and their cutoffs continue with this version.</p>
          )}
          <p>Existing wake times stay scheduled. In-flight runs finish on their current version.</p>
        </section>
      )}
      {followUp?.line && (
        <p className="text-sm">
          {automationCopy().followUpLine} · <bdi dir="ltr">{followUp.line}</bdi>
        </p>
      )}
      {followUp?.overlaps && (
        <Notice>
          Another enabled event rule uses this event type. Review both plans for possible overlap.
        </Notice>
      )}
      {followUp?.conflictingPlanId && (
        <Notice error>
          This line already has follow-up.{' '}
          <Link
            className="underline"
            to="/jobs/plans/$planId"
            params={{ planId: followUp.conflictingPlanId }}
          >
            Open the existing plan
          </Link>
          .
        </Notice>
      )}
      {draft.validation.problems?.length ? (
        <Notice error>
          <ul className="list-disc space-y-1 break-words ps-5">
            {[...new Set(draft.validation.problems)].map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </Notice>
      ) : null}
      {!pending && draft.triggers.length ? (
        <JobTriggers planId={draft.planId} triggers={draft.triggers} title="Plan triggers" />
      ) : null}
    </div>
  );
}

function ApprovedPlanActions({ draft }: { draft: JobDraftReview }) {
  const { session } = useWorkspace();
  const { objects } = useJobWords();
  const client = useQueryClient();
  const proposals = draft.proposals.filter(
    (p) => !draft.triggers.some((t) => t.id === p.triggerId),
  );
  const remaining = proposals.filter((p) => !p.triggerId);
  const activate = useMutation({
    mutationFn: async (indices: number[]) => {
      const selected = draft.routing?.kind === 'replace' ? indices.slice(0, 1) : indices;
      for (const index of selected) await api.activateJobDraftTrigger(draft.draftId, index);
    },
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: jobsKey(session.workspace.id) }),
        client.invalidateQueries({ queryKey: [session.workspace.id, 'automations'] }),
      ]),
  });
  return (
    <div className="min-w-0 w-full space-y-3">
      {proposals.length > 0 && (
        <section className="space-y-1">
          <h3 className="text-sm font-semibold">Proposed triggers</h3>
          <ul className="divide-y divide-border">
            {proposals.map(({ index, input, triggerId }) => {
              const summary = sweepSummary(input.source);
              const text = triggerText(input.source, objects, input.mode, input.keyMode).join(' ');
              return (
                <li key={index} className="flex flex-wrap items-center gap-2 py-2 text-sm">
                  <div className="min-w-0 basis-40 flex-1 wrap-anywhere">
                    {summary ? (
                      <details>
                        <summary className="cursor-pointer font-medium pointer-coarse:min-h-11">
                          {summary}
                        </summary>
                        <p>{text}</p>
                      </details>
                    ) : (
                      text
                    )}
                  </div>
                  {triggerId ? (
                    <Badge>Applied</Badge>
                  ) : draft.canActivate &&
                    draft.routing?.kind !== 'replace' &&
                    remaining.length > 1 ? (
                    <Button
                      touch
                      size="small"
                      disabled={activate.isPending}
                      onClick={() => activate.mutate([index])}
                    >
                      {activate.isPending &&
                      activate.variables.length === 1 &&
                      activate.variables[0] === index
                        ? 'Enabling…'
                        : 'Enable trigger'}
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {activate.error && <Notice error>{activate.error.message}</Notice>}
      <ActionGroup className="justify-end gap-3">
        <Link
          className="inline-flex items-center text-sm underline pointer-coarse:min-h-11"
          to="/jobs/plans/$planId"
          params={{ planId: draft.planId }}
        >
          View plan
        </Link>
        {draft.canActivate && remaining.length > 0 && (
          <Button
            touch
            variant="primary"
            disabled={activate.isPending}
            onClick={() => activate.mutate(remaining.map((p) => p.index))}
          >
            {activate.isPending && activate.variables.length === remaining.length
              ? 'Enabling…'
              : draft.routing?.kind === 'replace'
                ? 'Activate replacement'
                : remaining.length === 1
                  ? remaining[0]?.input.source.kind === 'inbound_call'
                    ? automationCopy().enableFollowUp
                    : 'Enable trigger'
                  : `Enable all ${remaining.length} triggers`}
          </Button>
        )}
      </ActionGroup>
    </div>
  );
}
