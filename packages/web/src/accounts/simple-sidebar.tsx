import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { SIMPLE_SIDEBAR_TOOLS, type SimpleSidebarSelection } from '@retainer/shared';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, useWorkspace } from '../api/client.js';
import { useUiLanguage } from '../locales/context.js';
import { useRecordingConfig } from '../routes/recordings/panel.js';
import { LocalizedQueryError } from '../routes/state.js';
import { Button, Checkbox, Muted, Notice, Stack } from '../ui/index.js';
import { SettingsSection } from '../ui/settings-section.js';
import { SettingsWriteError, settingsFailureBlocked } from './settings-errors.js';

export const simpleSidebarQuery = (workspace: string, schemaVersion: number) =>
  queryOptions({
    queryKey: [workspace, 'simple-sidebar', schemaVersion],
    queryFn: ({ signal }) => api.simpleSidebar(signal),
    placeholderData: (previous, query) => (query?.queryKey[0] === workspace ? previous : undefined),
  });

const toolLabels = {
  chat: msg`Chat`,
  calendar: msg`Calendar`,
  dashboards: msg`Dashboards`,
  automations: msg`Automations`,
  record: msg`Record`,
};

function toggled<T>(items: T[], item: T, checked: boolean) {
  return checked ? [...items, item] : items.filter((other) => other !== item);
}

export function SimpleSidebarSetting() {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const { session, schema } = useWorkspace();
  const client = useQueryClient();
  const options = simpleSidebarQuery(session.workspace.id, schema.workspace.schemaVersion);
  const query = useQuery(options);
  const recording = useRecordingConfig(session.workspace.id);
  const tools = SIMPLE_SIDEBAR_TOOLS.filter((tool) => {
    if (tool === 'chat' || tool === 'dashboards') return session.agentAvailable;
    if (tool === 'record') return recording.data?.available && recording.data.enabled;
    return true;
  });
  const [draft, setDraft] = useState<SimpleSidebarSelection | null>(null);
  const save = useMutation({
    mutationFn: (selection: SimpleSidebarSelection) => api.setSimpleSidebar(selection),
    onSuccess: async (settings) => {
      await client.cancelQueries({ queryKey: options.queryKey });
      client.setQueryData(options.queryKey, settings);
      setDraft(null);
    },
  });
  const failure = save.error ? { error: save.error, action: 'sidebar' as const } : null;
  const blocked = save.isPending || (preview && (settingsFailureBlocked(failure) || query.isError));
  const current = query.data;
  const selection = draft ?? {
    tools: current?.tools ?? [],
    objectIds: current?.objects.filter((object) => object.visible).map((object) => object.id) ?? [],
  };
  return (
    <SettingsSection
      title={t`Simple view sidebar`}
      description={t`Choose the sidebar links for everyone in this workspace using Simple view.`}
    >
      {query.error && query.data === undefined ? (
        <LocalizedQueryError
          error={query.error}
          title={t`Couldn’t load the sidebar settings`}
          retry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : !current ? (
        <Muted>
          <Trans>Loading sidebar settings…</Trans>
        </Muted>
      ) : (
        <form
          aria-label={t`Simple view sidebar`}
          onSubmit={(event) => {
            event.preventDefault();
            if (draft && !blocked) save.mutate(selection);
          }}
        >
          <Stack>
            <Muted>
              <Trans>
                Search, Home, Settings, Account and the workspace contact list are always visible.
              </Trans>
            </Muted>
            <fieldset disabled={blocked} className="grid gap-2 sm:grid-cols-2">
              <legend className="sr-only">
                <Trans>Sidebar links</Trans>
              </legend>
              {tools.map((tool) => (
                <Checkbox
                  key={tool}
                  variant="card"
                  label={i18n._(toolLabels[tool])}
                  checked={selection.tools.includes(tool)}
                  onChange={(event) =>
                    setDraft({
                      ...selection,
                      tools: toggled(selection.tools, tool, event.currentTarget.checked),
                    })
                  }
                />
              ))}
              {current.objects.map((object) => (
                <Checkbox
                  key={object.id}
                  variant="card"
                  label={<bdi dir="auto">{object.label}</bdi>}
                  description={object.required ? t`Workspace contact list` : undefined}
                  disabled={object.required}
                  checked={object.required || selection.objectIds.includes(object.id)}
                  onChange={(event) =>
                    setDraft({
                      ...selection,
                      objectIds: toggled(
                        selection.objectIds,
                        object.id,
                        event.currentTarget.checked,
                      ),
                    })
                  }
                />
              ))}
            </fieldset>
            <div>
              <Button touch={preview} variant="primary" type="submit" disabled={!draft || blocked}>
                {save.isPending ? t`Saving…` : t`Save sidebar`}
              </Button>
            </div>
            <SettingsWriteError failure={failure} />
            {preview && query.error ? (
              <LocalizedQueryError
                error={query.error}
                title={t`Couldn’t load the sidebar settings`}
                retry={() => void query.refetch()}
                retrying={query.isFetching}
              />
            ) : null}
            {save.isSuccess && !draft ? (
              <Notice>
                <Trans>Sidebar saved.</Trans>
              </Notice>
            ) : null}
          </Stack>
        </form>
      )}
    </SettingsSection>
  );
}
