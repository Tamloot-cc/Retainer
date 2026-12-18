import { Link } from '@tanstack/react-router';
import { Clock } from 'lucide-react';
import { lazy, Suspense } from 'react';
import { SettingsFrame, useSettingsNavigation } from '../../accounts/settings-navigation.js';
import { useWorkspace } from '../../api/client.js';
import { Button, Muted, Notice, Tabs } from '../../ui/index.js';
import { useView } from '../state.js';
import { HistoryTab } from './history-tab.js';
import { ObjectsTab } from './objects-tab.js';
import { useSchemaChanges } from './schema-model.js';

const DiagramTab = lazy(() => import('./diagram-tab.js').then((m) => ({ default: m.DiagramTab })));

export function SchemaPage() {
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
              {pending} proposed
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
          { value: 'objects', label: 'Objects', count: schema.objects.length },
          { value: 'diagram', label: 'Diagram' },
          { value: 'history', label: 'Change history', count: all.data?.total },
        ]}
      />
      {tab === 'objects' ? (
        <ObjectsTab />
      ) : tab === 'diagram' ? (
        <Suspense fallback={<Notice>Loading diagram…</Notice>}>
          <DiagramTab />
        </Suspense>
      ) : (
        <HistoryTab />
      )}
      <details className="text-sm">
        <summary className="cursor-pointer py-2 font-medium pointer-coarse:min-h-11">
          Schema details
        </summary>
        <Muted>
          Version {schema.workspace.schemaVersion}
          {templates ? ` · Template: ${templates}` : ''}
          {' · Agents propose changes; people approve them.'}
        </Muted>
        {bindings ? (
          <Muted>
            Workspace contact: {bindings.contact.object.name}.{' '}
            {bindings.contact.linkedin && <>LinkedIn profile: {bindings.contact.linkedin.name}. </>}
            Conversation: {bindings.conversation.object.name}. Notes:{' '}
            {bindings.conversation.notes.name}.
          </Muted>
        ) : null}
      </details>
    </SettingsFrame>
  );
}
