import {
  inputSchema,
  type JobBulkPrepareInput,
  type JobRecordAction,
  type PreparedJobBatch,
} from '@retainer/shared';
import {
  skipToken,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { Play } from 'lucide-react';
import { useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { EntryList } from '../../ui/entry.js';
import { ActionGroup, Button, Loading, Notice, Section } from '../../ui/index.js';
import { byCursor } from '../state.js';
import { JobBatchApproval, JobBatchStarted } from './batch-approval.js';
import { JobDialog } from './dialog.js';
import { JobInputForm } from './input-fields.js';
import { jobsKey } from './model.js';
import { JobRow } from './state.js';

const maxJobBatchSize = 50;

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
        <Button
          touch
          className="max-w-full h-auto min-h-8 py-1 whitespace-normal wrap-anywhere"
          key={action.planId}
          variant="outline"
          onClick={() => setSelected(action)}
        >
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
  const [requestId] = useState(() => crypto.randomUUID());
  const plan = useQuery({
    queryKey: [...key, 'plan', action.planId],
    queryFn: ({ signal }) => api.jobPlan(action.planId, signal),
    enabled: recordIds.length <= maxJobBatchSize,
  });
  const schema = inputSchema.safeParse(
    plan.data?.versions.find(({ id }) => id === action.versionId)?.inputSchema,
  );
  // An empty form has nothing to review. Prepare the record list directly,
  // keeping the reviewed request and proof together until Start.
  const noFields = schema.success && !Object.keys(schema.data.properties ?? {}).length;
  const automatic = useQuery({
    queryKey: [
      session.workspace.id,
      'record-review',
      requestId,
      action.planId,
      action.versionId,
      recordIds,
    ],
    enabled: noFields && recordIds.length <= maxJobBatchSize,
    queryFn: async () => {
      const request = { expectedVersionId: action.versionId, recordIds, input: {} };
      return { request, evidence: await api.prepareJobBulkStart(action.planId, request) };
    },
    staleTime: Infinity,
    retry: false,
  });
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

  const review = noFields ? automatic.data : prepare.data;
  const jobCount = review?.evidence.records.length ?? recordIds.length;
  const jobs = jobCount === 1 ? 'job' : `${jobCount} jobs`;

  return (
    <JobDialog title={action.label} pending={start.isPending} onClose={onClose}>
      {start.data && review ? (
        <div className="space-y-3">
          <JobBatchStarted receipt={start.data} records={review.evidence.records} />
          <Button touch type="button" onClick={onClose}>
            Done
          </Button>
        </div>
      ) : review ? (
        <JobBatchApproval
          evidence={review.evidence}
          pending={start.isPending}
          error={start.error}
          onStart={() => start.mutate(review)}
          cancel={
            <Button
              autoFocus
              disabled={start.isPending}
              onClick={
                noFields || start.isError
                  ? onClose
                  : () => {
                      prepare.reset();
                      start.reset();
                    }
              }
            >
              {noFields || start.isError ? 'Cancel' : 'Edit inputs'}
            </Button>
          }
        />
      ) : null}
      <div hidden={!!review} className="space-y-3">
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
        ) : noFields ? (
          automatic.error ? (
            <>
              <Notice error>{automatic.error.message}</Notice>
              <Button touch onClick={() => void automatic.refetch()}>
                Try again
              </Button>
            </>
          ) : (
            <Loading>Preparing {jobs}…</Loading>
          )
        ) : (
          <JobInputForm schema={schema.data} onSubmit={(input) => prepare.mutate(input)}>
            {prepare.error ? <Notice error>{prepare.error.message}</Notice> : null}
            <ActionGroup className="justify-end">
              <Button onClick={onClose}>Cancel</Button>
              <Button variant="primary" type="submit" disabled={prepare.isPending}>
                {prepare.isPending ? 'Preparing…' : `Review ${jobs}`}
              </Button>
            </ActionGroup>
          </JobInputForm>
        )}
      </div>
    </JobDialog>
  );
}

/** The jobs working on a record: live ones first, each with its plan, state and next look. */
export function RecordJobs({ recordId }: { recordId: string }) {
  const { session } = useWorkspace();
  const key = [...jobsKey(session.workspace.id), 'record', recordId];
  // Live jobs first, all of them; then the latest that ended.
  const live = useInfiniteQuery({
    queryKey: [...key, 'live'],
    queryFn: ({ pageParam, signal }) =>
      api.jobs({
        signal,
        focusRecordId: recordId,
        ended: false,
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
    ...byCursor,
    enabled: !!session.jobsAvailable,
  });
  const ended = useQuery({
    queryKey: [...key, 'ended'],
    queryFn: ({ signal }) => api.jobs({ signal, focusRecordId: recordId, ended: true, limit: 10 }),
    enabled: !!session.jobsAvailable,
  });
  const liveJobs = live.data?.pages.flatMap(({ items }) => items) ?? [];
  // The ended ones follow once every live job is listed.
  const rows = [...liveJobs, ...(live.hasNextPage ? [] : (ended.data?.items ?? []))];
  if (!rows.length) return null;
  return (
    <Section
      title="Jobs"
      hint="Jobs working on this record. Its emails are under Events, and what they learned is in its fields and Facts."
    >
      <EntryList label="Jobs on this record">
        {rows.map((job) => (
          <JobRow key={job.id} job={job} name="plan" />
        ))}
      </EntryList>
      {live.hasNextPage ? (
        <Button disabled={live.isFetchingNextPage} onClick={() => void live.fetchNextPage()}>
          More live jobs
        </Button>
      ) : null}
    </Section>
  );
}
