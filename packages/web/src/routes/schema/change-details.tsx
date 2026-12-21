import type { I18n } from '@lingui/core';
import { t as translate } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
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
  const { t, i18n } = useLingui();
  return (
    <ChangeList label={t`What changes`}>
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
  const { i18n } = useLingui();
  return useMemo(() => groupSchemaDiff(operations, i18n), [operations, i18n.locale, i18n]);
}

export function isInitialWorkspaceSetup(change: SchemaChange) {
  return change.workspaceBindingsDiff?.from === null && !change.isDestructive;
}

function destinations(bindings: WorkspaceBindingsInput | null, i18n: I18n) {
  if (!bindings) return translate(i18n)`No destinations configured`;
  const { contact, conversation } = bindings;
  const fields = [contact.emails, contact.phones, contact.linkedin].filter(Boolean).join(', ');
  return translate(
    i18n,
  )`Contact: ${contact.object} (${fields}). Conversation: ${conversation.object} (${conversation.notes}).`;
}

export function WorkspaceBindingChanges({ diff }: { diff: WorkspaceBindingsDiff }) {
  const { i18n } = useLingui();
  return (
    <Stack>
      <p className="text-sm font-medium">
        <Trans>Workspace destinations</Trans>
      </p>
      <Muted>
        <Trans>Previous: {destinations(diff.from, i18n)}</Trans>
      </Muted>
      <p className="text-sm">
        <Trans>Proposed: {destinations(diff.to, i18n)}</Trans>
      </p>
      {diff.affectedVoiceAgents.length > 0 && (
        <p className="text-sm">
          <Trans>
            Calling automations that would lose their notes destination:{' '}
            {diff.affectedVoiceAgents.map((agent) => agent.name).join(', ')}
          </Trans>
        </p>
      )}
    </Stack>
  );
}
