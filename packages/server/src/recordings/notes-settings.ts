import type { RecordingNotesPlan, RecordingNotesSettingsInput } from '@retainer/shared';
import { writeRules } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import type { CompiledObject, CompiledSchema } from '../schema/compiled.js';

export type NotesSettingsRow = {
  notes_enabled: boolean;
  notes_fields: Record<string, string>;
  person_type_id: string | null;
  person_fields: Partial<Record<'email' | 'name' | 'company', string>>;
  notes_instructions: string | null;
};

export const emptyNotesSettings: NotesSettingsRow = {
  notes_enabled: false,
  notes_fields: {},
  person_type_id: null,
  person_fields: {},
  notes_instructions: null,
};

export async function readNotesSettings(tx: Tx, lock = false): Promise<NotesSettingsRow> {
  const [row] = await tx<NotesSettingsRow[]>`select notes_enabled,notes_fields,person_type_id,
    person_fields,notes_instructions from recording_settings ${lock ? tx`for share` : tx``}`;
  return row ?? emptyNotesSettings;
}

export function notesFields(object: CompiledObject | undefined) {
  if (!object?.isEvent || object.hidden || object.state.status !== 'active') return [];
  return object.activeFields.filter(
    (field) =>
      field.type === 'text' &&
      field.id !== object.core?.title.id &&
      field.id !== object.core?.summary.id &&
      !writeRules(field).required,
  );
}

export function personOptions(object: CompiledObject): RecordingNotesPlan['people'][number] {
  const fields = object.activeFields.filter((field) => !field.settings.isInverse);
  const options = (select: typeof fields) =>
    select.flatMap(({ id, label }) => (id ? [{ id, label }] : []));
  return {
    typeId: object.id,
    label: object.state.labelSingular,
    emails: options(fields.filter((field) => field.type === 'emails' && field.isUnique)),
    names: options(fields.filter((field) => field.type === 'full_name' || field.type === 'text')),
    companies: options(
      fields.filter(
        (field) =>
          (field.type === 'text' || field.type === 'relation') &&
          /^(company|organization|organisation|employer)$/i.test(field.name),
      ),
    ),
  };
}

export function personMapping(
  settings: NotesSettingsRow,
  schema: CompiledSchema,
): Exclude<RecordingNotesSettingsInput['person'], string | null | undefined> | null {
  const object = settings.person_type_id && schema.objectsById.get(settings.person_type_id);
  if (!object || object.isEvent || object.hidden || object.state.status !== 'active') return null;
  const { email, name, company } = settings.person_fields;
  const choices = personOptions(object);
  if (
    !email ||
    !name ||
    !choices.emails.some((f) => f.id === email) ||
    !choices.names.some((f) => f.id === name)
  )
    return null;
  if (
    object.activeFields.some(
      (field) =>
        field.id !== email &&
        field.id !== name &&
        !field.settings.isInverse &&
        writeRules(field).required,
    )
  )
    return null;
  return {
    typeId: object.id,
    email,
    name,
    ...(company !== name && choices.companies.some((f) => f.id === company) ? { company } : {}),
  };
}

export function configuredNotesField(
  schema: CompiledSchema,
  settings: NotesSettingsRow,
  type: string,
) {
  return notesFields(schema.objectsById.get(type)).find(
    (f) => f.id === settings.notes_fields[type],
  );
}

/** Shared by ordinary logging, customer calls, and late transcription. */
export async function enqueueNotes(tx: Tx, id: string, eventId: string) {
  await tx`update recordings r set notes_status='pending',due_at=clock_timestamp(),updated_at=clock_timestamp()
    from records e, recording_settings s, fields f
    where r.id=${id} and r.status='done' and r.notes_status='off' and r.transcript='ready'
      and jsonb_array_length(r.turns)>0 and e.id=${eventId} and e.deleted_at is null
      and s.notes_enabled and f.id::text=s.notes_fields->>e.object_type_id::text
      and f.object_type_id=e.object_type_id and f.status='active' and f.type='text'
      and f.is_nullable and f.core_role is null`;
}
