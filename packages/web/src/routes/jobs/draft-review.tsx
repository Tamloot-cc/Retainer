import { JOB_SWEEP_DEFAULT_STARTS, type JobDraftReview } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { api, useWorkspace } from '../../api/client.js';
import { Badge, Button, Loading, Notice, Page, Stack } from '../../ui/index.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { QueryError } from '../state.js';
import {
  approveLabel,
  approveWithConsent,
  canGrantConsent,
  JobApproval,
  preparedDetails,
} from './approval.js';
import { jobsKey, useJobWords } from './model.js';
import { rulesText, scheduleText, sendNoun, triggerText } from './plain.js';
import { JobPreview } from './preview.js';
import { JobTriggers, TriggerMatches } from './triggers.js';

export function JobDraftReviewPage() {
  const { draftId } = useParams({ from: '/jobs/drafts/$draftId' });
  return (
    <Page
      title="Review draft"
      breadcrumbs={<AutomationBreadcrumbs kind="job" current="Review draft" />}
    >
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
  const refresh = () => client.invalidateQueries({ queryKey: key });
  const { draftId, version, start } = draft;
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
    mutationFn: () => approveWithConsent(draft.planId, version, () => api.approveJobDraft(draftId)),
    onSettled: refresh,
  });
  const consent = useMutation({
    mutationFn: (digest: string) => api.consentJobPlanVersion(draft.planId, version.id, digest),
    onSettled: refresh,
  });
  const jobId = draft.startedJobId ?? confirm.data?.jobId;
  const sources = [
    ...draft.triggers.filter(({ status }) => status === 'enabled'),
    ...draft.proposals.filter(({ triggerId }) => !triggerId).map(({ input }) => input),
  ];
  const { objects } = useJobWords();
  const pending = draft.state === 'pending';
  const when = pending
    ? sources.map(({ source, mode, keyMode }) => ({
        text: triggerText(source, objects, mode, keyMode),
        summary:
          source.kind === 'schedule' && source.records
            ? `${scheduleText(source.cron)} · up to ${source.records.maxStarts ?? JOB_SWEEP_DEFAULT_STARTS} jobs`
            : undefined,
        note: (
          <TriggerMatches planId={draft.planId} source={source} objects={objects} predict={false} />
        ),
      }))
    : [];
  const noun = sendNoun(version.grantCeiling);
  const canConsent =
    pending && !draft.stale && draft.validation.status === 'valid' && canGrantConsent(grant);
  const currentProof = draft.canStart && !jobId ? prepared.data : undefined;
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
        status={jobId ? 'Job started' : reviewStatus(draft)}
        error={error?.message}
        actions={
          <>
            {pending && draft.canPreview && !jobId ? (
              <JobPreview key={version.id} version={version} />
            ) : null}
            {!standalone ? (
              <Link
                className="inline-flex items-center underline pointer-coarse:min-h-11"
                to="/jobs/drafts/$draftId"
                params={{ draftId }}
              >
                Open review
              </Link>
            ) : null}
            {draft.state === 'approved' ? (
              <Link to="/jobs/plans/$planId" params={{ planId: draft.planId }}>
                View plan
              </Link>
            ) : null}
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
                variant="primary"
                disabled={confirm.isPending || prepared.isFetching}
                onClick={() => confirm.mutate(currentProof.approvalProof)}
              >
                {confirm.isPending ? 'Starting…' : 'Start job'}
              </Button>
            ) : null}
            {canConsent && !draft.canApprove ? (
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
                  (!!grant && !grant.granted && !canConsent)
                }
                onClick={() => approve.mutate()}
              >
                {approve.isPending ? 'Approving…' : approveLabel(canConsent)}
              </Button>
            ) : null}
          </>
        }
      />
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
      {draft.state === 'approved' && draft.proposals.length ? (
        <ProposedTriggers draft={draft} />
      ) : null}
    </div>
  );
}

function ProposedTriggers({ draft }: { draft: JobDraftReview }) {
  const { session } = useWorkspace();
  const { objects } = useJobWords();
  const client = useQueryClient();
  const proposals = draft.proposals.filter(
    (p) => !draft.triggers.some((t) => t.id === p.triggerId),
  );
  const remaining = proposals.filter((p) => !p.triggerId);
  const activate = useMutation({
    mutationFn: async (indices: number[]) => {
      for (const index of indices) await api.activateJobDraftTrigger(draft.draftId, index);
    },
    onSettled: () => client.invalidateQueries({ queryKey: jobsKey(session.workspace.id) }),
  });
  if (!proposals.length) return null;
  return (
    <section className="space-y-2">
      <h3 className="font-semibold">Proposed triggers</h3>
      {draft.canActivate && remaining.length > 1 ? (
        <Button
          touch
          variant="primary"
          disabled={activate.isPending}
          onClick={() => activate.mutate(remaining.map((p) => p.index))}
        >
          {activate.isPending ? 'Enabling…' : `Enable all ${remaining.length} triggers`}
        </Button>
      ) : null}
      {activate.error ? <Notice error>{activate.error.message}</Notice> : null}
      <ul className="divide-y divide-border">
        {proposals.map(({ index, input, triggerId }) => (
          <li key={index} className="flex flex-wrap items-center gap-2 py-2 text-sm">
            <span className="min-w-0 basis-48 flex-1 wrap-anywhere">
              {triggerText(input.source, objects, input.mode, input.keyMode).join(' ')}
            </span>
            {triggerId ? (
              <Badge>Applied</Badge>
            ) : draft.canActivate ? (
              <Button
                touch
                variant={remaining.length === 1 ? 'primary' : 'outline'}
                size="small"
                disabled={activate.isPending}
                onClick={() => activate.mutate([index])}
              >
                {activate.isPending && activate.variables.includes(index)
                  ? 'Enabling…'
                  : 'Enable trigger'}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
