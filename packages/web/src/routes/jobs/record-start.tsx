import { RetainerApiError } from '@retainer/sdk';
import {
  inputSchema,
  type JobBulkPrepareInput,
  type JobRecordAction,
  type PreparedJobBatch,
} from '@retainer/shared';
import {
  hashKey,
  skipToken,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { Play, UserRound } from 'lucide-react';
import { useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { EntryList } from '../../ui/entry.js';
import { ActionGroup, Button, Loading, Notice, Section } from '../../ui/index.js';
import { Instructions } from '../agent/automation.js';
import { byCursor } from '../state.js';
import { JobAccess, otherAccounts } from './approval.js';
import { JobBatchApproval, JobBatchStarted } from './batch-approval.js';
import { JobDialog } from './dialog.js';
import { JobInputForm } from './input-fields.js';
import { jobsKey } from './model.js';
import { limitsText } from './plain.js';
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
          <Play size={14} aria-hidden className="shrink-0" /> <bdi>{action.label}</bdi>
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
  const [reviewChanged, setReviewChanged] = useState(false);
  const plan = useQuery({
    queryKey: [...key, 'plan', action.planId],
    queryFn: ({ signal }) => api.jobPlan(action.planId, signal),
    enabled: recordIds.length <= maxJobBatchSize,
  });
  const version = plan.data?.versions.find(({ id }) => id === action.versionId);
  const schema = inputSchema.safeParse(version?.inputSchema);
  const noFields = schema.success && !Object.keys(schema.data.properties ?? {}).length;
  const single = recordIds.length === 1;
  // A single contact with optional inputs can be reviewed and edited in place.
  const inline = single && schema.success && !schema.data.required?.length;
  async function reviewInput(input: JobBulkPrepareInput['input']) {
    const request = { expectedVersionId: action.versionId, recordIds, input };
    return { request, evidence: await api.prepareJobBulkStart(action.planId, request) };
  }
  const automatic = useQuery({
    queryKey: [
      session.workspace.id,
      'record-review',
      requestId,
      action.planId,
      action.versionId,
      recordIds,
    ],
    enabled: (noFields || inline) && recordIds.length <= maxJobBatchSize,
    queryFn: () => reviewInput({}),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const prepare = useMutation({ mutationFn: reviewInput });
  const start = useMutation({
    mutationFn: (review: { request: JobBulkPrepareInput; evidence: PreparedJobBatch }) =>
      api.startJobsBulk(
        action.planId,
        { ...review.request, approvalProof: review.evidence.approvalProof },
        requestId,
      ),
    onSuccess: () => void client.invalidateQueries({ queryKey: key }),
  });

  const review = prepare.data ?? automatic.data;
  const pending = prepare.isPending || start.isPending;
  const approvalChanged =
    start.error instanceof RetainerApiError && start.error.code === 'job_approval_changed';
  function reviewAgain() {
    if (!start.variables || pending) return;
    prepare.mutate(start.variables.request.input, {
      onSuccess() {
        setReviewChanged(true);
        start.reset();
      },
    });
  }
  function submit(input: JobBulkPrepareInput['input']) {
    if (pending) return;
    if (!inline || !review) {
      prepare.mutate(input);
      return;
    }
    if (hashKey([input]) === hashKey([review.request.input])) {
      start.mutate(review);
      return;
    }
    // The proof covers the exact text. Only continue if the reviewed job,
    // contact, account and effects still match what was shown.
    prepare.mutate(input, {
      onSuccess(next) {
        if (sameScope(review.evidence, next.evidence)) start.mutate(next);
        else setReviewChanged(true);
      },
    });
  }
  const jobCount = review?.evidence.records.length ?? recordIds.length;
  const jobs = jobCount === 1 ? 'job' : `${jobCount} jobs`;
  const updated =
    reviewChanged && !pending && !start.isError
      ? 'Job details changed. Check the updated details above.'
      : undefined;

  return (
    <JobDialog
      title={action.label}
      layout={single ? 'reference' : 'default'}
      pending={pending}
      onClose={onClose}
    >
      <div className="min-h-0 flex flex-col gap-4 overflow-y-auto p-1 -m-1">
        {start.data && review ? (
          <div className="space-y-3">
            <JobBatchStarted receipt={start.data} records={review.evidence.records} />
            <ActionGroup className="justify-end">
              <Button touch type="button" onClick={onClose}>
                Done
              </Button>
            </ActionGroup>
          </div>
        ) : inline && review ? (
          <>
            <div className="flex items-center gap-2 text-sm font-medium wrap-anywhere">
              <UserRound size={15} aria-hidden className="shrink-0 text-muted-foreground" />
              <bdi>{review.evidence.records[0]?.label ?? 'Untitled record'}</bdi>
            </div>
            <JobInputForm
              schema={schema.data}
              disabled={pending || start.isError}
              onSubmit={submit}
            >
              <RecordJobSummary
                evidence={review.evidence}
                external={
                  !!(
                    version?.grantCeiling.calls ||
                    version?.grantCeiling.messages ||
                    version?.grantCeiling.tools.length
                  )
                }
              />
              {prepare.error && <Notice error>{prepare.error.message}</Notice>}
              {updated && <Notice>{updated}</Notice>}
              {start.error && <Notice error>{start.error.message}</Notice>}
              <ActionGroup className="sticky -bottom-1 justify-end border-t border-border bg-background pt-3">
                <Button variant="ghost" disabled={pending} onClick={onClose}>
                  Cancel
                </Button>
                {start.isError ? (
                  <Button
                    variant="primary"
                    disabled={pending}
                    onClick={approvalChanged ? reviewAgain : () => start.mutate(start.variables)}
                  >
                    {approvalChanged ? 'Review again' : 'Try again'}
                  </Button>
                ) : (
                  <Button variant="primary" type="submit" disabled={pending}>
                    {pending ? 'Starting…' : 'Start job'}
                  </Button>
                )}
              </ActionGroup>
            </JobInputForm>
          </>
        ) : review ? (
          <JobBatchApproval
            evidence={review.evidence}
            pending={pending}
            error={prepare.error ?? start.error}
            startLabel={approvalChanged ? 'Review again' : undefined}
            status={updated}
            onStart={approvalChanged ? reviewAgain : () => start.mutate(review)}
            cancel={
              <Button
                autoFocus
                disabled={pending}
                onClick={
                  noFields || start.isError
                    ? onClose
                    : () => {
                        prepare.reset();
                        start.reset();
                        setReviewChanged(false);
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
          ) : noFields || inline ? (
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
            <JobInputForm schema={schema.data} onSubmit={submit} disabled={pending}>
              {prepare.error ? <Notice error>{prepare.error.message}</Notice> : null}
              <ActionGroup className="justify-end">
                <Button variant="ghost" disabled={pending} onClick={onClose}>
                  Cancel
                </Button>
                <Button variant="primary" type="submit" disabled={prepare.isPending}>
                  {prepare.isPending ? 'Preparing…' : `Review ${jobs}`}
                </Button>
              </ActionGroup>
            </JobInputForm>
          )}
        </div>
      </div>
    </JobDialog>
  );
}

function sameScope(previous: PreparedJobBatch, next: PreparedJobBatch) {
  const scope = ({ input: _input, approvalProof: _proof, ...rest }: PreparedJobBatch) =>
    hashKey([rest]);
  return !!previous.scopeProof && scope(previous) === scope(next);
}

function RecordJobSummary({
  evidence,
  external,
}: {
  evidence: PreparedJobBatch;
  external: boolean;
}) {
  const {
    member,
    access,
    description,
    goal,
    limits,
    completionCriteria,
    name,
    instructions,
    source,
  } = evidence;
  const accounts = otherAccounts(
    evidence.accounts.map((account) => account.label),
    access,
  );
  return (
    <div className="space-y-2 text-sm wrap-anywhere">
      <div className="space-y-1 text-muted-foreground">
        <p>
          Runs as <bdi>{member.name}</bdi>
          {accounts && (
            <>
              {' '}
              · <bdi>{accounts}</bdi>
            </>
          )}
        </p>
        {external && <JobAccess access={access} />}
      </div>
      <details className="space-y-2">
        <summary className="w-fit cursor-pointer font-medium pointer-coarse:min-h-11">
          Job details
        </summary>
        <p dir="auto" className="font-medium">
          {name}
        </p>
        <div dir="auto">
          <Instructions text={description || goal} />
        </div>
        {!external && access.length > 0 && <JobAccess access={access} />}
        {description && description !== goal && <p dir="auto">{goal}</p>}
        <p>
          Finished when <bdi>{completionCriteria}</bdi>
        </p>
        <p>{limitsText(limits)}</p>
        {(source || instructions) && (
          <details>
            <summary className="w-fit cursor-pointer pointer-coarse:min-h-11">Plan code</summary>
            <pre dir="ltr" className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap text-xs">
              {source ?? instructions}
            </pre>
          </details>
        )}
      </details>
    </div>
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
      hint="Jobs working on this record. Open a Job for the full run history. Calls and outcomes appear in the timeline."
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
