import type { JobBulkReview, PreparedJobBatch } from '@retainer/shared';
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Badge, Button, Loading, Notice, Page } from '../../ui/index.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { QueryError } from '../state.js';
import { BatchRecords, JobBatchStarted, startJobsLabel, useBatchWords } from './batch-approval.js';
import { Decide, DecisionCard, DoneStrip, linkClass, StatusLine, Strip } from './decision.js';
import { Fact, Group } from './how.js';
import { inputRows } from './input-fields.js';
import { jobsKey } from './model.js';
import { shortLimitsText, whenText } from './plain.js';

function useBulkReview(planId: string, reviewId: string) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const key = jobsKey(session.workspace.id);
  const reviewKey = [...key, 'bulk-review', planId, reviewId];
  const review = useQuery({
    queryKey: reviewKey,
    queryFn: ({ signal }) => api.jobBulkReview(planId, reviewId, signal),
    retry: false,
  });
  const selection = review.data?.status === 'pending' ? review.data.input : undefined;
  const writable = canMutate(session);
  const approval = useQuery({
    queryKey: [...reviewKey, 'approval'],
    queryFn:
      selection && writable
        ? ({ signal }) => api.prepareJobBulkStart(planId, selection, signal)
        : skipToken,
    retry: false,
  });
  const plan = useQuery({
    queryKey: [...key, 'plan', planId],
    queryFn: ({ signal }) => api.jobPlan(planId, signal),
  });
  const confirm = useMutation({
    mutationFn: (proof: string) => api.confirmJobBulkReview(planId, reviewId, proof),
    onSuccess: (receipt) => {
      client.setQueryData<JobBulkReview>(reviewKey, (current) =>
        current ? { ...current, status: 'confirmed', receipt } : undefined,
      );
      void client.invalidateQueries({ queryKey: key });
    },
  });
  const decline = useMutation({
    mutationFn: () => api.declineJobBulkReview(planId, reviewId),
    onSuccess: () => client.invalidateQueries({ queryKey: reviewKey }),
  });
  const version = plan.data?.versions.find(({ id }) => id === approval.data?.versionId);
  // What each job can do is read from its version, so nothing starts without it.
  const unread = approval.data && !version;
  const pending =
    confirm.isPending || decline.isPending || approval.isFetching || review.isFetching;
  const declineButton = (
    <Button touch disabled={pending} onClick={() => decline.mutate()}>
      Decline
    </Button>
  );
  // What stands in for the decision until there is one to make, or once there is none.
  const instead = review.error ? (
    <QueryError
      error={review.error}
      title="Couldn’t load these jobs"
      retry={() => void review.refetch()}
      retrying={review.isFetching}
    />
  ) : !review.data ? (
    <Loading>Loading the jobs…</Loading>
  ) : review.data.receipt ? (
    <JobBatchStarted
      receipt={review.data.receipt}
      records={approval.data?.records}
      undoable={confirm.isSuccess}
    />
  ) : decline.isSuccess ? (
    <DoneStrip>Declined. Nothing started.</DoneStrip>
  ) : review.data.status === 'expired' ? (
    <DoneStrip>This is no longer open. Ask the agent to prepare it again.</DoneStrip>
  ) : !writable ? (
    <Notice>Someone who can edit this workspace can start these jobs.</Notice>
  ) : approval.error ? (
    <QueryError
      error={approval.error}
      title="Couldn’t prepare these jobs"
      retry={() => void approval.refetch()}
      retrying={approval.isFetching}
    />
  ) : unread && !plan.isPending ? (
    <div className="flex flex-col items-start gap-3">
      <QueryError
        error={plan.error ?? new Error('Its version is no longer available.')}
        title="Couldn’t load what these jobs can do"
        retry={() => void plan.refetch()}
        retrying={plan.isFetching}
      />
      {decline.error ? <Notice error>{decline.error.message}</Notice> : null}
      {declineButton}
    </div>
  ) : !approval.data || unread ? (
    <Loading>Preparing the jobs…</Loading>
  ) : null;
  return {
    evidence: approval.data,
    version,
    plan: plan.data,
    expiresAt: review.data?.expiresAt,
    instead,
    error: confirm.error ?? decline.error,
    decide: (evidence: PreparedJobBatch) => ({
      decline: declineButton,
      start: (
        <Decide disabled={pending} onClick={() => confirm.mutate(evidence.approvalProof)}>
          {startJobsLabel(evidence.records.length)}
        </Decide>
      ),
    }),
  };
}

type Review = ReturnType<typeof useBulkReview>;

/** Jobs an agent prepared for several records, as a card in its chat. */
export function JobBulkReviewCard({ planId, reviewId }: { planId: string; reviewId: string }) {
  const review = useBulkReview(planId, reviewId);
  if (review.instead || !review.evidence) return review.instead;
  return (
    <BulkCard review={review} evidence={review.evidence} planId={planId} reviewId={reviewId} />
  );
}

function BulkCard({
  review,
  evidence,
  planId,
  reviewId,
}: {
  review: Review;
  evidence: PreparedJobBatch;
  planId: string;
  reviewId: string;
}) {
  const words = useBatchWords(evidence, review.version);
  const { start, decline } = review.decide(evidence);
  return (
    <DecisionCard
      title={words.question}
      text={words.does}
      rows={[
        {
          label: words.focus.title,
          value: evidence.records.map(({ label }) => label ?? 'Untitled record').join(', '),
        },
        ...inputRows(evidence.input),
        ...(words.abilities.length ? [{ label: 'Can do', value: words.abilities.join(' ') }] : []),
        { label: `Each ${words.focus.one}`, value: shortLimitsText(evidence.limits, words.send) },
      ]}
      actions={
        <>
          {start}
          {decline}
          <Link
            className={linkClass}
            to="/jobs/plans/$planId"
            params={{ planId }}
            search={{ bulkReview: reviewId }}
          >
            Details
          </Link>
        </>
      }
    >
      {review.error ? <Notice error>{review.error.message}</Notice> : null}
    </DecisionCard>
  );
}

/** The same decision as a page: who starts, then what each job can do. */
export function JobBulkReviewPage({ planId, reviewId }: { planId: string; reviewId: string }) {
  const review = useBulkReview(planId, reviewId);
  const { evidence, instead, plan } = review;
  if (evidence && !instead) return <BulkPage review={review} evidence={evidence} planId={planId} />;
  return (
    <Page
      title="Start jobs"
      breadcrumbs={
        <AutomationBreadcrumbs planId={planId} planName={plan?.name} current="Start jobs" />
      }
    >
      {instead}
    </Page>
  );
}

function BulkPage({
  review,
  evidence,
  planId,
}: {
  review: Review;
  evidence: PreparedJobBatch;
  planId: string;
}) {
  const words = useBatchWords(evidence, review.version);
  const { start, decline } = review.decide(evidence);
  const inputs = inputRows(evidence.input);
  return (
    <Page
      breadcrumbs={
        <AutomationBreadcrumbs planId={planId} planName={evidence.name} current="Start jobs" />
      }
      title={`Start jobs for ${words.who}`}
      description={
        <StatusLine>
          <Badge tone="pending">Waiting for you</Badge>
          {review.expiresAt ? (
            <span>
              Open until {whenText(review.expiresAt, new Date()).replace(/^Today/, 'today')}
            </span>
          ) : null}
        </StatusLine>
      }
    >
      <Strip title={words.question} text={words.does}>
        {decline}
        {start}
      </Strip>
      {review.error ? <Notice error>{review.error.message}</Notice> : null}
      <section className="flex flex-col gap-3" aria-label={words.focus.title}>
        <h2 className="text-base font-semibold">{words.focus.title}</h2>
        <BatchRecords records={evidence.records} label={words.focus.title} />
      </section>
      <div className="flex max-w-[860px] flex-col gap-8">
        {inputs.length ? (
          <Group title="Starts with">
            {inputs.map(({ label, value }) => (
              <Fact key={label} label={label}>
                <p dir="auto" className="whitespace-pre-wrap wrap-anywhere">
                  {value}
                </p>
              </Fact>
            ))}
          </Group>
        ) : null}
        <Group title="What each job can do">
          {words.rows
            .filter(({ group }) => group === 'can')
            .map(({ key, label, lines }) => (
              <Fact key={key} label={label}>
                {lines.map((line) => (
                  <p key={line} dir="auto" className="whitespace-pre-line wrap-anywhere">
                    {line}
                  </p>
                ))}
              </Fact>
            ))}
        </Group>
        <p className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-border pt-4 text-sm">
          <span className="text-muted-foreground">
            {review.version ? `Version ${review.version.number} of ` : ''}
            <bdi>{evidence.name}</bdi>
          </span>
          <Link
            className={linkClass}
            to="/jobs/plans/$planId"
            params={{ planId }}
            search={{ tab: 'how' }}
          >
            How it works
          </Link>
        </p>
      </div>
    </Page>
  );
}
