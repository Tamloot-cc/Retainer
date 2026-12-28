import { Trans, useLingui } from '@lingui/react/macro';
import type { PageDetail } from '@retainer/shared';
import type { ReactNode } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, Loading, Page, SidePanelLayout } from '../../ui/index.js';
import { EditChatPanel, EditChatToggle, useEditChat } from '../agent/edit-chat.js';
import { objectByName, recordTitle } from '../state.js';
import { LoadedPage } from './load.js';
import { PreviewFrame, usePagePreview } from './preview.js';
import { PublishButton } from './publish.js';
import { RecordSelect } from './record-select.js';
import { ShareButton } from './share.js';
import {
  objectOfVersion,
  PageStateBadges,
  PagesFailure,
  PagesNotConfigured,
  usePagesSearch,
} from './shared.js';

/** The page itself, as a visitor sees it, with the chat that edits it beside it. */
export function PageViewPage() {
  return (
    <LoadedPage>
      {(page, failure) => <View key={page.id} page={page} failure={failure} />}
    </LoadedPage>
  );
}

function View({ page, failure }: { page: PageDetail; failure: ReactNode }) {
  const { t } = useLingui();
  const { session, schema } = useWorkspace();
  const { search, setSearch } = usePagesSearch();
  const { id, title } = page;
  const { record, version } = search;
  const available = !!session.pagesAvailable;
  const preview = usePagePreview(page, { record, version });
  const shown = preview.data?.record;
  const chat = useEditChat(() => api.pageChat(id), search.chat);
  const name = version ? objectOfVersion(page, version) : page.object;
  const object = name ? objectByName(schema, name) : undefined;
  const label = shown ? recordTitle(shown, t`Untitled record`) : undefined;
  // True of a page nobody has published, too.
  const draft = page.unpublishedChanges;
  // The live version of a page with no newer draft is already the latest.
  const older = !!version && (version !== page.version || draft);
  const marked = !version && page.state !== 'draft' && (draft || page.state === 'unpublished');
  return (
    <SidePanelLayout panel={<EditChatPanel chat={chat} name={title} />}>
      <Page
        layout="fill"
        title={version ? t`Version ${version}` : draft ? t`Draft` : t`Page`}
        eyebrow={title}
        eyebrowLink={{ to: '/pages/$id', params: { id } }}
        actions={
          <>
            <EditChatToggle chat={chat} canStart={session.agentAvailable && canMutate(session)} />
            {version ? null : <PublishButton page={page} />}
            <ShareButton
              page={page}
              // Only someone picked: the record shown at first is a guess.
              recipient={
                record && shown?.id === record && label ? { id: record, label } : undefined
              }
            />
          </>
        }
      >
        <div className="flex shrink-0 flex-col gap-2 border-b border-border px-3 py-2 empty:hidden md:px-5">
          {failure}
          {available ? null : <PagesNotConfigured />}
          {(object && available) || older || marked ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
              {object && available ? (
                <div className="w-56 max-w-full">
                  <RecordSelect
                    key={object.nameSingular}
                    label={object.labelSingular}
                    object={object.nameSingular}
                    value={shown?.id ?? null}
                    valueLabel={label}
                    onChange={(next) => setSearch({ record: next })}
                  />
                </div>
              ) : null}
              {/* Before the first publish, the title already says it is a draft. */}
              {marked ? <PageStateBadges page={page} /> : null}
              {older ? (
                <Button size="small" touch onClick={() => setSearch({ version: undefined })}>
                  <Trans>Show the latest draft</Trans>
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
        {preview.error ? (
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
      </Page>
    </SidePanelLayout>
  );
}
