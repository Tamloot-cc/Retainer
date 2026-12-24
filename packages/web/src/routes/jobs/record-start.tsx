import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import {
  inputSchema,
  type JobBulkPrepareInput,
  type JobPlanVersion,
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
import { Link } from '@tanstack/react-router';
import { Play, UserRound } from 'lucide-react';
import { useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { EntryList } from '../../ui/entry.js';
import { ActionGroup, Button, Loading, Notice, Section } from '../../ui/index.js';
import { OperationFailure } from '../automations/failure.js';
import { byCursor } from '../state.js';
import { JobBatchApproval, JobBatchStarted } from './batch-approval.js';
import { linkClass } from './decision.js';
import { JobDialog } from './dialog.js';
import { JobInputForm } from './input-fields.js';
import { jobsKey, useVersionWords } from './model.js';
import { shortLimitsText } from './plain.js';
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
  const { t } = useLingui();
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
  const updated =
    reviewChanged && !pending && !start.isError
      ? t`This changed. Check it again before you start it.`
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
            <JobBatchStarted undoable receipt={start.data} records={review.evidence.records} />
            <ActionGroup className="justify-end">
              <Button touch type="button" onClick={onClose}>
                <Trans>Done</Trans>
              </Button>
            </ActionGroup>
          </div>
        ) : inline && review ? (
          <>
            <div className="flex items-center gap-2 text-sm font-medium wrap-anywhere">
              <UserRound size={15} aria-hidden className="shrink-0 text-muted-foreground" />
              <bdi>{review.evidence.records[0]?.label ?? t`Untitled record`}</bdi>
            </div>
            <JobInputForm
              schema={schema.data}
              disabled={pending || start.isError}
              onSubmit={submit}
            >
              <RecordJobSummary evidence={review.evidence} version={version} />
              {prepare.error && <Notice error>{<OperationFailure error={prepare.error} />}</Notice>}
              {updated && <Notice>{updated}</Notice>}
              {start.error && <Notice error>{<OperationFailure error={start.error} />}</Notice>}
              <ActionGroup className="sticky -bottom-1 justify-end border-t border-border bg-background pt-3">
                <Button variant="ghost" disabled={pending} onClick={onClose}>
                  <Trans>Cancel</Trans>
                </Button>
                {start.isError ? (
                  <Button
                    variant="primary"
                    disabled={pending}
                    onClick={approvalChanged ? reviewAgain : () => start.mutate(start.variables)}
                  >
                    {approvalChanged ? t`Review again` : t`Try again`}
                  </Button>
                ) : (
                  <Button variant="primary" type="submit" disabled={pending}>
                    {pending ? t`Starting…` : t`Start`}
                  </Button>
                )}
              </ActionGroup>
            </JobInputForm>
          </>
        ) : review ? (
          <JobBatchApproval
            evidence={review.evidence}
            version={version}
            pending={pending}
            error={prepare.error ?? start.error}
            startLabel={approvalChanged ? t`Review again` : undefined}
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
                {noFields || start.isError ? t`Cancel` : t`Edit inputs`}
              </Button>
            }
          />
        ) : null}
        <div hidden={!!review} className="space-y-3">
          {recordIds.length > maxJobBatchSize ? (
            <Notice error>
              <Trans>Select up to</Trans> {maxJobBatchSize} <Trans>records at a time.</Trans>
            </Notice>
          ) : plan.isPending ? (
            <Notice>
              <Trans>Loading questions…</Trans>
            </Notice>
          ) : plan.error ? (
            <Notice error>{<OperationFailure error={plan.error} read />}</Notice>
          ) : !schema.success ? (
            <Notice error>
              <Trans>This action changed. Close this window and open the current one.</Trans>
            </Notice>
          ) : noFields || inline ? (
            automatic.error ? (
              <>
                <Notice error>{<OperationFailure error={automatic.error} />}</Notice>
                <Button touch onClick={() => void automatic.refetch()}>
                  <Trans>Try again</Trans>
                </Button>
              </>
            ) : (
              <Loading>{t`Preparing…`}</Loading>
            )
          ) : (
            <JobInputForm schema={schema.data} onSubmit={submit} disabled={pending}>
              {prepare.error ? (
                <Notice error>{<OperationFailure error={prepare.error} />}</Notice>
              ) : null}
              <ActionGroup className="justify-end">
                <Button variant="ghost" disabled={pending} onClick={onClose}>
                  <Trans>Cancel</Trans>
                </Button>
                <Button variant="primary" type="submit" disabled={prepare.isPending}>
                  {prepare.isPending
                    ? t`Preparing…`
                    : jobCount === 1
                      ? t`Review`
                      : t`Review all ${jobCount}`}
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

/** What the job does and whose account it uses, above the button that starts it. */
function RecordJobSummary({
  evidence,
  version,
}: {
  evidence: PreparedJobBatch;
  version: JobPlanVersion | undefined;
}) {
  const { i18n } = useLingui();
  const { member, accounts, description, goal, limits } = evidence;
  const words = useVersionWords(version);
  return (
    <div className="flex flex-col gap-2 text-sm text-muted-foreground wrap-anywhere">
      <p>
        <Trans>From</Trans> <bdi>{member.name}</bdi>
        <Trans>’s account</Trans>
        {accounts.length ? (
          <>
            {' ('}
            <bdi>{accounts.map(({ label }) => label).join(', ')}</bdi>)
          </>
        ) : null}
      </p>
      <p dir="auto">
        {description || goal} {shortLimitsText(limits, words.send, i18n)}{' '}
        <Link
          className={linkClass}
          to="/automations/$id"
          params={{ id: evidence.planId }}
          search={{ tab: 'setup' }}
          target="_blank"
        >
          <Trans>How it works</Trans>
        </Link>
      </p>
      {/* Who hears from it is decided here, so it is never only behind the link. */}
      {words.abilities.length ? <p>{words.abilities.join(' ')}</p> : null}
    </div>
  );
}

/** The jobs working on a record: live ones first, each with its plan, state and next look. */
export function RecordJobs({ recordId }: { recordId: string }) {
  const { t } = useLingui();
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
      title={t`Automations`}
      hint={t`Automations working on this record. Open one to see everything it did. Calls and outcomes appear in the timeline.`}
    >
      <EntryList label={t`Automations on this record`}>
        {rows.map((job) => (
          <JobRow key={job.id} job={job} name="plan" />
        ))}
      </EntryList>
      {live.hasNextPage ? (
        <Button disabled={live.isFetchingNextPage} onClick={() => void live.fetchNextPage()}>
          <Trans>More in progress</Trans>
        </Button>
      ) : null}
    </Section>
  );
}
