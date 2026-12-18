import type { JobDraftCard, JobPlanDetail } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, Notice } from '../../ui/index.js';
import { DraftCard } from '../agent/draft-card.js';
import { JobApproval, preparedDetails } from './approval.js';
import { jobsKey } from './model.js';
import { sendNoun } from './plain.js';

function waitingMessage({
  unavailable,
  validation,
  writable,
}: {
  unavailable: boolean;
  validation: JobPlanDetail['versions'][number]['validation']['status'] | undefined;
  writable: boolean;
}) {
  if (unavailable) return 'This job plan version is unavailable.';
  if (validation === 'invalid')
    return 'This job plan failed validation. Ask the assistant to revise it.';
  if (!writable) return 'A workspace member with write access can start the job.';
  if (validation === 'pending') return 'Checking the job plan…';
  return 'Preparing the job…';
}

export function JobDraftReview({ draft }: { draft: Extract<JobDraftCard, { kind: 'job_start' }> }) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const key = jobsKey(session.workspace.id);
  const writable = canMutate(session);
  const receipt = useQuery({
    queryKey: [...key, 'start', draft.planId, draft.requestId],
    queryFn: ({ signal }) => api.jobStartReceipt(draft.planId, draft.requestId, signal),
    enabled: writable,
  });
  const versionId = draft.start.expectedVersionId;
  const pinned = (detail?: JobPlanDetail) => detail?.versions.find(({ id }) => id === versionId);
  const awaitingStart = writable && receipt.isSuccess && !receipt.data;
  const plan = useQuery({
    queryKey: [...key, 'plan', draft.planId],
    queryFn: ({ signal }) => api.jobPlan(draft.planId, signal),
    enabled: awaitingStart,
    refetchInterval: ({ state }) => {
      const version = pinned(state.data);
      return !state.error &&
        state.data?.status === 'draft' &&
        !version?.withdrawnAt &&
        version?.validation.status === 'pending'
        ? 1500
        : false;
    },
  });
  const version = pinned(plan.data);
  const validation = version?.validation.status;
  const unavailable =
    plan.data && (!version || version.withdrawnAt || plan.data.status === 'archived');
  const review = useQuery({
    queryKey: [...key, 'prepare', draft.planId, draft.requestId],
    queryFn: ({ signal }) => api.prepareJob(draft.planId, draft.start, signal),
    enabled: awaitingStart && !unavailable && validation === 'valid',
    retry: false,
  });
  const start = useMutation({
    mutationFn: (approvalProof: string) =>
      api.startJob(draft.planId, { ...draft.start, approvalProof }, draft.requestId),
    onSuccess: (data) => {
      client.setQueryData([...key, 'start', draft.planId, draft.requestId], data);
      void client.invalidateQueries({ queryKey: key });
    },
  });
  const started = start.data ?? receipt.data;
  if (started)
    return (
      <DraftCard
        actions={
          <Link to="/jobs/$jobId" params={{ jobId: started.jobId }}>
            Open job
          </Link>
        }
      >
        <Notice>Job started</Notice>
      </DraftCard>
    );
  const reviewLink = (
    <Link
      to="/jobs/plans/$planId"
      params={{ planId: draft.planId }}
      search={{ version: versionId }}
    >
      Details
    </Link>
  );
  const prepared = !unavailable && review.data;
  if (!prepared) {
    const invalid = version?.validation.status === 'invalid';
    const error = receipt.error ?? plan.error ?? review.error;
    const problems = invalid ? version.validation.problems : undefined;
    return (
      <DraftCard actions={plan.data && version ? reviewLink : undefined}>
        <Notice error={!!(error || unavailable || invalid)} announce={false}>
          {error?.message ?? waitingMessage({ unavailable: !!unavailable, validation, writable })}
          {problems?.length ? (
            <ul className="mt-2 list-disc space-y-1 break-words ps-5">
              {[...new Set(problems)].map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
          ) : null}
        </Notice>
      </DraftCard>
    );
  }
  return (
    <JobApproval
      details={{
        title: 'Start this job',
        ...preparedDetails(prepared),
        ...(version ? { sendNoun: sendNoun(version.grantCeiling) } : {}),
        ...(prepared.focus ? { focus: prepared.focus.label ?? 'Untitled record' } : {}),
      }}
      input={prepared.input}
      error={start.error?.message}
      actions={
        <>
          {reviewLink}
          <Button
            variant="primary"
            disabled={!writable || start.isPending || review.isFetching}
            onClick={() => start.mutate(prepared.approvalProof)}
          >
            {start.isPending ? 'Starting…' : 'Start job'}
          </Button>
        </>
      }
    />
  );
}
