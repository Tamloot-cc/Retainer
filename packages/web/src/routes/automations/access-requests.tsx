import { Trans, useLingui } from '@lingui/react/macro';
import type { AutomationAccessRequest } from '@retainer/shared';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { useSimple } from '../developer.js';
import { linkClass } from '../jobs/decision.js';

export function accessRequestsQuery(workspace: string, enabled: boolean) {
  return queryOptions({
    queryKey: [workspace, 'automations', 'access-requests'],
    queryFn: ({ signal }) => api.automationAccessRequests(signal),
    enabled,
    staleTime: 15_000,
    refetchInterval: 30_000,
    retry: false,
  });
}

export function useAccessRequests() {
  const { session, accounts, staff } = useWorkspace();
  return useQuery(
    accessRequestsQuery(session.workspace.id, !!accounts && !staff && canMutate(session)),
  );
}

export function AccountAccessRequests({ items }: { items?: AutomationAccessRequest[] }) {
  const { t } = useLingui();
  const simple = useSimple();
  if (!items?.length) return null;
  return (
    <section aria-label={t`Account access to allow`} className="space-y-2">
      {!simple && (
        <h2 className="text-sm font-semibold">
          <Trans>Account access to allow</Trans>
        </h2>
      )}
      {items.map(({ kind, candidateId, title, path }) => (
        <article
          key={`${kind}-${candidateId}`}
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-4"
        >
          <div className="min-w-0 grow">
            <h3 className="font-medium wrap-anywhere">
              {simple && (
                <>
                  <Trans>Allow this automation to use your account?</Trans> <br />
                </>
              )}
              <bdi>{title}</bdi>
            </h3>
            <p className="text-sm text-muted-foreground">
              <Trans>Needs permission to use your connected account.</Trans>
            </p>
          </div>
          <a className={linkClass} href={path}>
            <Trans>Review access</Trans>
          </a>
        </article>
      ))}
    </section>
  );
}
