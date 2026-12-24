import { Trans, useLingui } from '@lingui/react/macro';
import type { JobBulkReview, PreparedJobBatch } from '@retainer/shared';
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Badge, Button, Loading, Notice, Page } from '../../ui/index.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { OperationFailure } from '../automations/failure.js';
import { QueryError } from '../state.js';
import { BatchRecords, JobBatchStarted, startJobsLabel, useBatchWords } from './batch-approval.js';
import { Decide, DecisionCard, DoneStrip, linkClass, StatusLine, Strip } from './decision.js';
import { InputFacts } from './draft-review.js';
import { Fact, Group } from './how.js';
import { jobsKey } from './model.js';
import { whenText } from './plain.js';

function useBulkReview(planId: string, reviewId: string) {
  const { t, i18n } = useLingui();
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
    onSuccess: () => client.invalidateQueries({ queryKey: reviewKey, exact: true }),
  });
  const version = plan.data?.versions.find(({ id }) => id === approval.data?.versionId);
  // What each job can do is read from its version, so nothing starts without it.
  const unread = approval.data && !version;
  const pending =
    confirm.isPending || decline.isPending || approval.isFetching || review.isFetching;
  const declineButton = (
    <Button touch disabled={pending} onClick={() => decline.mutate()}>
      <Trans>Decline</Trans>
    </Button>
  );
  // What stands in for the decision until there is one to make, or once there is none.
  const instead = review.error ? (
    <QueryError
      error={review.error}
      title={t`Couldn’t load these jobs`}
      retry={() => void review.refetch()}
      retrying={review.isFetching}
    />
  ) : !review.data ? (
    <Loading>
      <Trans>Loading the jobs…</Trans>
    </Loading>
  ) : review.data.receipt ? (
    <JobBatchStarted
      receipt={review.data.receipt}
      records={approval.data?.records}
      undoable={confirm.isSuccess}
    />
  ) : decline.isSuccess ? (
    <DoneStrip>
      <Trans>Declined. Nothing started.</Trans>
    </DoneStrip>
  ) : review.data.status === 'expired' ? (
    <DoneStrip>
      <Trans>This is no longer open. Ask the agent to prepare it again.</Trans>
    </DoneStrip>
  ) : !writable ? (
    <Notice>
      <Trans>Someone who can edit this workspace can start these jobs.</Trans>
    </Notice>
  ) : approval.error ? (
    <QueryError
      error={approval.error}
      title={t`Couldn’t prepare these jobs`}
      retry={() => void approval.refetch()}
      retrying={approval.isFetching}
    />
  ) : unread && !plan.isPending ? (
    <div className="flex flex-col items-start gap-3">
      <QueryError
        error={plan.error ?? new Error('Its version is no longer available.')}
        title={t`Couldn’t load what these jobs can do`}
        retry={() => void plan.refetch()}
        retrying={plan.isFetching}
      />
      {decline.error ? <Notice error>{<OperationFailure error={decline.error} />}</Notice> : null}
      {declineButton}
    </div>
  ) : !approval.data || unread ? (
    <Loading>
      <Trans>Preparing the jobs…</Trans>
    </Loading>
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
          {startJobsLabel(evidence.records.length, i18n)}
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
  const { t } = useLingui();
  const words = useBatchWords(evidence, review.version);
  const { start, decline } = review.decide(evidence);
  return (
    <DecisionCard
      title={words.question}
      text={words.does}
      rows={[
        {
          label: words.focus.title,
          value: evidence.records.map(({ label }) => label ?? t`Untitled record`).join(', '),
        },
        ...words.summary,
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
            <Trans>Details</Trans>
          </Link>
        </>
      }
    >
      {review.error ? <Notice error>{<OperationFailure error={review.error} />}</Notice> : null}
    </DecisionCard>
  );
}

/** The same decision as a page: who starts, then what each job can do. */
export function JobBulkReviewPage({ planId, reviewId }: { planId: string; reviewId: string }) {
  const { t } = useLingui();
  const review = useBulkReview(planId, reviewId);
  const { evidence, instead, plan } = review;
  if (evidence && !instead) return <BulkPage review={review} evidence={evidence} planId={planId} />;
  return (
    <Page
      title={t`Start jobs`}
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
  const { t, i18n } = useLingui();
  const words = useBatchWords(evidence, review.version);
  const { start, decline } = review.decide(evidence);
  return (
    <Page
      breadcrumbs={
        <AutomationBreadcrumbs planId={planId} planName={evidence.name} current="Start jobs" />
      }
      title={t`Start jobs for ${words.who}`}
      description={
        <StatusLine>
          <Badge tone="pending">
            <Trans>Waiting for you</Trans>
          </Badge>
          {review.expiresAt ? (
            <span>
              {t`Open until ${whenText(review.expiresAt, new Date(), undefined, i18n, false)}`}
            </span>
          ) : null}
        </StatusLine>
      }
    >
      <Strip title={words.question} text={words.does}>
        {decline}
        {start}
      </Strip>
      {review.error ? <Notice error>{<OperationFailure error={review.error} />}</Notice> : null}
      <section className="flex flex-col gap-3" aria-label={words.focus.title}>
        <h2 className="text-base font-semibold">{words.focus.title}</h2>
        <BatchRecords records={evidence.records} label={words.focus.title} />
      </section>
      <div className="flex max-w-[860px] flex-col gap-8">
        {Object.keys(evidence.input ?? {}).length ? (
          <Group title={t`Starts with`}>
            <InputFacts input={evidence.input} />
          </Group>
        ) : null}
        <Group title={t`What each job can do`}>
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
            {review.version ? t`Version ${review.version.number} of ` : ''}
            <bdi>{evidence.name}</bdi>
          </span>
          <Link
            className={linkClass}
            to="/automations/$id"
            params={{ id: planId }}
            search={{ tab: 'setup' }}
          >
            <Trans>How it works</Trans>
          </Link>
        </p>
      </div>
    </Page>
  );
}
