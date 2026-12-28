import { Plural, Trans } from '@lingui/react/macro';
import type { PageDetail } from '@retainer/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, hasScope, useWorkspace } from '../../api/client.js';
import { Button } from '../../ui/index.js';
import { useReport } from '../state.js';
import { PagesFailure, PageWarnings, pagesKey } from './shared.js';

/** Makes the draft live for everyone. Nothing when it already is, or before the first share. */
export function PublishButton({ page }: { page: PageDetail }) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const report = useReport();
  const refresh = () => client.invalidateQueries({ queryKey: pagesKey(session.workspace.id) });
  const publish = useMutation({
    mutationFn: () => api.publishPage(page.id, page.revision),
    onSuccess: async ({ linkCount, warnings }) => {
      await refresh();
      report(
        <span>
          {linkCount ? (
            <Trans>
              Published. <Plural value={linkCount} one="# link shows" other="# links show" /> it
              now.
            </Trans>
          ) : (
            <Trans>Published.</Trans>
          )}
          <PageWarnings warnings={warnings} />
        </span>,
      );
    },
    onError: (error) => {
      void refresh();
      report(<PagesFailure error={error} />, { error: true });
    },
  });
  const paused = page.state === 'unpublished';
  if (!hasScope(session, 'write') || !(paused || (page.version && page.unpublishedChanges)))
    return null;
  return (
    <Button
      variant={paused ? 'primary' : 'outline'}
      touch
      disabled={!session.pagesAvailable || publish.isPending}
      onClick={() => publish.mutate()}
    >
      {paused ? <Trans>Publish</Trans> : <Trans>Publish changes</Trans>}
    </Button>
  );
}
