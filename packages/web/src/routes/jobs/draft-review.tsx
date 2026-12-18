import {
  JOB_SWEEP_DEFAULT_STARTS,
  type JobDraftReview,
  type JobTriggerSource,
} from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { ActionGroup, Button, Loading, Notice, Page, Radio, Stack } from '../../ui/index.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { automationCopy } from '../automations/copy.js';
import { QueryError } from '../state.js';
import { canGrantConsent, JobApproval, preparedDetails } from './approval.js';
import { jobsKey, useJobWords } from './model.js';
import { count, rulesText, scheduleText, sendNoun, triggerText } from './plain.js';
import { JobPreview } from './preview.js';
import { jobTimingCopy } from './start-window.js';
import { JobTriggers, TriggerMatches } from './triggers.js';

export function JobDraftReviewPage() {
  const { draftId } = useParams({ from: '/jobs/drafts/$draftId' });
  const { session } = useWorkspace();
  const query = useQuery({
    queryKey: [...jobsKey(session.workspace.id), 'draft', draftId],
    queryFn: ({ signal }) => api.jobDraftReview(draftId, signal),
  });
  const title = query.data?.version.name ?? 'Draft';
  return (
    <Page title="Details" breadcrumbs={<AutomationBreadcrumbs current={title} />}>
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
    approved: draft.activeVersionId === draft.version.id ? 'Published' : 'Ready to publish',
  } as const;
  if (draft.state !== 'pending') return states[draft.state];
  if (draft.stale)
    return 'The active version changed. Ask the author to read it and refine this draft.';
  if (draft.validation.status === 'invalid') return 'This version failed validation.';
  if (draft.validation.status === 'pending') return 'Checking the plan…';
  if (draft.publisherBlocker) return draft.publisherBlocker;
  if (draft.consentRequest === 'declined') return `${draft.member.name} declined access.`;
  if (draft.consentRequest === 'requested' && !draft.version.consent?.granted)
    return `Waiting for account access from ${draft.member.name}`;
  if (!draft.canApprove && !draft.canStart && !canGrantConsent(draft.version.consent))
    return draft.kind === 'shared'
      ? 'Ready for a workspace editor to review'
      : 'Waiting for the job owner';
  return undefined;
}

/** A decision changes the draft's Jobs data and the Automations that show it. */
function useRefreshJobs() {
  const { session } = useWorkspace();
  const client = useQueryClient();
  return () =>
    Promise.all([
      client.invalidateQueries({ queryKey: jobsKey(session.workspace.id) }),
      client.invalidateQueries({ queryKey: [session.workspace.id, 'automations'] }),
    ]);
}

type PendingWork = 'drain' | 'discard';

function PendingStarts({
  draftId,
  value,
  onChange,
  className = 'space-y-2',
}: {
  draftId: string;
  value: PendingWork | undefined;
  onChange: (choice: PendingWork) => void;
  className?: string;
}) {
  return (
    <fieldset className={className}>
      <legend>Pending starts from the current rules</legend>
      <Radio
        variant="card"
        label="Let pending starts finish"
        name={draftId}
        checked={value === 'drain'}
        onChange={() => onChange('drain')}
      />
      <Radio
        variant="card"
        label="Discard pending starts"
        name={draftId}
        checked={value === 'discard'}
        onChange={() => onChange('discard')}
      />
    </fieldset>
  );
}

function DraftReview({ draft, standalone }: { draft: JobDraftReview; standalone: boolean }) {
  const { session } = useWorkspace();
  const key = jobsKey(session.workspace.id);
  const refresh = useRefreshJobs();
  const { draftId, version, start } = draft;
  const replace = draft.routing?.kind === 'replace';
  const followUp = draft.proposals.find(({ input }) => input.source.kind === 'inbound_call');
  const followUpLine =
    followUp?.line ??
    (!replace
      ? draft.triggers.find(({ source }) => source.kind === 'inbound_call')?.sourceLabel
      : undefined);
  const startAt = start?.input.startAt;
  const timing = jobTimingCopy();
  const [startLabel, startingLabel] = startAt
    ? [timing.schedule, timing.scheduling]
    : ['Start job', 'Starting…'];
  const grant = version.consent;
  const [pendingWork, setPendingWork] = useState<PendingWork>();
  const needsAccess = !!grant && !grant.granted && !draft.reusableConsent;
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
      api.publishJobDraft(draftId, {
        allowAccess: needsAccess && grant?.canGrant ? grant.bindingDigest : undefined,
        pendingWork,
      }),
    onSettled: refresh,
  });
  const accountDecision = useMutation({
    mutationFn: (action: 'request' | 'decline') => api.decideJobDraftAccess(draftId, action),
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
    needsAccess &&
    draft.consentRequest !== 'declined' &&
    pending &&
    !draft.stale &&
    draft.validation.status === 'valid' &&
    canGrantConsent(grant);
  const decidingAccess = consent.isPending || accountDecision.isPending;
  const ownerDecision = canConsent && (!draft.canApprove || draft.consentRequest === 'requested');
  const currentProof = draft.canStart && !jobId && !prepared.error ? prepared.data : undefined;
  const error =
    confirm.error ??
    approve.error ??
    consent.error ??
    accountDecision.error ??
    (draft.canStart ? prepared.error : null);
  return (
    <div className="min-w-0 space-y-3">
      {pending && !!draft.changes?.length && (
        <section aria-label="What changed" className="space-y-1 text-sm">
          <h2 className="font-medium">What changed</h2>
          <ul className="list-disc space-y-1 ps-5">
            {draft.changes.map((change) => (
              <li key={change}>{change}</li>
            ))}
          </ul>
        </section>
      )}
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
          ...(pending && (draft.liveJobs || (draft.baseVersionId && draft.liveJobs === 0))
            ? { liveJobs: draft.liveJobs }
            : {}),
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
          draft.automationRequestId && draft.kind === 'shared' ? (
            <>
              {pending && draft.canPreview && <JobPreview key={version.id} version={version} />}
              <Link
                className="underline"
                to="/automations/decide/$requestId"
                params={{ requestId: draft.automationRequestId }}
              >
                Decision
              </Link>
            </>
          ) : (
            <>
              {!standalone && !jobId && draft.state !== 'approved' && (
                <Link
                  className="underline"
                  to="/jobs/drafts/$draftId"
                  params={{ draftId: draftId }}
                >
                  Details
                </Link>
              )}
              {pending && draft.canPreview && !jobId ? (
                <JobPreview key={version.id} version={version} />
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
              {ownerDecision && grant && (
                <>
                  {draft.consentRequest === 'requested' && (
                    <Button
                      touch
                      disabled={decidingAccess}
                      onClick={() => accountDecision.mutate('decline')}
                    >
                      Decline
                    </Button>
                  )}
                  <Button
                    touch
                    variant="primary"
                    disabled={decidingAccess}
                    onClick={() => consent.mutate(grant.bindingDigest)}
                  >
                    Allow access
                  </Button>
                </>
              )}
              {draft.canApprove && needsAccess && !canConsent && !draft.consentRequest && (
                <Button
                  touch
                  variant="primary"
                  disabled={accountDecision.isPending}
                  onClick={() => accountDecision.mutate('request')}
                >
                  Request access
                </Button>
              )}
              {draft.canApprove &&
                !ownerDecision &&
                (!needsAccess || canConsent) &&
                draft.consentRequest !== 'declined' && (
                  <>
                    {replace && (
                      <PendingStarts
                        className="basis-full space-y-2"
                        draftId={draftId}
                        value={pendingWork}
                        onChange={setPendingWork}
                      />
                    )}
                    {noun && when.length > 0 && (
                      <p className="basis-full text-sm text-muted-foreground">
                        This can send {noun} to records that match the start rules shown above.
                      </p>
                    )}
                    <Button
                      touch
                      variant="primary"
                      disabled={approve.isPending || approve.isSuccess || (replace && !pendingWork)}
                      onClick={() => approve.mutate()}
                    >
                      {approve.isPending
                        ? 'Publishing…'
                        : canConsent
                          ? 'Allow access and publish'
                          : draft.baseVersionId
                            ? 'Publish changes'
                            : 'Publish'}
                    </Button>
                  </>
                )}
            </>
          )
        }
      />
      {draft.routing && (
        <section className="space-y-2 text-sm" aria-label="Start rules">
          {replace ? (
            <>
              <p className="font-medium">
                The replacement starts at publication. Earlier events are not replayed.
              </p>
              {draft.triggers
                .filter(({ status }) => status !== 'disabled')
                .map((rule) => (
                  <p key={rule.id}>
                    {triggerText(rule.source, objects, rule.mode, rule.keyMode).join(' ')}
                  </p>
                ))}
              <p>
                {draft.routing.work.captured} captured calls or record changes,{' '}
                {draft.routing.work.sweeps} open sweeps, {draft.routing.work.lateCalls} calls
                awaiting logging
                {draft.routing.work.unread ? ', plus unread work' : ''}.
              </p>
            </>
          ) : (
            <p>The current start rules and their cutoffs continue with this version.</p>
          )}
          <p>Existing wake times stay scheduled. In-flight runs finish on their current version.</p>
        </section>
      )}
      {followUpLine && (
        <p className="text-sm">
          {automationCopy().followUpLine} · <bdi dir="ltr">{followUpLine}</bdi>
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
  const { objects } = useJobWords();
  const refresh = useRefreshJobs();
  const remaining = draft.proposals.filter(({ triggerId }) => !triggerId);
  const canPublish = draft.canActivate && remaining.length > 0;
  const replace = draft.routing?.kind === 'replace';
  const [pendingWork, setPendingWork] = useState<PendingWork>();
  const publish = useMutation({
    mutationFn: () => api.publishJobDraft(draft.draftId, { pendingWork }),
    onSettled: refresh,
  });
  return (
    <div className="w-full min-w-0 space-y-3">
      {canPublish && (
        <section className="space-y-2 text-sm">
          <h3 className="font-semibold">Start rules to publish</h3>
          <ul className="space-y-1">
            {remaining.map(({ index, input }) => (
              <li key={index}>
                {triggerText(input.source, objects, input.mode, input.keyMode).join(' ')}
              </li>
            ))}
          </ul>
          {replace && (
            <PendingStarts draftId={draft.draftId} value={pendingWork} onChange={setPendingWork} />
          )}
        </section>
      )}
      {publish.error && <Notice error>{publish.error.message}</Notice>}
      <ActionGroup className="justify-end gap-3">
        <Link
          className="inline-flex items-center text-sm underline pointer-coarse:min-h-11"
          to="/jobs/plans/$planId"
          params={{ planId: draft.planId }}
        >
          View plan
        </Link>
        {canPublish && (
          <Button
            touch
            variant="primary"
            disabled={publish.isPending || (replace && !pendingWork)}
            onClick={() => publish.mutate()}
          >
            {publish.isPending ? 'Publishing…' : 'Publish changes'}
          </Button>
        )}
      </ActionGroup>
    </div>
  );
}
