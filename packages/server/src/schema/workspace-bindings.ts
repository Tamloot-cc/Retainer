import type { WorkspaceBindingsInput, WorkspaceBindingsView } from '@retainer/shared';
import { HIDDEN_TYPE_IDS, WORKSPACE_BINDING_REQUIREMENTS, writeRules } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import type { CompiledSchema } from './compiled.js';
import type { FieldState, ObjectState, SchemaState } from './types.js';

/** The workspace column uses workspace-local database IDs, with the same shape as the request. */
export async function readWorkspaceBindings(tx: Tx, workspaceId: string) {
  const [row] = await tx<{ workspace_bindings: WorkspaceBindingsInput | null }[]>`
    select workspace_bindings from workspaces where id = ${workspaceId}`;
  return row?.workspace_bindings ?? null;
}

/** Translates every object and field reference in a pair of bindings. */
export function mapBindings<O, F>(
  bindings: {
    contact: { object: O; emails: F; phones: F; linkedin?: F | undefined };
    conversation: { object: O; notes: F };
  },
  object: (ref: O) => string,
  field: (ref: F) => string,
): WorkspaceBindingsInput {
  const { contact, conversation } = bindings;
  return {
    contact: {
      object: object(contact.object),
      emails: field(contact.emails),
      phones: field(contact.phones),
      ...(contact.linkedin !== undefined && { linkedin: field(contact.linkedin) }),
    },
    conversation: {
      object: object(conversation.object),
      notes: field(conversation.notes),
    },
  };
}

export function visibleActive(object: ObjectState) {
  return object.status === 'active' && !HIDDEN_TYPE_IDS.has(object.universalId);
}

/** Whether the workspace has any type of its own, beyond Calendar and the memory profiles. */
export function hasBusinessTypes(state: SchemaState) {
  return state.objects.some((o) => visibleActive(o) && o.class !== 'calendar');
}

/** What stops an active field from filling a binding, by requirement. */
export function bindingFieldProblems(
  field: FieldState,
  rule: { types: readonly string[]; unique: boolean },
  readOnly?: ReadonlySet<string>,
): ('field_type' | 'nullable' | 'unique' | 'writable')[] {
  if (!rule.types.includes(field.type)) return ['field_type'];
  const writable =
    !field.settings.isInverse &&
    !field.coreRole &&
    !(field.id && readOnly?.has(field.id)) &&
    !readOnly?.has(field.universalId);
  return [
    ...(writeRules(field).acceptsNull ? [] : (['nullable'] as const)),
    ...(field.isUnique === rule.unique ? [] : (['unique'] as const)),
    ...(writable ? [] : (['writable'] as const)),
  ];
}

export function acceptsNotes(field: FieldState, readOnly?: ReadonlySet<string>) {
  return (
    field.status === 'active' &&
    !bindingFieldProblems(field, WORKSPACE_BINDING_REQUIREMENTS.conversation.notes, readOnly).length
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
  const linkedin = linkedInBindingField(schema, bindings);
  if (!contact || !conversation || !label?.id || !emails?.id || !phones?.id || !notes?.id)
    return null;
  return {
    contact: {
      object: { id: contact.id, name: contact.name },
      label: { id: label.id, name: label.name },
      emails: { id: emails.id, name: emails.name },
      phones: { id: phones.id, name: phones.name },
      ...(linkedin?.id && { linkedin: { id: linkedin.id, name: linkedin.name } }),
    },
    conversation: {
      object: { id: conversation.id, name: conversation.name },
      notes: { id: notes.id, name: notes.name },
    },
  };
}

/** The bound contact's active LinkedIn profile field, when the workspace binds one. */
export function linkedInBindingField(
  schema: CompiledSchema,
  bindings: WorkspaceBindingsInput | null,
) {
  const id = bindings?.contact.linkedin;
  const contact = bindings && schema.objectsById.get(bindings.contact.object);
  const field = id ? contact?.fieldsById.get(id) : undefined;
  return field?.status === 'active' && field.type === 'links' ? field : undefined;
}
