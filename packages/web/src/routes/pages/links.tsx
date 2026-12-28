import { Trans, useLingui } from '@lingui/react/macro';
import type { PageDetail, PageLink } from '@retainer/shared';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, hasScope, useWorkspace } from '../../api/client.js';
import { readWithStaleData } from '../../api/read-errors.js';
import { useUiFormat } from '../../locales/format.js';
import { ActorBadge } from '../../provenance/index.js';
import { ActionGroup, Button, Dialog, Empty, Loading } from '../../ui/index.js';
import { byCursor, QueryError, ReadMore } from '../state.js';
import { useSharePage } from './share.js';
import { LinkStatusBadge, PageRecordLink, PagesFailure, pagesKey } from './shared.js';

export function LinksDialog({ page, onClose }: { page: PageDetail; onClose: () => void }) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const links = useInfiniteQuery({
    queryKey: [...pagesKey(session.workspace.id), 'links', page.id],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.pageLinks(page.id, { cursor: context.pageParam, limit: 50, signal: context.signal }),
      ),
    ...byCursor,
  });
  const items = links.data?.pages.flatMap((part) => part.items) ?? [];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t`Links`}
      description={t`Anyone with a link can open it. It shows the record as it is now.`}
    >
      {links.error && !links.isFetchNextPageError ? (
        <QueryError
          error={links.error}
          title={links.data ? t`Couldn’t refresh the links` : t`Couldn’t load the links`}
          stale={links.data ? t`Showing the last loaded links.` : undefined}
          retry={() => void links.refetch()}
          retrying={links.isFetching}
        />
      ) : null}
      {links.isPending ? (
        <Loading>
          <Trans>Loading links…</Trans>
        </Loading>
      ) : items.length ? (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {items.map((link) => (
            <LinkRow key={link.id} link={link} />
          ))}
        </ul>
      ) : links.isSuccess ? (
        <Empty title={t`No links yet`} />
      ) : null}
      <ReadMore query={links} label={t`Show more links`} failure={t`Couldn’t load more links`} />
    </Dialog>
  );
}

function LinkRow({ link }: { link: PageLink }) {
  const format = useUiFormat();
  const created = format.date(new Date(link.createdAt), { dateStyle: 'medium' });
  return (
    <li className="grid gap-2 px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="min-w-0 flex-1 basis-40 font-medium wrap-anywhere">
          {link.record ? <PageRecordLink record={link.record} /> : <Trans>For everyone</Trans>}
        </span>
        <LinkStatusBadge status={link.status} />
        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          {created} <ActorBadge actor={link.createdBy} />
        </span>
      </div>
      <LinkActions link={link} />
    </li>
  );
}

/** Copy and stop, for a link that is open. Stopping is final, so it asks once. */
export function LinkActions({ link }: { link: PageLink }) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const share = useSharePage();
  const stop = useMutation({
    mutationFn: () => api.stopPageLink(link.id),
    onSuccess: () => {
      setConfirming(false);
      return client.invalidateQueries({ queryKey: pagesKey(session.workspace.id) });
    },
  });
  if (link.status === 'stopped' || !hasScope(session, 'write')) return null;
  return (
    <>
      {confirming ? (
        <div className="grid gap-2">
          <p className="text-xs text-secondary-foreground">
            <Trans>This address stops working for good. Sharing again makes a new one.</Trans>
          </p>
          <ActionGroup>
            <Button
              size="small"
              variant="destructive"
              touch
              disabled={stop.isPending}
              onClick={() => stop.mutate()}
            >
              <Trans>Stop link</Trans>
            </Button>
            <Button
              size="small"
              touch
              disabled={stop.isPending}
              onClick={() => setConfirming(false)}
            >
              <Trans>Cancel</Trans>
            </Button>
          </ActionGroup>
        </div>
      ) : (
        <ActionGroup>
          {link.status === 'active' && session.pagesAvailable ? (
            <Button
              size="small"
              touch
              disabled={share.isPending}
              onClick={() => share.mutate({ page: link.page.id, record: link.record?.id })}
            >
              <Trans>Copy link</Trans>
            </Button>
          ) : null}
          <Button size="small" variant="ghost" touch onClick={() => setConfirming(true)}>
            <Trans>Stop sharing</Trans>
          </Button>
        </ActionGroup>
      )}
      {stop.error ? <PagesFailure error={stop.error} /> : null}
    </>
  );
}
