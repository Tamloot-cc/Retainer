import { Plural, Trans, useLingui } from '@lingui/react/macro';
import type { PageSummary } from '@retainer/shared';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Ellipsis, FileText, Plus } from 'lucide-react';
import { useState } from 'react';
import { api, hasScope, useWorkspace } from '../../api/client.js';
import { readWithStaleData } from '../../api/read-errors.js';
import { useUiFormat } from '../../locales/format.js';
import { Button, Empty, Loading, Page, RelativeTime } from '../../ui/index.js';
import { Menu, MenuAction } from '../../ui/menu.js';
import { MetaDot } from '../../ui/review.js';
import { canStart } from '../agent/chats-search.js';
import { byCursor, objectByName, QueryError, ReadMore } from '../state.js';
import { NewPageDialog } from './agent-prompt.js';
import {
  PageStateBadges,
  PagesFailure,
  PagesNotConfigured,
  pagesKey,
  usePagesSearch,
} from './shared.js';

export function PagesPage() {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const { search, setSearch } = usePagesSearch();
  const deleted = !!search.deleted;
  const [creating, setCreating] = useState(false);
  return (
    <Page
      title={t`Pages`}
      icon={<FileText size={16} />}
      actions={
        <>
          {hasScope(session, 'write') ? <NewPage onCopy={() => setCreating(true)} /> : null}
          {deleted ? null : (
            <Menu
              label={t`More`}
              align="end"
              trigger={
                <Button variant="ghost" size="iconSmall" aria-label={t`More`} touch>
                  <Ellipsis size={16} />
                </Button>
              }
            >
              <MenuAction onSelect={() => setSearch({ deleted: true })}>
                <Trans>Show deleted pages</Trans>
              </MenuAction>
            </Menu>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {session.pagesAvailable ? null : <PagesNotConfigured />}
        {deleted ? (
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span className="font-medium">
              <Trans>Deleted pages</Trans>
            </span>
            <Button size="small" touch onClick={() => setSearch({ deleted: undefined })}>
              <Trans>Back to pages</Trans>
            </Button>
          </div>
        ) : null}
        <PageList deleted={deleted} />
      </div>
      {creating ? <NewPageDialog onClose={() => setCreating(false)} /> : null}
    </Page>
  );
}

/** Starts a chat with the workspace's agent, or without one gives words for the person's own. */
function NewPage({ onCopy }: { onCopy: () => void }) {
  const { session } = useWorkspace();
  const label = (
    <>
      <Plus size={14} aria-hidden /> <Trans>New page</Trans>
    </>
  );
  return canStart('page', session) ? (
    <Button asChild touch>
      <Link to="/chat" search={{ new: 'page' }}>
        {label}
      </Link>
    </Button>
  ) : (
    <Button touch onClick={onCopy}>
      {label}
    </Button>
  );
}

function PageList({ deleted }: { deleted: boolean }) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const list = useInfiniteQuery({
    queryKey: [...pagesKey(session.workspace.id), 'list', deleted],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.pages({
          deleted: deleted || undefined,
          cursor: context.pageParam,
          signal: context.signal,
        }),
      ),
    ...byCursor,
  });
  const items = list.data?.pages.flatMap((part) => part.items) ?? [];
  return (
    <>
      {list.error && !list.isFetchNextPageError ? (
        <QueryError
          error={list.error}
          title={list.data ? t`Couldn’t refresh pages` : t`Couldn’t load pages`}
          stale={list.data ? t`Showing the last loaded pages.` : undefined}
          retry={() => void list.refetch()}
          retrying={list.isFetching}
        />
      ) : null}
      {list.isPending ? (
        <Loading>
          <Trans>Loading pages…</Trans>
        </Loading>
      ) : items.length ? (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {items.map((page) =>
            page.deleted ? (
              <DeletedRow key={page.id} page={page} />
            ) : (
              <PageRow key={page.id} page={page} />
            ),
          )}
        </ul>
      ) : list.isSuccess ? (
        <Empty title={deleted ? t`No deleted pages` : t`No pages yet`} />
      ) : null}
      <ReadMore query={list} label={t`Show more pages`} failure={t`Couldn’t load more pages`} />
    </>
  );
}

function PageRow({ page }: { page: PageSummary }) {
  const { t } = useLingui();
  const { schema } = useWorkspace();
  const { object, linkCount, submissionCount } = page;
  return (
    <li>
      <Link
        to="/pages/$id"
        params={{ id: page.id }}
        className="grid gap-1 px-4 py-3 text-sm hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
      >
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="min-w-0 flex-1 basis-40 font-medium wrap-anywhere">
            <bdi>{page.title}</bdi>
          </span>
          <PageStateBadges page={page} />
          <span className="text-xs text-muted-foreground">
            <RelativeTime at={page.updatedAt} />
          </span>
        </span>
        <span className="flex flex-wrap gap-x-1.5 text-xs text-muted-foreground">
          <bdi>
            {object ? (objectByName(schema, object)?.labelSingular ?? object) : t`Everyone`}
          </bdi>
          <MetaDot />
          <span>
            {!linkCount ? (
              <Trans>Not shared yet</Trans>
            ) : object ? (
              t`Shared with ${linkCount}`
            ) : (
              t({ context: 'page', message: 'Shared' })
            )}
          </span>
          {submissionCount ? (
            <>
              <MetaDot />
              <span>
                <Plural value={submissionCount} one="# answer" other="# answers" />
              </span>
            </>
          ) : null}
        </span>
      </Link>
    </li>
  );
}

function DeletedRow({ page }: { page: PageSummary }) {
  const { t } = useLingui();
  const format = useUiFormat();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const restore = useMutation({
    mutationFn: () => api.restorePage(page.id),
    onSuccess: () => client.invalidateQueries({ queryKey: pagesKey(session.workspace.id) }),
  });
  const until =
    page.deleted && format.date(new Date(page.deleted.restoreBy), { dateStyle: 'medium' });
  const title = page.title;
  return (
    <li className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="font-medium wrap-anywhere" dir="auto">
          {page.title}
        </span>
        <span className="text-xs text-muted-foreground">
          {t`Can be restored until ${until}. It comes back unpublished.`}
        </span>
      </span>
      {hasScope(session, 'write') ? (
        <Button
          size="small"
          touch
          aria-label={t`Restore ${title}`}
          disabled={restore.isPending}
          onClick={() => restore.mutate()}
        >
          <Trans>Restore</Trans>
        </Button>
      ) : null}
      {restore.error ? <PagesFailure error={restore.error} /> : null}
    </li>
  );
}
