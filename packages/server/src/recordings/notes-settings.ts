import type {
  RecordingNotesPlan,
  RecordingNotesSettingsInput,
  WorkspaceBindingsInput,
} from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { readOnlyFieldsFor } from '../extension-runtime/owned-fields.js';
import type { CompiledObject, CompiledSchema } from '../schema/compiled.js';
import {
  acceptsNotes,
  readWorkspaceBindings,
  visibleActive,
} from '../schema/workspace-bindings.js';

export type NotesSettingsRow = {
  notes_enabled: boolean;
  notes_fields: Record<string, string>;
  create_guests: boolean;
  person_type_id: string | null;
  person_fields: { company?: string };
  notes_instructions: string | null;
};

const emptyNotesSettings: NotesSettingsRow = {
  notes_enabled: false,
  notes_fields: {},
  create_guests: false,
  person_type_id: null,
  person_fields: {},
  notes_instructions: null,
};

export async function readNotesSettings(tx: Tx, lock = false): Promise<NotesSettingsRow> {
  const [row] = await tx<
    NotesSettingsRow[]
  >`select notes_enabled,notes_fields,create_guests,person_type_id,
    person_fields,notes_instructions from recording_settings ${lock ? tx`for share` : tx``}`;
  return row ?? emptyNotesSettings;
}

export function notesFields(object: CompiledObject | undefined, readOnly?: ReadonlySet<string>) {
  if (!object?.isEvent || !visibleActive(object.state)) return [];
  return object.activeFields.filter((field) => acceptsNotes(field, readOnly));
}

function companies(object: CompiledObject, readOnly?: ReadonlySet<string>) {
  return object.activeFields.flatMap((field) =>
    field.id &&
    field.id !== object.labelField?.id &&
    !readOnly?.has(field.id) &&
    !field.settings.isInverse &&
    (field.type === 'text' ||
      (field.type === 'relation' &&
        !!field.settings.targetObjectId &&
        field.settings.relationCardinality === 'many_to_one'))
      ? [{ id: field.id, label: field.label }]
      : [],
  );
}

export function personMapping(
  settings: NotesSettingsRow,
  schema: CompiledSchema,
  bindings: WorkspaceBindingsInput | null,
  readOnly?: ReadonlySet<string>,
) {
  if (!bindings) return null;
  const object = schema.objectsById.get(bindings.contact.object);
  const name = object?.labelField?.id;
  if (!object || !name) return null;
  const company =
    settings.person_type_id === object.id &&
    companies(object, readOnly).find((f) => f.id === settings.person_fields.company)?.id;
  return { typeId: object.id, email: bindings.contact.emails, name, company: company || null };
}

export function configuredNotesField(
  schema: CompiledSchema,
  settings: NotesSettingsRow,
  type: string,
  bindings: WorkspaceBindingsInput | null,
  readOnly?: ReadonlySet<string>,
) {
  const field =
    bindings?.conversation.object === type
      ? bindings.conversation.notes
      : settings.notes_fields[type];
  return notesFields(schema.objectsById.get(type), readOnly).find((f) => f.id === field);
}

export async function capturedNotesField(
  tx: Tx,
  workspaceId: string,
  object: CompiledObject | undefined,
  id: string | null,
) {
  if (!id || !object) return undefined;
  const readOnly = await readOnlyFieldsFor(tx, { workspaceId }, [id]);
  return notesFields(object, readOnly).find((f) => f.id === id);
}

/** Shared by ordinary logging, customer calls, and late transcription. */
export async function enqueueNotes(tx: Tx, id: string, eventId: string) {
  // Let the worker report an invalid captured field as failed/write even if
  // it became invalid before a late transcript was received.
  await tx`update recordings r set notes_status='pending',due_at=clock_timestamp(),updated_at=clock_timestamp()
    from records e, recording_settings s
    where r.id=${id} and r.status='done' and r.notes_status='off' and r.transcript='ready'
      and jsonb_array_length(r.turns)>0 and r.event_id=${eventId} and r.notes_field_id is not null
      and e.id=r.event_id and e.deleted_at is null and s.workspace_id=r.workspace_id and s.notes_enabled`;
}

export async function recordingNotesTypeIds(
  tx: Tx,
  schema: CompiledSchema,
  bindings: WorkspaceBindingsInput | null,
) {
  const agents = await tx<{ type: string }[]>`select distinct v.definition->>'event' as type
    from customer_agents a join customer_agent_versions v
      on v.id=a.active_version_id and v.workspace_id=a.workspace_id
    where v.definition->'voice'->>'record' is distinct from 'false'`;
  const ids = new Set<string>();
  if (bindings) ids.add(bindings.conversation.object);
  for (const { type } of agents) {
    const object = schema.objectsByUniversalId.get(type) ?? schema.objectsById.get(type);
    if (object?.isEvent && visibleActive(object.state)) ids.add(object.id);
  }
  return ids;
}

export async function recordingNotesPlan(
  tx: Tx,
  schema: CompiledSchema,
  workspaceId: string,
): Promise<RecordingNotesPlan> {
  const [bindings, current, readOnly] = await Promise.all([
    readWorkspaceBindings(tx, workspaceId),
    readNotesSettings(tx),
    readOnlyFieldsFor(tx, { workspaceId }),
  ]);
  const contact = bindings && schema.objectsById.get(bindings.contact.object);
  const ids = await recordingNotesTypeIds(tx, schema, bindings);
  return {
    fields: [...ids].flatMap((id) => {
      const object = schema.objectsById.get(id);
      if (!object?.isEvent || !visibleActive(object.state)) return [];
      const field = configuredNotesField(schema, current, id, bindings, readOnly);
      const workspaceBinding = bindings?.conversation.object === id;
      return [
        {
          typeId: id,
          label: object.state.labelSingular,
          field: field?.id ?? null,
          fieldLabel: field?.label ?? null,
          workspaceBinding,
          options: workspaceBinding
            ? []
            : notesFields(object, readOnly).flatMap((f) =>
                f.id ? [{ id: f.id, label: f.label }] : [],
              ),
        },
      ];
    }),
    contact: contact
      ? { label: contact.state.labelSingular, companies: companies(contact, readOnly) }
      : null,
  };
}

export async function applyRecordingNotesSettings(
  tx: Tx,
  caller: Caller,
  schema: CompiledSchema,
  bindings: WorkspaceBindingsInput | null,
  input: RecordingNotesSettingsInput,
) {
  const current = await readNotesSettings(tx);
  const readOnly = await readOnlyFieldsFor(tx, { workspaceId: caller.workspaceId });
  const fields = { ...current.notes_fields };
  const error = (message: string) => new AppError(422, 'invalid_notes_mapping', message);
  const plan = input.fields && (await recordingNotesPlan(tx, schema, caller.workspaceId));
  for (const [type, field] of Object.entries(input.fields ?? {})) {
    if (type === bindings?.conversation.object)
      throw error('The workspace schema sets the default conversation notes field.');
    if (field === null) {
      delete fields[type];
      continue;
    }
    if (
      !plan ||
      !plan.fields.some(
        (item) => item.typeId === type && item.options.some((option) => option.id === field),
      )
    )
      throw error(
        'Choose a writable, optional, non-unique text field on a published customer agent’s event type.',
      );
    fields[type] = field;
  }
  const person = personMapping(current, schema, bindings, readOnly);
  const contact = person && schema.objectsById.get(person.typeId);
  const company = input.guestCompany === undefined ? person?.company : input.guestCompany;
  if (company && (!contact || !companies(contact, readOnly).some((field) => field.id === company)))
    throw error('Choose a writable company field on the workspace contact type.');

  if (!input.enabled) {
    await tx`update recordings set notes_status='off',notes_answer=null,lease_until=null,updated_at=clock_timestamp()
      where notes_status='pending'`;
  }
  await tx`update recording_settings set notes_enabled=${input.enabled}, notes_fields=${tx.json(fields)},
    create_guests=${input.createGuests ?? current.create_guests},
    person_type_id=${company ? (person?.typeId ?? null) : null},
    person_fields=${tx.json(company ? { company } : {})},
    notes_instructions=${input.instructions === undefined ? current.notes_instructions : input.instructions}
    where workspace_id=${caller.workspaceId}`;
}
