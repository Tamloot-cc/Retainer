import type { JobDraftCard, JobPlanDetail, JobTriggerInput } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, Notice } from '../../ui/index.js';
import { DraftCard } from '../agent/draft-card.js';
import { JobApproval, preparedDetails } from './approval.js';
import { jobsKey } from './model.js';
import { scheduleText, sendNoun } from './plain.js';

export function JobDraftReview({ draft }: { draft: JobDraftCard }) {
  if (draft.kind === 'job_plan') return <JobPlanCard draft={draft} />;
  return <JobStartCard draft={draft} />;
}

function JobPlanCard({ draft }: { draft: Extract<JobDraftCard, { kind: 'job_plan' }> }) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const key = jobsKey(session.workspace.id);
  const triggers = draft.triggers ?? [];
  const admin = canMutate(session, 'admin');
  const shouldReviewTriggers = triggers.length > 0 && admin;
  const plan = useQuery({
    queryKey: [...key, 'plan', draft.planId],
    queryFn: ({ signal }) => api.jobPlan(draft.planId, signal),
    enabled: shouldReviewTriggers,
  });
  const capabilities = useQuery({
    queryKey: [...key, 'capabilities'],
    queryFn: ({ signal }) => api.jobCapabilities(signal),
    enabled: triggers.length > 0,
  });
  const enable = useMutation({
    mutationFn: async () => {
      for (const trigger of triggers) {
        await api.createJobTrigger(draft.planId, {
          ...trigger,
          expectedVersionId: draft.versionId,
        });
      }
    },
    onSettled: () => void client.invalidateQueries({ queryKey: key }),
  });
  const ready = shouldReviewTriggers && plan.data?.activeVersionId === draft.versionId;
  return (
    <DraftCard
      actions={
        <>
          <Link
            to="/jobs/plans/$planId"
            params={{ planId: draft.planId }}
            search={{ version: draft.versionId }}
          >
            Review plan
          </Link>
          {ready ? (
            <Button disabled={enable.isPending || enable.isSuccess} onClick={() => enable.mutate()}>
              {triggers.length === 1 ? 'Enable trigger' : 'Enable triggers'}
            </Button>
          ) : null}
        </>
      }
      notice={
        enable.error ? (
          <Notice error>{enable.error.message}</Notice>
        ) : enable.isSuccess ? (
          <Notice>Triggers enabled</Notice>
        ) : null
      }
    >
      <h3 dir="auto" className="break-words font-semibold">
        {draft.name ?? draft.goal}
      </h3>
      {triggers.length ? (
        <div>
          <h4 className="text-sm font-medium">Proposed triggers</h4>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-sm">
            {triggers.map((trigger) => (
              <li key={JSON.stringify(trigger)}>
                {triggerLabel(trigger.source, capabilities.data?.objects)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </DraftCard>
  );
}

export function triggerLabel(
  source: JobTriggerInput['source'],
  objects: { id: string; name: string; fields: { key: string; name: string }[] }[] | undefined,
) {
  if (source.kind === 'schedule') return scheduleText(source.cron);
  const object = objects?.find((entry) => entry.id === source.objectTypeId);
  const name = object?.name ?? 'record';
  if (source.kind === 'record_event') return `New ${name} activity`;
  const field = object?.fields.find(({ key }) => key === source.fieldKey)?.name ?? source.fieldKey;
  if (field && source.enteredValue !== undefined)
    return `${name} ${field} becomes ${String(source.enteredValue)}`;
  return `${name} ${source.operation === 'create' ? 'created' : 'updated'}`;
}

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
  return 'Preparing the Start card…';
}

function JobStartCard({ draft }: { draft: Extract<JobDraftCard, { kind: 'job_start' }> }) {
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
      Review plan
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
