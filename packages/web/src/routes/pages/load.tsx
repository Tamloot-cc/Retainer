import { Trans, useLingui } from '@lingui/react/macro';
import type { PageDetail } from '@retainer/shared';
import { useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { Loading, Page } from '../../ui/index.js';
import { QueryError } from '../state.js';
import { pagesKey } from './shared.js';

/** An open page follows an agent's work: each saved draft and new link shows within this time. */
export const FOLLOW_MS = 4000;

/** The page in the address, for its overview and for the screen that shows it whole. */
export function LoadedPage({
  children,
}: {
  children: (page: PageDetail, failure: ReactNode) => ReactNode;
}) {
  const { t } = useLingui();
  const { id } = useParams({ strict: false }) as { id: string };
  const { session } = useWorkspace();
  const page = useQuery({
    queryKey: [...pagesKey(session.workspace.id), 'detail', id],
    queryFn: (context) =>
      readWithStaleData(context, () => api.page(id, { signal: context.signal })),
    refetchInterval: FOLLOW_MS,
  });
  const data = !page.error || isTransientReadError(page.error) ? page.data : undefined;
  const failure = page.error ? (
    <QueryError
      error={page.error}
      title={data ? t`Couldn’t refresh this page` : t`Couldn’t load this page`}
      stale={data ? t`Showing the last loaded page.` : undefined}
      retry={() => void page.refetch()}
      retrying={page.isFetching}
    />
  ) : null;
  if (data) return children(data, failure);
  return (
    <Page title={t`Page`} eyebrow={t`Pages`} eyebrowLink={{ to: '/pages' }}>
      {failure ?? (
        <Loading>
          <Trans>Loading page…</Trans>
        </Loading>
      )}
    </Page>
  );
}
