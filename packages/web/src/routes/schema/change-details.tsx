import type {
  SchemaChange,
  SchemaDiffOperation,
  WorkspaceBindingsDiff,
  WorkspaceBindingsInput,
} from '@retainer/shared';
import { useMemo } from 'react';
import { Muted, ObjectIcon, Stack } from '../../ui/index.js';
import { ChangeBadge, ChangeField, ChangeGroup, ChangeList } from '../../ui/review.js';
import { groupSchemaDiff, type ObjectChange } from './schema-model.js';

/**
 * What a schema change does, as the engine computed it, grouped by object and
 * then by field, each part marked new, edited or deleted, with every property
 * before and after.
 */
export function SchemaChangeDetails({ groups }: { groups: ObjectChange[] }) {
  return (
    <ChangeList label="What changes">
      {groups.map((g) => (
        <ChangeGroup
          key={g.id}
          icon={<ObjectIcon name={g.object} objectClass={g.objectClass} size={15} />}
          title={g.label}
          badge={g.kind === 'changed' ? null : <ChangeBadge kind={g.kind} />}
          lines={g.details}
        >
          {g.fields.map((f) => (
            <ChangeField
              key={f.id}
              title={f.label}
              type={f.type}
              badge={<ChangeBadge kind={f.kind} />}
              lines={f.details}
            />
          ))}
        </ChangeGroup>
      ))}
    </ChangeList>
  );
}

/** A change's diff grouped by object and field. */
export function useSchemaChangeGroups(operations: SchemaDiffOperation[]) {
  return useMemo(() => groupSchemaDiff(operations), [operations]);
}

export function isInitialWorkspaceSetup(change: SchemaChange) {
  return change.workspaceBindingsDiff?.from === null && !change.isDestructive;
}

function destinations(bindings: WorkspaceBindingsInput | null) {
  if (!bindings) return 'No destinations configured';
  const { contact, conversation } = bindings;
  const fields = [contact.emails, contact.phones, contact.linkedin].filter(Boolean).join(', ');
  return `Contact: ${contact.object} (${fields}). Conversation: ${conversation.object} (${conversation.notes}).`;
}

export function WorkspaceBindingChanges({ diff }: { diff: WorkspaceBindingsDiff }) {
  return (
    <Stack>
      <p className="text-sm font-medium">Workspace destinations</p>
      <Muted>Previous: {destinations(diff.from)}</Muted>
      <p className="text-sm">Proposed: {destinations(diff.to)}</p>
      {diff.affectedCustomerAgents.length > 0 && (
        <p className="text-sm">
          Customer agents that would lose their notes destination:{' '}
          {diff.affectedCustomerAgents.map((agent) => agent.name).join(', ')}
        </p>
      )}
    </Stack>
  );
}
