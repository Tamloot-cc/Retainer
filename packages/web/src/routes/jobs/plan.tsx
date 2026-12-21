import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { useParams, useSearch } from '@tanstack/react-router';
import { api, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { Loading, Notice, Page } from '../../ui/index.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { QueryError } from '../state.js';
import { JobBulkReviewPage } from './bulk-review.js';
import { jobsKey } from './model.js';
import { PlanOverview } from './plan-overview.js';
import { PlanVersionPage } from './version-page.js';

/** One automation: its own page, one of its versions, or jobs waiting to start on it. */
export function JobPlanPage() {
  const { planId } = useParams({ from: '/jobs/plans/$planId' });
  const { bulkReview } = useSearch({ from: '/jobs/plans/$planId' });
  if (bulkReview)
    return <JobBulkReviewPage key={bulkReview} planId={planId} reviewId={bulkReview} />;
  return <PlanPage planId={planId} />;
}

function PlanPage({ planId }: { planId: string }) {
  const { t } = useLingui();
  const { version: selected, tab, show } = useSearch({ from: '/jobs/plans/$planId' });
  const { session } = useWorkspace();
  const query = useQuery({
    queryKey: [...jobsKey(session.workspace.id), 'plan', planId],
    queryFn: (context) => readWithStaleData(context, () => api.jobPlan(planId, context.signal)),
    refetchInterval: (query) =>
      query.state.data?.versions.some(({ validation }) => validation.status === 'pending')
        ? 1500
        : false,
  });
  const plan = !query.error || isTransientReadError(query.error) ? query.data : undefined;
  const versions = [...(plan?.versions ?? [])].sort((a, b) => b.number - a.number);
  const active = versions.find((v) => v.id === plan?.activeVersionId);
  const version = selected
    ? versions.find((v) => v.id === selected)
    : (versions.find((v) => !v.withdrawnAt) ?? versions[0]);
  const readError = query.error ? (
    <QueryError
      error={query.error}
      title={t`Couldn’t load this automation`}
      retry={() => void query.refetch()}
      retrying={query.isFetching}
    />
  ) : null;
  if (plan && !selected && active)
    return (
      <PlanOverview
        key={plan.id}
        plan={plan}
        active={active}
        tab={tab === 'how' ? 'how' : 'people'}
        show={show === 'ended' ? 'ended' : 'live'}
        readError={readError}
      />
    );
  if (plan && version)
    return (
      <PlanVersionPage plan={plan} version={version} overview={!selected} readError={readError} />
    );
  const title = plan?.name ?? t`Automation`;
  return (
    <Page title={title} breadcrumbs={<AutomationBreadcrumbs current={title} />}>
      {readError ??
        (plan ? (
          <Notice error>
            <Trans>This version is no longer available.</Trans>
          </Notice>
        ) : (
          <Loading>
            <Trans>Loading automation…</Trans>
          </Loading>
        ))}
    </Page>
  );
}
