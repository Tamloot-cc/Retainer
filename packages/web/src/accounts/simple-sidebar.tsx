import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { SIMPLE_SIDEBAR_TOOLS, type SimpleSidebarSelection } from '@retainer/shared';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, useWorkspace } from '../api/client.js';
import { recordingOn, useRecordingConfig } from '../routes/recordings/use-recorder.js';
import { failedToLoad, QueryError } from '../routes/state.js';
import { useWhatsAppOn } from '../routes/whatsapp/state.js';
import { Button, Checkbox, Muted, Notice, Stack } from '../ui/index.js';
import { commonMessages } from '../ui/messages.js';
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
  whatsapp: msg`WhatsApp`,
  calendar: msg`Calendar`,
  dashboards: msg`Dashboards`,
  pages: msg`Pages`,
  automations: msg`Automations`,
  record: msg`Recordings`,
};

function toggled<T>(items: T[], item: T, checked: boolean) {
  return checked ? [...items, item] : items.filter((other) => other !== item);
}

export function SimpleSidebarSetting() {
  const { t, i18n } = useLingui();

  const { session, schema } = useWorkspace();
  const client = useQueryClient();
  const options = simpleSidebarQuery(session.workspace.id, schema.workspace.schemaVersion);
  const query = useQuery(options);
  const recording = useRecordingConfig(session.workspace.id);
  const whatsappOn = useWhatsAppOn();
  const tools = SIMPLE_SIDEBAR_TOOLS.filter((tool) => {
    if (tool === 'chat' || tool === 'dashboards') return session.agentAvailable;
    if (tool === 'whatsapp') return whatsappOn;
    if (tool === 'pages') return session.pagesAvailable;
    if (tool === 'record') return recordingOn(recording.data);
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
  const blocked = save.isPending || settingsFailureBlocked(failure) || query.isError;
  const current = query.data;
  const selection = draft ?? {
    tools: current?.tools ?? [],
    objectIds: current?.objects.filter((object) => object.visible).map((object) => object.id) ?? [],
  };
  const loadError = query.error && (
    <QueryError
      error={query.error}
      title={t`Couldn’t load the sidebar settings`}
      retry={() => void query.refetch()}
      retrying={query.isFetching}
    />
  );
  return (
    <SettingsSection
      title={t`Simple view sidebar`}
      hint={t`The links everyone using Simple view sees. Search, Home, Settings, Account and contacts always show.`}
    >
      {failedToLoad(query) ? (
        loadError
      ) : !current ? (
        <Muted>
          <Trans>Loading sidebar settings…</Trans>
        </Muted>
      ) : (
        <form
          method="post"
          aria-label={t`Simple view sidebar`}
          onSubmit={(event) => {
            event.preventDefault();
            if (draft && !blocked) save.mutate(selection);
          }}
        >
          <Stack>
            <fieldset disabled={blocked} className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
              <legend className="sr-only">
                <Trans>Sidebar links</Trans>
              </legend>
              {tools.map((tool) => (
                <Checkbox
                  key={tool}
                  label={
                    // Agents take the place of Automations, under the same choice.
                    tool === 'automations' && session.agentsAvailable
                      ? t`Agents`
                      : i18n._(toolLabels[tool])
                  }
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
              <Button
                touch={true}
                variant="primary"
                type="submit"
                aria-label={t`Save sidebar`}
                disabled={!draft || blocked}
              >
                {save.isPending ? t`Saving…` : i18n._(commonMessages.save)}
              </Button>
            </div>
            <SettingsWriteError failure={failure} />
            {loadError}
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
