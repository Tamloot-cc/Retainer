import {
  SIMPLE_SIDEBAR_TOOLS,
  type SimpleSidebarSelection,
  type SimpleSidebarTool,
} from '@retainer/shared';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, useWorkspace } from '../api/client.js';
import { useRecordingConfig } from '../routes/recordings/panel.js';
import { failedToLoad, QueryError } from '../routes/state.js';
import { Button, Checkbox, Muted, Notice, Stack } from '../ui/index.js';
import { SettingsSection } from '../ui/settings-section.js';

export const simpleSidebarQuery = (workspace: string, schemaVersion: number) =>
  queryOptions({
    queryKey: [workspace, 'simple-sidebar', schemaVersion],
    queryFn: ({ signal }) => api.simpleSidebar(signal),
    placeholderData: (previous, query) => (query?.queryKey[0] === workspace ? previous : undefined),
  });

const toolLabels: Record<SimpleSidebarTool, string> = {
  chat: 'Chat',
  calendar: 'Calendar',
  dashboards: 'Dashboards',
  automations: 'Automations',
  record: 'Record',
};

function toggled<T>(items: T[], item: T, checked: boolean) {
  return checked ? [...items, item] : items.filter((other) => other !== item);
}

export function SimpleSidebarSetting() {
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
  const current = query.data;
  const selection = draft ?? {
    tools: current?.tools ?? [],
    objectIds: current?.objects.filter((object) => object.visible).map((object) => object.id) ?? [],
  };
  return (
    <SettingsSection
      title="Simple view sidebar"
      description="Choose the sidebar links for everyone in this workspace using Simple view."
    >
      {failedToLoad(query) ? (
        <QueryError
          error={query.error}
          title="Couldn’t load the sidebar settings"
          retry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      ) : !current ? (
        <Muted>Loading sidebar settings…</Muted>
      ) : (
        <form
          aria-label="Simple view sidebar"
          onSubmit={(event) => {
            event.preventDefault();
            if (draft && !save.isPending) save.mutate(selection);
          }}
        >
          <Stack>
            <Muted>
              Search, Home, Settings, Account and the workspace contact list are always visible.
            </Muted>
            <fieldset disabled={save.isPending} className="grid gap-2 sm:grid-cols-2">
              <legend className="sr-only">Sidebar links</legend>
              {tools.map((tool) => (
                <Checkbox
                  key={tool}
                  variant="card"
                  label={toolLabels[tool]}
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
                  label={object.label}
                  description={object.required ? 'Workspace contact list' : undefined}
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
              <Button variant="primary" type="submit" disabled={!draft || save.isPending}>
                {save.isPending ? 'Saving…' : 'Save sidebar'}
              </Button>
            </div>
            {save.error ? <Notice error>{save.error.message}</Notice> : null}
            {save.isSuccess && !draft ? <Notice>Sidebar saved.</Notice> : null}
          </Stack>
        </form>
      )}
    </SettingsSection>
  );
}
