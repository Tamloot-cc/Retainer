import { Plural, Trans, useLingui } from '@lingui/react/macro';
import type { PageDetail } from '@retainer/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Ellipsis } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { api, canMutate, hasScope, useWorkspace } from '../../api/client.js';
import { useUiFormat } from '../../locales/format.js';
import { ActorMark } from '../../provenance/index.js';
import { ActionGroup, Button, copyText, Dialog, Page, Tabs } from '../../ui/index.js';
import { Menu, MenuAction } from '../../ui/menu.js';
import { EditWithAgent } from '../agent/edit-chat.js';
import { OperationFailure } from '../automations/failure.js';
import { useReport } from '../state.js';
import { AgentLine } from '../view.js';
import { PageLinks } from './links.js';
import { LoadedPage } from './load.js';
import { PageThumbnail, usePagePreview } from './preview.js';
import { PublishButton } from './publish.js';
import { RestoreReport } from './restore-report.js';
import { ShareButton } from './share.js';
import {
  liveObject,
  liveVersion,
  PageStateBadges,
  PagesFailure,
  PagesNotConfigured,
  pagesKey,
  usePagesSearch,
} from './shared.js';
import { Submissions } from './submissions.js';
import { PageVersions } from './versions.js';

/** What a page is now, who has it, and what it was before. The page itself opens from here. */
export function PagePage() {
  return (
    <LoadedPage>
      {(page, failure) => <Overview key={page.id} page={page} failure={failure} />}
    </LoadedPage>
  );
}

function Overview({ page, failure }: { page: PageDetail; failure: ReactNode }) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const navigate = useNavigate();
  const report = useReport();
  const { search, setSearch } = usePagesSearch();
  const [dialog, setDialog] = useState<'unpublish' | 'delete'>();
  const editable = hasScope(session, 'write');
  const { id, title } = page;
  const answers = search.tab === 'submissions';
  const refresh = () => client.invalidateQueries({ queryKey: pagesKey(session.workspace.id) });
  const edit = useMutation({
    mutationFn: () => api.pageChat(id),
    onSuccess: (chat) =>
      navigate({ to: '/pages/$id/view', params: { id }, search: { chat: chat.id } }),
    onError: (error) => report(<OperationFailure error={error} />, { error: true }),
  });
  const unpublish = useMutation({
    mutationFn: () => api.unpublishPage(id),
    onSuccess: () => {
      setDialog(undefined);
      return refresh();
    },
  });
  const remove = useMutation({
    mutationFn: () => api.deletePage(id),
    onSuccess: async ({ affected }) => {
      await navigate({ to: '/pages', search: {} });
      void refresh();
      const { links, submissions } = affected;
      report(
        <RestoreReport
          restore={async () => {
            await api.restorePage(id);
            await refresh();
          }}
        >
          <Trans>
            Deleted <bdi>{title}</bdi>, with <Plural value={links} one="# link" other="# links" />{' '}
            and <Plural value={submissions} one="# set of answers" other="# sets of answers" />. You
            can restore it for 30 days.
          </Trans>
        </RestoreReport>,
      );
    },
  });
  const busy = unpublish.isPending || remove.isPending;
  const close = () => {
    if (busy) return;
    setDialog(undefined);
    unpublish.reset();
    remove.reset();
  };
  const copyForAgent = async () => {
    const words = t`Work on the Retainer page “${title}” (page ID ${id}). Read get_guide("pages"), then get_page.`;
    report((await copyText(words)) ? t`Copied. Paste it to your agent.` : words);
  };
  return (
    <Page
      title={<bdi>{title}</bdi>}
      eyebrow={t`Pages`}
      eyebrowLink={{ to: '/pages' }}
      actions={
        <>
          {session.agentAvailable && canMutate(session) ? (
            <EditWithAgent pending={edit.isPending} onClick={() => edit.mutate()} />
          ) : null}
          <ShareButton page={page} />
          {editable ? (
            <Menu
              label={t`Page actions`}
              align="end"
              trigger={
                <Button variant="ghost" size="iconSmall" aria-label={t`Page actions`} touch>
                  <Ellipsis size={16} />
                </Button>
              }
            >
              <MenuAction onSelect={() => void copyForAgent()}>
                <Trans>Copy for my agent</Trans>
              </MenuAction>
              {/* The tab goes with the last answer, and a deleted one can still come back. */}
              <MenuAction onSelect={() => setSearch({ tab: 'submissions', deleted: true })}>
                <Trans>Show deleted answers</Trans>
              </MenuAction>
              {page.state === 'published' ? (
                <MenuAction onSelect={() => setDialog('unpublish')}>
                  <Trans>Unpublish</Trans>
                </MenuAction>
              ) : null}
              <MenuAction destructive onSelect={() => setDialog('delete')}>
                <Trans>Delete</Trans>
              </MenuAction>
            </Menu>
          ) : null}
        </>
      }
    >
      {failure}
      {session.pagesAvailable ? null : <PagesNotConfigured />}
      <AgentLine id={id} read={['get_page']} write={['save_page', 'publish_page', 'share_page']} />
      {page.submissionCount || answers ? (
        <Tabs
          label={t`Page sections`}
          value={answers ? 'submissions' : 'overview'}
          items={[
            { value: 'overview', label: t`Overview` },
            {
              value: 'submissions',
              label: t({ context: 'page', message: 'Answers' }),
              count: page.submissionCount,
            },
          ]}
          onChange={(tab) =>
            setSearch({
              tab: tab === 'submissions' ? tab : undefined,
              deleted: undefined,
              about: undefined,
              link: undefined,
            })
          }
        />
      ) : null}
      {answers ? (
        <Submissions page={page} />
      ) : (
        <>
          <Now page={page} />
          <PageLinks page={page} />
          <PageVersions page={page} />
        </>
      )}
      <Dialog
        open={!!dialog}
        onOpenChange={(open) => {
          if (!open) close();
        }}
        closeDisabled={busy}
        title={dialog === 'delete' ? t`Delete this page?` : t`Unpublish this page?`}
        description={
          dialog === 'delete'
            ? t`Its links stop working and its answers are hidden. You can restore it for 30 days.`
            : t`Every link stops working until you publish again. Answers already sent stay.`
        }
      >
        {unpublish.error || remove.error ? (
          <PagesFailure error={unpublish.error ?? remove.error} />
        ) : null}
        <ActionGroup className="justify-end">
          <Button disabled={busy} onClick={close}>
            <Trans>Cancel</Trans>
          </Button>
          <Button
            variant="destructive"
            disabled={busy}
            onClick={() => (dialog === 'delete' ? remove : unpublish).mutate()}
          >
            {dialog === 'delete' ? <Trans>Delete page</Trans> : <Trans>Unpublish page</Trans>}
          </Button>
        </ActionGroup>
      </Dialog>
    </Page>
  );
}

/** A small picture of what visitors see, and whether a newer draft waits. */
function Now({ page }: { page: PageDetail }) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const format = useUiFormat();
  const live = liveVersion(page);
  const preview = usePagePreview(page, { version: live });
  const published = page.versions.find((listed) => listed.version === live);
  const version = published?.version;
  const date =
    published &&
    format.timestamp(
      new Date(published.publishedAt),
      { dateStyle: 'medium' },
      { timeStyle: 'short' },
    );
  const params = { id: page.id };
  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:gap-6">
      {preview.error ? (
        <PagesFailure error={preview.error} />
      ) : session.pagesAvailable ? (
        <PageThumbnail
          page={page.id}
          version={live}
          url={preview.data?.url}
          title={page.title}
          // With nobody to list, the page itself is what there is to see.
          large={liveObject(page) === null}
        />
      ) : null}
      <div className="grid min-w-0 flex-1 justify-items-start gap-3 text-sm">
        {published ? (
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-medium">{t`Version ${version} is live`}</span>
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              {date} <ActorMark actor={published.publishedBy} />
            </span>
          </p>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <PageStateBadges page={{ state: page.state, unpublishedChanges: false }} />
            <span className="text-muted-foreground">
              {page.state === 'draft' ? (
                <Trans>Nobody has it yet. Sharing publishes it.</Trans>
              ) : (
                <Trans>No link opens until you publish again.</Trans>
              )}
            </span>
          </div>
        )}
        {published && page.unpublishedChanges ? (
          <p className="text-muted-foreground">
            <Trans>The draft has newer changes that visitors don’t see.</Trans>
          </p>
        ) : null}
        <ActionGroup>
          {session.pagesAvailable ? (
            <>
              <Button asChild touch>
                <Link to="/pages/$id/view" params={params} search={live ? { version: live } : {}}>
                  {live ? <Trans>Open page</Trans> : <Trans>Open draft</Trans>}
                </Link>
              </Button>
              {live && page.unpublishedChanges ? (
                <Button asChild touch>
                  <Link to="/pages/$id/view" params={params} search={{}}>
                    <Trans>Review draft</Trans>
                  </Link>
                </Button>
              ) : null}
            </>
          ) : null}
          <PublishButton page={page} />
        </ActionGroup>
      </div>
    </div>
  );
}
