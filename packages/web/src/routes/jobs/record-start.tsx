import {
  inputSchema,
  type JobBulkPrepareInput,
  type JobRecordAction,
  type PreparedJobBatch,
} from '@retainer/shared';
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Play } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, Notice } from '../../ui/index.js';
import { JobApproval } from './approval.js';
import { JobInputForm } from './input-fields.js';
import { jobsKey } from './list.js';

export const maxJobBatchSize = 50;

export function useJobRecordActions(objectName: string, enabled: boolean) {
  const { session } = useWorkspace();
  const key = jobsKey(session.workspace.id);
  const supported = enabled && !!objectName && session.jobsAvailable && canMutate(session);
  const capabilities = useQuery({
    queryKey: [...key, 'capabilities'],
    queryFn: ({ signal }) => api.jobCapabilities(signal),
    enabled: supported,
  });
  const objectTypeId = capabilities.data?.objects.find(({ name }) => name === objectName)?.id;
  return useQuery({
    queryKey: [...key, 'record-actions', objectTypeId],
    queryFn: objectTypeId ? ({ signal }) => api.jobRecordActions(objectTypeId, signal) : skipToken,
    enabled: supported && !!objectTypeId,
  });
}

export function JobRecordButtons({ object, recordId }: { object: string; recordId: string }) {
  const actions = useJobRecordActions(object, true);
  const [selected, setSelected] = useState<JobRecordAction>();
  return (
    <>
      {actions.data?.items.map((action) => (
        <Button key={action.planId} variant="outline" onClick={() => setSelected(action)}>
          <Play size={14} /> {action.label}
        </Button>
      ))}
      {selected ? (
        <JobRecordStart
          action={selected}
          recordIds={[recordId]}
          onClose={() => setSelected(undefined)}
        />
      ) : null}
    </>
  );
}

export function JobRecordStart({
  action,
  recordIds,
  onClose,
}: {
  action: JobRecordAction;
  recordIds: string[];
  onClose: () => void;
}) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const key = jobsKey(session.workspace.id);
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [requestId] = useState(() => crypto.randomUUID());
  const plan = useQuery({
    queryKey: [...key, 'plan', action.planId],
    queryFn: ({ signal }) => api.jobPlan(action.planId, signal),
  });
  const schema = inputSchema.safeParse(
    plan.data?.versions.find(({ id }) => id === action.versionId)?.inputSchema,
  );
  const prepare = useMutation({
    mutationFn: async (input: JobBulkPrepareInput['input']) => {
      const request = { expectedVersionId: action.versionId, recordIds, input };
      return { request, evidence: await api.prepareJobBulkStart(action.planId, request) };
    },
  });
  const start = useMutation({
    mutationFn: (review: { request: JobBulkPrepareInput; evidence: PreparedJobBatch }) =>
      api.startJobsBulk(
        action.planId,
        { ...review.request, approvalProof: review.evidence.approvalProof },
        requestId,
      ),
    onSuccess: () => void client.invalidateQueries({ queryKey: key }),
  });

  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);
  const close = () => dialog.current?.close();
  const review = prepare.data;
  const jobCount = review?.evidence.records.length ?? recordIds.length;
  const jobs = jobCount === 1 ? 'job' : `${jobCount} jobs`;
  const recordLabel = recordIds.length === 1 ? '1 record' : `${recordIds.length} records`;
  return (
    <dialog
      ref={dialog}
      aria-labelledby={title}
      onClose={onClose}
      onCancel={(event) => {
        if (start.isPending) event.preventDefault();
      }}
      className="m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-xl overflow-y-auto rounded-lg border border-border bg-popover p-5 text-foreground backdrop:bg-black/45 modal:overscroll-contain"
    >
      <h2 id={title} className="mb-3 text-lg font-semibold">
        {action.label}
      </h2>
      {start.data && review ? (
        <div className="space-y-3">
          <Notice>{jobCount === 1 ? 'Job started' : `${jobs} started`}</Notice>
          <ul className="space-y-1 text-sm">
            {start.data.items.map(({ jobId, recordId }) => (
              <li key={jobId}>
                <Link className="underline" to="/jobs/$jobId" params={{ jobId }}>
                  {review.evidence.records.find(({ id }) => id === recordId)?.label ?? 'Open job'}
                </Link>
              </li>
            ))}
          </ul>
          <Button type="button" onClick={close}>
            Done
          </Button>
        </div>
      ) : review ? (
        <JobApproval
          details={{
            title: `Start ${jobCount === 1 ? 'this job' : jobs}`,
            goal: review.evidence.goal,
            completion: review.evidence.completionCriteria,
            ...(review.evidence.instructions ? { instructions: review.evidence.instructions } : {}),
            member: review.evidence.member.name,
            ...(review.evidence.accounts.length
              ? { account: review.evidence.accounts.map(({ label }) => label).join(', ') }
              : {}),
            permissions: review.evidence.permissions,
            limits: {
              runs: review.evidence.limits.maxRuns,
              days: review.evidence.limits.maxDays,
              sends: review.evidence.limits.maxSends,
            },
          }}
          records={review.evidence.records}
          input={review.evidence.input}
          {...(start.error ? { error: start.error.message } : {})}
          actions={
            <>
              <Button
                type="button"
                variant="outline"
                autoFocus
                disabled={start.isPending}
                onClick={close}
              >
                Cancel
              </Button>
              <Button type="button" disabled={start.isPending} onClick={() => start.mutate(review)}>
                {start.isPending ? 'Starting…' : `Start ${jobs}`}
              </Button>
            </>
          }
        />
      ) : (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">Run this action on {recordLabel}.</p>
          {recordIds.length > maxJobBatchSize ? (
            <Notice error>Select up to {maxJobBatchSize} records at a time.</Notice>
          ) : plan.isPending ? (
            <Notice>Loading job inputs…</Notice>
          ) : plan.error ? (
            <Notice error>{plan.error.message}</Notice>
          ) : !schema.success ? (
            <Notice error>
              This job action changed. Close this window and open the current action.
            </Notice>
          ) : (
            <JobInputForm schema={schema.data} onSubmit={(input) => prepare.mutate(input)}>
              {prepare.error ? <Notice error>{prepare.error.message}</Notice> : null}
              <Button type="submit" disabled={prepare.isPending}>
                {prepare.isPending ? 'Preparing…' : `Review ${jobs}`}
              </Button>
            </JobInputForm>
          )}
          <Button type="button" autoFocus variant="outline" onClick={close}>
            Cancel
          </Button>
        </div>
      )}
    </dialog>
  );
}
