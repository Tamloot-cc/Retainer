import { Trans, useLingui } from '@lingui/react/macro';
import { Link } from '@tanstack/react-router';
import { Clock } from 'lucide-react';
import { lazy, Suspense } from 'react';
import { SettingsFrame, useSettingsNavigation } from '../../accounts/settings-navigation.js';
import { useWorkspace } from '../../api/client.js';
import { Button, Muted, Notice, Tabs } from '../../ui/index.js';
import { useView } from '../state.js';
import { useAgentView } from '../view.js';
import { HistoryTab } from './history-tab.js';
import { ObjectsTab } from './objects-tab.js';
import { useSchemaChanges } from './schema-model.js';

const DiagramTab = lazy(() => import('./diagram-tab.js').then((m) => ({ default: m.DiagramTab })));

export function SchemaPage() {
  const { t } = useLingui();
  const agentView = useAgentView();
  const { schema } = useWorkspace(),
    { search, setSearch } = useView();
  const { tabs } = useSettingsNavigation();
  const tab = search.tab === 'history' || search.tab === 'diagram' ? search.tab : 'objects';
  const proposed = useSchemaChanges('proposed');
  const all = useSchemaChanges();
  const pending = proposed.data?.total ?? 0;
  const templates = schema.workspace.templates.map((t) => t.name).join(', ');
  const bindings = schema.workspaceBindings?.current;
  return (
    <SettingsFrame
      tabs={tabs}
      current="schema"
      actions={
        pending ? (
          <Button size="small" className="pointer-coarse:min-h-11" asChild>
            <Link to="/review" search={{ tab: 'schema' }}>
              <Clock size={14} aria-hidden />
              <Trans>{pending} proposed</Trans>
            </Link>
          </Button>
        ) : null
      }
    >
      <Tabs
        wrapLabels
        value={tab}
        onChange={(v) =>
          void setSearch({ tab: v, cursor: undefined, field: undefined, status: undefined })
        }
        items={[
          { value: 'objects', label: t`Objects`, count: schema.objects.length },
          { value: 'diagram', label: t`Diagram` },
          { value: 'history', label: t`Change history`, count: all.data?.total },
        ]}
      />
      {tab === 'objects' ? (
        <ObjectsTab />
      ) : tab === 'diagram' ? (
        <Suspense
          fallback={
            <Notice>
              <Trans>Loading diagram…</Trans>
            </Notice>
          }
        >
          <DiagramTab />
        </Suspense>
      ) : (
        <HistoryTab />
      )}
      {agentView ? (
        <details className="text-sm">
          <summary className="cursor-pointer py-2 font-medium pointer-coarse:min-h-11">
            <Trans>Schema details</Trans>
          </summary>
          <Muted>
            <Trans>Version {schema.workspace.schemaVersion}</Trans>
            {templates ? t` · Template: ${templates}` : ''}
            {t` · Agents propose changes; people approve them.`}
          </Muted>
          {bindings ? (
            <Muted>
              <Trans>Workspace contact: {bindings.contact.object.name}. </Trans>
              {bindings.contact.linkedin && (
                <Trans>LinkedIn profile: {bindings.contact.linkedin.name}. </Trans>
              )}
              <Trans>
                Conversation: {bindings.conversation.object.name}. Notes:{' '}
                {bindings.conversation.notes.name}.
              </Trans>
            </Muted>
          ) : null}
        </details>
      ) : null}
    </SettingsFrame>
  );
}
