import { Plural, Trans, useLingui } from '@lingui/react/macro';
import type { PageDetail, PublishedPage } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from '@tanstack/react-router';
import { Ellipsis } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { api, hasScope, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { useUiFormat } from '../../locales/format.js';
import { actorLabel } from '../../provenance/actor.js';
import { ActionGroup, Button, Dialog, Loading, Notice, Page, Tabs } from '../../ui/index.js';
import { Menu, MenuAction } from '../../ui/menu.js';
import { QueryError, useReport } from '../state.js';
import { AgentLine } from '../view.js';
import { ContentTab, usePageDraft } from './editor.js';
import { CreateLinkDialog, LinksTab, ResumedLinks } from './links.js';
import { PreviewTab } from './preview.js';
import { RestoreReport } from './restore-report.js';
import type { PageTab } from './search.js';
import {
  PageStateBadges,
  PagesFailure,
  PagesNotConfigured,
  PageWarnings,
  pagesKey,
  usePagesSearch,
} from './shared.js';
import { Submissions } from './submissions.js';

export function PagePage() {
  const { t } = useLingui();
  const { id } = useParams({ strict: false }) as { id: string };
  const { session } = useWorkspace();
  const page = useQuery({
    queryKey: [...pagesKey(session.workspace.id), 'detail', id],
    queryFn: (context) =>
      readWithStaleData(context, () => api.page(id, { source: true, signal: context.signal })),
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
  if (!data)
    return (
      <Page title={t`Page`} eyebrow={t`Pages`} eyebrowLink={{ to: '/pages' }}>
        {failure ?? (
          <Loading>
            <Trans>Loading page…</Trans>
          </Loading>
        )}
      </Page>
    );
  return <Details key={id} page={data} failure={failure} />;
}

function Details({ page, failure }: { page: PageDetail; failure: ReactNode }) {
  const { t, i18n } = useLingui();
  const format = useUiFormat();
  const { session } = useWorkspace();
  const client = useQueryClient();
  const navigate = useNavigate();
  const report = useReport();
  const { search, setSearch } = usePagesSearch();
  const draft = usePageDraft(page.id, page.source);
  const [dialog, setDialog] = useState<'publish' | 'link' | 'unpublish' | 'delete'>();
  // The draft as it was when the person opened the question, not one saved under it.
  const [reviewed, setReviewed] = useState(page.revision);
  const [warnings, setWarnings] = useState<string[]>([]);
  const editable = hasScope(session, 'write');
  const available = !!session.pagesAvailable;
  const tab = search.tab ?? 'content';
  const refresh = () => client.invalidateQueries({ queryKey: pagesKey(session.workspace.id) });
  const title = page.title;
  const publish = useMutation({
    mutationFn: () => api.publishPage(page.id, reviewed),
    onSuccess: refresh,
  });
  const unpublish = useMutation({
    mutationFn: () => api.unpublishPage(page.id),
    onSuccess: () => {
      setDialog(undefined);
      return refresh();
    },
  });
  const remove = useMutation({
    mutationFn: () => api.deletePage(page.id),
    onSuccess: async ({ affected }) => {
      await navigate({ to: '/pages', search: {} });
      void refresh();
      const { links, submissions } = affected;
      report(
        <RestoreReport
          restore={async () => {
            await api.restorePage(page.id);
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
  const busy = publish.isPending || unpublish.isPending || remove.isPending;
  const close = () => {
    if (busy) return;
    setDialog(undefined);
    publish.reset();
    unpublish.reset();
    remove.reset();
  };
  const outdated = page.revision !== reviewed;
  const nothingNew = page.state === 'published' && !page.unpublishedEdits;
  const current = page.versions[0];
  const version = page.version;
  const openLinks = page.versions.reduce((sum, { openLinks }) => sum + openLinks, 0);
  return (
    <Page
      title={<bdi>{page.title}</bdi>}
      eyebrow={t`Pages`}
      eyebrowLink={{ to: '/pages' }}
      actions={
        editable ? (
          <>
            {page.state === 'published' ? (
              <Button touch disabled={!available} onClick={() => setDialog('link')}>
                <Trans>Create link</Trans>
              </Button>
            ) : null}
            {nothingNew ? null : (
              <Button
                variant="primary"
                touch
                disabled={!available || draft.unsaved}
                onClick={() => {
                  setReviewed(page.revision);
                  setDialog('publish');
                }}
              >
                {page.state === 'published' ? <Trans>Publish edits</Trans> : <Trans>Publish</Trans>}
              </Button>
            )}
            <Menu
              label={t`Page actions`}
              trigger={
                <Button variant="ghost" size="iconSmall" aria-label={t`Page actions`} touch>
                  <Ellipsis size={16} />
                </Button>
              }
            >
              {page.state === 'published' ? (
                <MenuAction onSelect={() => setDialog('unpublish')}>
                  <Trans>Unpublish</Trans>
                </MenuAction>
              ) : null}
              <MenuAction destructive onSelect={() => setDialog('delete')}>
                <Trans>Delete</Trans>
              </MenuAction>
            </Menu>
          </>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-4">
        {failure}
        {available ? null : <PagesNotConfigured />}
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <PageStateBadges page={page} />
          {current ? (
            <span>
              {t`Version ${version}, published ${format.date(new Date(current.publishedAt), { dateStyle: 'medium' })} by ${actorLabel(current.publishedBy, i18n)}`}
            </span>
          ) : null}
          {draft.unsaved ? (
            <span className="text-warning">
              <Trans>You have unsaved changes</Trans>
            </span>
          ) : null}
        </div>
        <AgentLine id={page.id} read={['get_page']} write={['update_page', 'publish_page']} />
        <Tabs
          label={t`Page sections`}
          value={tab}
          items={[
            { value: 'content', label: t`Content` },
            ...(editable && available ? [{ value: 'preview', label: t`Preview` }] : []),
            { value: 'links', label: t`Links` },
            {
              value: 'submissions',
              label: t({ context: 'page', message: 'Answers' }),
              count: page.submissionCount,
            },
          ]}
          onChange={(next) => setSearch({ tab: next as PageTab, deleted: undefined })}
        />
        {tab === 'preview' && editable && available ? (
          <PreviewTab
            key={page.revision}
            page={page}
            parameters={page.source?.parameters ?? []}
            unsaved={draft.unsaved}
          />
        ) : tab === 'links' ? (
          <LinksTab
            page={page}
            onCreate={
              editable && available && page.state === 'published'
                ? () => setDialog('link')
                : undefined
            }
          />
        ) : tab === 'submissions' ? (
          <Submissions page={page} />
        ) : (
          <>
            <ContentTab page={page} draft={draft} onSaved={setWarnings} />
            <PageWarnings saved warnings={warnings} onDismiss={() => setWarnings([])} />
          </>
        )}
      </div>
      {dialog === 'link' && version !== null ? (
        <CreateLinkDialog page={page} version={version} onClose={close} />
      ) : null}
      <Dialog
        open={dialog === 'publish'}
        onOpenChange={(open) => {
          if (!open) close();
        }}
        closeDisabled={busy}
        title={publish.data ? t`Published` : t`Publish this page?`}
        description={
          publish.data
            ? t`Create a link to share it. Nothing was sent.`
            : t`New links open this version. Existing links keep theirs.`
        }
      >
        {publish.data ? (
          <PublishedNote published={publish.data} />
        ) : outdated ? (
          <Notice warning>
            <Trans>Someone saved a newer draft. Close this and review it before publishing.</Trans>
          </Notice>
        ) : page.state === 'unpublished' && openLinks ? (
          <Notice warning announce={false}>
            <Trans>Links that were paused will open again, each on its own version:</Trans>
            <ResumedLinks
              links={page.versions
                .filter((entry) => entry.openLinks)
                .map((entry) => ({ version: entry.version, links: entry.openLinks }))}
            />
          </Notice>
        ) : null}
        {publish.error ? <PagesFailure error={publish.error} /> : null}
        <ActionGroup className="justify-end">
          {publish.data ? (
            <>
              <Button onClick={close}>
                <Trans>Done</Trans>
              </Button>
              <Button
                variant="primary"
                onClick={() => {
                  publish.reset();
                  setDialog('link');
                }}
              >
                <Trans>Create link</Trans>
              </Button>
            </>
          ) : (
            <>
              <Button disabled={busy} onClick={close}>
                <Trans>Cancel</Trans>
              </Button>
              <Button
                variant="primary"
                disabled={busy || outdated}
                onClick={() => publish.mutate()}
              >
                <Trans>Publish page</Trans>
              </Button>
            </>
          )}
        </ActionGroup>
      </Dialog>
      <Dialog
        open={dialog === 'unpublish' || dialog === 'delete'}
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

function PublishedNote({ published }: { published: PublishedPage }) {
  return (
    <div className="grid gap-3">
      <ResumedLinks links={published.resumedLinks} />
      <PageWarnings warnings={published.warnings} />
    </div>
  );
}
