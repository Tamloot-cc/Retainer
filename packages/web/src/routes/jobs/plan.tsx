import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Navigate, useLocation, useParams, useSearch } from '@tanstack/react-router';
import { api, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { Loading, Notice, Page } from '../../ui/index.js';
import { AutomationBreadcrumbs } from '../agent/automation-breadcrumbs.js';
import { QueryError } from '../state.js';
import { JobBulkReviewPage } from './bulk-review.js';
import { useJobPlan } from './model.js';
import { PlanVersionPage } from './version-page.js';

/** One version of an automation's plan, a draft, or jobs waiting to start on it. */
export function JobPlanPage() {
  const { planId } = useParams({ from: '/jobs/plans/$planId' });
  const { bulkReview } = useSearch({ from: '/jobs/plans/$planId' });
  if (bulkReview)
    return <JobBulkReviewPage key={bulkReview} planId={planId} reviewId={bulkReview} />;
  return <PlanPage planId={planId} />;
}

function PlanPage({ planId }: { planId: string }) {
  const { t } = useLingui();
  const state = useLocation({ select: (location) => location.state });
  const { version: selected } = useSearch({ from: '/jobs/plans/$planId' });
  const { session } = useWorkspace();
  const { query, plan } = useJobPlan(planId);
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
  // Once it is on, an automation has one page of its own.
  if (plan?.kind === 'shared' && !selected && active)
    return <Navigate to="/automations/$id" params={{ id: planId }} state={state} replace />;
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
