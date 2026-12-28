import { Trans, useLingui } from '@lingui/react/macro';
import type { SharedPage } from '@retainer/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, useWorkspace } from '../../api/client.js';
import { copyText, Input } from '../../ui/index.js';
import { useReport } from '../state.js';
import { PagesFailure, pagesKey } from './shared.js';

/** Copies a page's one address, or its address for a record. The first share publishes the page. */
export function useSharePage() {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const report = useReport();
  return useMutation({
    mutationFn: async ({ page, record }: { page: string; record?: string | undefined }) => {
      const shared = await api.sharePage(page, record ? { record } : {});
      return { shared, copied: await copyText(shared.url) };
    },
    onSuccess: ({ shared, copied }) => {
      void client.invalidateQueries({ queryKey: pagesKey(session.workspace.id) });
      report(<ShareReport shared={shared} copied={copied} />);
    },
    onError: (error) => report(<PagesFailure error={error} />, { error: true }),
  });
}

function ShareReport({ shared, copied }: { shared: SharedPage; copied: boolean }) {
  const { t } = useLingui();
  const name = shared.record?.record?.label;
  return (
    <span className="grid gap-2">
      <span>
        {copied ? (
          name ? (
            <Trans>
              Link for <bdi>{name}</bdi> copied. Anyone with it can open the page.
            </Trans>
          ) : (
            <Trans>Link copied. Anyone with it can open the page.</Trans>
          )
        ) : (
          <Trans>Copy the link from here:</Trans>
        )}
      </span>
      {copied ? null : <Input readOnly dir="ltr" aria-label={t`Link address`} value={shared.url} />}
    </span>
  );
}
