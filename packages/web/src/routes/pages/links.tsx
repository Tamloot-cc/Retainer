import { Trans, useLingui } from '@lingui/react/macro';
import type { PageDetail, PageLink } from '@retainer/shared';
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Ellipsis } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { api, hasScope, useWorkspace } from '../../api/client.js';
import { readWithStaleData } from '../../api/read-errors.js';
import { useUiFormat } from '../../locales/format.js';
import { ActorMark } from '../../provenance/index.js';
import { ActionGroup, Button, Dialog, Empty, Input, Loading, Section } from '../../ui/index.js';
import { Menu, MenuAction, MenuLink } from '../../ui/menu.js';
import { byCursor, QueryError, ReadMore, recordTitle, useDebounced } from '../state.js';
import { useSharePage } from './share.js';
import {
  LinkStatusBadge,
  liveObject,
  PageRecordLink,
  PagesFailure,
  pagesKey,
  usePagesSearch,
} from './shared.js';

/** More links than this need a search to find someone. */
const SEARCH_FROM = 8;

/** Who has the page: each link, the record it was made for, and when it was answered. */
export function PageLinks({ page }: { page: PageDetail }) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const [search, setSearch] = useState('');
  const query = useDebounced(search.trim());
  const { linkCount, submissionCount } = page;
  const links = useInfiniteQuery({
    // The counts follow an agent's work, and take the list with them.
    queryKey: [
      ...pagesKey(session.workspace.id),
      'links',
      page.id,
      { query, linkCount, submissionCount },
    ],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.pageLinks(page.id, {
          query: query || undefined,
          cursor: context.pageParam,
          limit: 50,
          signal: context.signal,
        }),
      ),
    ...byCursor,
    placeholderData: keepPreviousData,
  });
  const items = links.data?.pages.flatMap((part) => part.items) ?? [];
  const title =
    liveObject(page) === null ? t`Links` : linkCount ? t`Shared with ${linkCount}` : t`Shared with`;
  return (
    <Section
      title={title}
      hint={t`Anyone with a link can open it. It shows the record as it is now.`}
    >
      {linkCount > SEARCH_FROM || search ? (
        <div className="max-w-sm">
          <Input
            type="search"
            touch
            aria-label={t`Find a link by name`}
            placeholder={t`Find by name`}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
      ) : null}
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
            <LinkRow key={link.id} link={link} version={page.version} />
          ))}
        </ul>
      ) : links.isSuccess ? (
        <Empty title={query ? t`No matching links` : t`Not shared yet`} />
      ) : null}
      <ReadMore query={links} label={t`Show more links`} failure={t`Couldn’t load more links`} />
    </Section>
  );
}

function LinkRow({ link, version }: { link: PageLink; version: number | null }) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const format = useUiFormat();
  const { setSearch } = usePagesSearch();
  const day = (at: string) => format.date(new Date(at), { dateStyle: 'medium' });
  const record = link.record?.record;
  const answered = link.lastAnswerAt && day(link.lastAnswerAt);
  const opens = session.pagesAvailable && link.status !== 'stopped' && (record || !link.record);
  const name = record ? (
    <bdi>{recordTitle(record, t`Untitled record`)}</bdi>
  ) : (
    <Trans>For everyone</Trans>
  );
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-sm">
      <span className="min-w-0 flex-1 basis-40 font-medium wrap-anywhere">
        {opens ? (
          <Link
            to="/pages/$id/view"
            params={{ id: link.page.id }}
            search={{
              ...(record ? { record: record.id } : {}),
              ...(version ? { version } : {}),
            }}
            className="rounded-sm hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          >
            {name}
          </Link>
        ) : link.record ? (
          <PageRecordLink record={link.record} />
        ) : (
          name
        )}
      </span>
      {link.status === 'active' ? null : <LinkStatusBadge status={link.status} />}
      {answered ? (
        <Button
          size="small"
          variant="ghost"
          touch
          onClick={() => setSearch({ tab: 'submissions', link: link.id })}
        >
          {t`Answered ${answered}`}
        </Button>
      ) : null}
      <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
        {day(link.createdAt)} <ActorMark actor={link.createdBy} />
      </span>
      <LinkActions link={link}>
        {record ? (
          <MenuLink>
            <Link to="/r/$id" params={{ id: record.id }}>
              <Trans>Open record</Trans>
            </Link>
          </MenuLink>
        ) : null}
      </LinkActions>
    </li>
  );
}

/** Copy and stop, for a link that is open. Stopping is final, so it asks once. */
export function LinkActions({ link, children }: { link: PageLink; children?: ReactNode }) {
  const { t } = useLingui();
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
  const close = () => {
    if (stop.isPending) return;
    setConfirming(false);
    stop.reset();
  };
  return (
    <span className="inline-flex items-center gap-1">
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
      <Menu
        label={t`Link actions`}
        align="end"
        trigger={
          <Button variant="ghost" size="iconSmall" aria-label={t`Link actions`} touch>
            <Ellipsis size={16} />
          </Button>
        }
      >
        {children}
        <MenuAction destructive onSelect={() => setConfirming(true)}>
          <Trans>Stop sharing</Trans>
        </MenuAction>
      </Menu>
      <Dialog
        open={confirming}
        onOpenChange={(open) => {
          if (!open) close();
        }}
        closeDisabled={stop.isPending}
        title={t`Stop this link?`}
        description={t`This address stops working for good. Sharing again makes a new one.`}
      >
        {stop.error ? <PagesFailure error={stop.error} /> : null}
        <ActionGroup className="justify-end">
          <Button touch disabled={stop.isPending} onClick={close}>
            <Trans>Cancel</Trans>
          </Button>
          <Button
            variant="destructive"
            touch
            disabled={stop.isPending}
            onClick={() => stop.mutate()}
          >
            <Trans>Stop link</Trans>
          </Button>
        </ActionGroup>
      </Dialog>
    </span>
  );
}
