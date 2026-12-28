import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import type { PageDetail } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from '@tanstack/react-router';
import { Ellipsis } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { api, canMutate, hasScope, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import {
  ActionGroup,
  Button,
  copyText,
  Dialog,
  Loading,
  Page,
  SidePanelLayout,
  Tabs,
} from '../../ui/index.js';
import { Menu, MenuAction } from '../../ui/menu.js';
import { AutomationChatPanel, EditChatToggle, useEditChat } from '../agent/automation.js';
import { objectByName, QueryError, recordTitle, useReport } from '../state.js';
import { AgentLine } from '../view.js';
import { LinksDialog } from './links.js';
import { PreviewFrame } from './preview.js';
import { RecordSelect } from './record-select.js';
import { RestoreReport } from './restore-report.js';
import { useSharePage } from './share.js';
import {
  PageStateBadges,
  PagesFailure,
  PagesNotConfigured,
  PageWarnings,
  pagesKey,
  usePagesSearch,
} from './shared.js';
import { Submissions } from './submissions.js';
import { VersionsDialog } from './versions.js';

/** An open page follows an agent's work: each saved draft shows within this time. */
const FOLLOW_MS = 4000;

export function PagePage() {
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
  const { t } = useLingui();
  const { session, schema } = useWorkspace();
  const client = useQueryClient();
  const navigate = useNavigate();
  const report = useReport();
  const { search, setSearch } = usePagesSearch();
  const [dialog, setDialog] = useState<'links' | 'versions' | 'unpublish' | 'delete'>();
  const editable = hasScope(session, 'write');
  const available = !!session.pagesAvailable;
  const { id, title, revision, state } = page;
  const { record, version } = search;
  const answers = search.tab === 'submissions';
  const refresh = () => client.invalidateQueries({ queryKey: pagesKey(session.workspace.id) });
  // Outside `pagesKey`: publishing or sharing must not reload the page someone is reading.
  const preview = useQuery({
    queryKey: [session.workspace.id, 'pagePreview', id, version ?? `draft ${revision}`, record],
    queryFn: () =>
      api.previewPage(id, { record, version }).catch((error: unknown) => {
        // Chosen for another draft or version, which showed another kind of record.
        if (record && error instanceof RetainerApiError && error.code === 'invalid_page_record')
          return api.previewPage(id, { version });
        throw error;
      }),
    enabled: available && !answers,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    placeholderData: (previous) => previous,
  });
  const shown = preview.data?.record;
  const share = useSharePage();
  const chat = useEditChat(() => api.pageChat(id));
  const publish = useMutation({
    mutationFn: () => api.publishPage(id, revision),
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
  const objectOf = (number: number) => {
    const listed = page.versions.find((v) => v.version === number);
    return listed ? listed.object : page.object;
  };
  const shownObject = version ? objectOf(version) : page.object;
  const object = shownObject ? objectByName(schema, shownObject) : undefined;
  // The first share publishes, so a new page needs one button, not two.
  const publishes = state === 'unpublished' || (state === 'published' && page.unpublishedChanges);
  // A link shows the live version, which the draft or version on screen may differ from.
  const sharedObject = page.version === null ? page.object : objectOf(page.version);
  const shareRecord = shown?.object === sharedObject ? shown?.id : undefined;
  const needsRecord = sharedObject !== null && !shareRecord;
  const copyForAgent = async () => {
    const words = t`Work on the Retainer page “${title}” (page ID ${id}). Read get_guide("pages"), then get_page.`;
    report((await copyText(words)) ? t`Copied. Paste it to your agent.` : words);
  };
  return (
    <SidePanelLayout panel={<AutomationChatPanel chat={chat} name={title} />}>
      <Page
        layout="fill"
        title={<bdi>{title}</bdi>}
        eyebrow={t`Pages`}
        eyebrowLink={{ to: '/pages' }}
        actions={
          <>
            <EditChatToggle chat={chat} canStart={session.agentAvailable && canMutate(session)} />
            {editable && publishes ? (
              <Button
                variant="primary"
                touch
                disabled={!available || publish.isPending}
                onClick={() => publish.mutate()}
              >
                {state === 'published' ? <Trans>Publish changes</Trans> : <Trans>Publish</Trans>}
              </Button>
            ) : null}
            {editable && state !== 'unpublished' ? (
              <Button
                variant={publishes ? 'outline' : 'primary'}
                touch
                disabled={!available || share.isPending || needsRecord}
                onClick={() => share.mutate({ page: id, record: shareRecord })}
              >
                <Trans>Share</Trans>
              </Button>
            ) : null}
            <Menu
              label={t`Page actions`}
              trigger={
                <Button variant="ghost" size="iconSmall" aria-label={t`Page actions`} touch>
                  <Ellipsis size={16} />
                </Button>
              }
            >
              <MenuAction onSelect={() => setDialog('links')}>
                <Trans>Links</Trans>
              </MenuAction>
              <MenuAction onSelect={() => setDialog('versions')}>
                <Trans>Versions</Trans>
              </MenuAction>
              {editable ? (
                <>
                  <MenuAction onSelect={() => void copyForAgent()}>
                    <Trans>Copy for my agent</Trans>
                  </MenuAction>
                  {state === 'published' ? (
                    <MenuAction onSelect={() => setDialog('unpublish')}>
                      <Trans>Unpublish</Trans>
                    </MenuAction>
                  ) : null}
                  <MenuAction destructive onSelect={() => setDialog('delete')}>
                    <Trans>Delete</Trans>
                  </MenuAction>
                </>
              ) : null}
            </Menu>
          </>
        }
      >
        <div className="flex shrink-0 flex-col gap-2 border-b border-border px-3 py-2 empty:hidden md:px-5">
          {failure}
          {available ? null : <PagesNotConfigured />}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
            {page.submissionCount || answers ? (
              <Tabs
                label={t`Page sections`}
                value={search.tab ?? 'page'}
                items={[
                  { value: 'page', label: t`Page` },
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
                  })
                }
              />
            ) : null}
            {object && available && !answers ? (
              <div className="w-56 max-w-full">
                <RecordSelect
                  key={object.nameSingular}
                  label={object.labelSingular}
                  object={object.nameSingular}
                  value={shown?.id ?? null}
                  valueLabel={shown ? recordTitle(shown, t`Untitled record`) : undefined}
                  onChange={(next) => setSearch({ record: next })}
                />
              </div>
            ) : null}
            <PageStateBadges page={page} />
            {version && !answers ? (
              <span className="inline-flex flex-wrap items-center gap-2 text-muted-foreground">
                {t`You’re looking at version ${version}`}
                <Button size="small" touch onClick={() => setSearch({ version: undefined })}>
                  <Trans>Back to the latest</Trans>
                </Button>
              </span>
            ) : null}
          </div>
          <AgentLine
            id={id}
            read={['get_page']}
            write={['save_page', 'publish_page', 'share_page']}
          />
        </div>
        {answers ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto max-w-5xl px-4 py-6 md:px-8">
              <Submissions page={page} />
            </div>
          </div>
        ) : preview.error ? (
          <div className="px-3 py-4 md:px-5">
            <PagesFailure error={preview.error} />
          </div>
        ) : preview.data ? (
          <PreviewFrame key={preview.data.url} url={preview.data.url} title={title} />
        ) : available ? (
          <div className="px-3 py-4 md:px-5">
            <Loading>
              <Trans>Loading page…</Trans>
            </Loading>
          </div>
        ) : null}
        {dialog === 'links' ? <LinksDialog page={page} onClose={close} /> : null}
        {dialog === 'versions' ? (
          <VersionsDialog
            page={page}
            onClose={close}
            onLook={(next) => {
              setDialog(undefined);
              void setSearch({ version: next, tab: undefined });
            }}
          />
        ) : null}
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
    </SidePanelLayout>
  );
}
