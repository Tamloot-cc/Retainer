import type { WorkspaceBindingsInput, WorkspaceBindingsView } from '@retainer/shared';
import { HIDDEN_TYPE_IDS, writeRules } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import type { CompiledSchema } from './compiled.js';
import type { FieldState, ObjectState } from './types.js';

/** The workspace column uses workspace-local database IDs, with the same shape as the request. */
export async function readWorkspaceBindings(tx: Tx, workspaceId: string) {
  const [row] = await tx<{ workspace_bindings: WorkspaceBindingsInput | null }[]>`
    select workspace_bindings from workspaces where id = ${workspaceId}`;
  return row?.workspace_bindings ?? null;
}

export function visibleActive(object: ObjectState | undefined): object is ObjectState {
  return !!object && object.status === 'active' && !HIDDEN_TYPE_IDS.has(object.universalId);
}

export function acceptsNotes(field: FieldState, readOnly?: ReadonlySet<string>) {
  return (
    field.status === 'active' &&
    field.type === 'text' &&
    !field.coreRole &&
    !field.isUnique &&
    !field.settings.isInverse &&
    !(field.id && readOnly?.has(field.id)) &&
    writeRules(field).acceptsNull
  );
}

export function presentWorkspaceBindings(
  schema: CompiledSchema,
  bindings: WorkspaceBindingsInput | null,
): WorkspaceBindingsView | null {
  if (!bindings) return null;
  const contact = schema.objectsById.get(bindings.contact.object);
  const conversation = schema.objectsById.get(bindings.conversation.object);
  const label = contact?.labelField;
  const emails = contact?.fieldsById.get(bindings.contact.emails);
  const phones = contact?.fieldsById.get(bindings.contact.phones);
  const notes = conversation?.fieldsById.get(bindings.conversation.notes);
  if (!contact || !conversation || !label?.id || !emails?.id || !phones?.id || !notes?.id)
    return null;
  return {
    contact: {
      object: { id: contact.id, name: contact.name },
      label: { id: label.id, name: label.name },
      emails: { id: emails.id, name: emails.name },
      phones: { id: phones.id, name: phones.name },
    },
    conversation: {
      object: { id: conversation.id, name: conversation.name },
      notes: { id: notes.id, name: notes.name },
    },
  };
}
