import type { ExtensionBinding, ExtensionBindingChoices } from '@retainer/extension';
import type { RecordingNotesPlan, RecordingNotesSettingsInput } from '@retainer/shared';
import { z } from 'zod';
import type { Caller } from '../caller.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import {
  notesFields,
  personMapping,
  personOptions,
  readNotesSettings,
} from '../recordings/notes-settings.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';
import { runSchemaChange } from '../schema-engine/engine.js';
import { resolveBindingPlan } from './bindings.js';

const NOTES_ID = 'fd503ffc-d58e-43ed-898f-775dba099ca1';
const PERSON_ID = 'f6aa9b76-67c0-4289-8804-e670dfe8703b';
const EMAIL_ID = '7d2ac5ba-8940-41a6-9ea2-e15a8b917c6a';
const NAME_ID = '24729df0-9fe9-4772-86ca-7d10b8bf77b1';
const EMAIL_FIELD = {
  universalId: EMAIL_ID,
  name: 'emails',
  label: 'Emails',
  type: 'emails',
  isUnique: true,
} as const;
const NAME_FIELD = { universalId: NAME_ID, name: 'name', label: 'Name', type: 'text' } as const;

const person: ExtensionBinding = {
  key: 'person',
  label: 'New people',
  description: 'People who took part and have no existing record',
  required: false,
  class: 'entity',
  access: 'write',
  match: 'email',
  creates: true,
  create: {
    universalId: PERSON_ID,
    nameSingular: 'person',
    namePlural: 'people',
    labelSingular: 'Person',
    labelPlural: 'People',
    labelField: 'name',
    fields: [EMAIL_FIELD, NAME_FIELD],
  },
  fields: [
    {
      key: 'email',
      label: 'Emails',
      types: ['emails'],
      required: true,
      create: EMAIL_FIELD,
    },
    {
      key: 'name',
      label: 'Name',
      types: ['text', 'full_name'],
      required: true,
      create: NAME_FIELD,
    },
  ],
};

// The reason on a saved choice; fitNotesPlan keeps those choices from the model.
const SAVED_MAPPING = 'Uses the saved mapping.';

export async function recordingNotesPlan(
  tx: Tx,
  schema: CompiledSchema,
  eventTypeId: string | null,
): Promise<RecordingNotesPlan> {
  const rows = await tx<{ type: string }[]>`select distinct v.definition->>'event' as type
    from customer_agents a join customer_agent_versions v on v.id=a.active_version_id
    where v.definition->'voice'->>'record' is distinct from 'false'`;
  const current = await readNotesSettings(tx);
  const types = new Set([eventTypeId]);
  for (const { type } of rows) {
    const object = schema.objectsByUniversalId.get(type) ?? schema.objectsById.get(type);
    if (object) types.add(object.id);
  }
  const fields = [...types].flatMap((typeId) => {
    const object = typeId && schema.objectsById.get(typeId);
    if (!typeId || !object || object.hidden || !object.isEvent || object.state.status !== 'active')
      return [];
    const options = notesFields(object);
    const saved = options.find((f) => f.id === current.notes_fields[typeId]);
    const matching = options.find((f) => /^(ai notes|notes|meeting notes)$/i.test(f.label));
    const match = saved ?? matching;
    return [
      {
        typeId,
        label: object.state.labelSingular,
        field: match?.id ?? 'create',
        options: options.flatMap((f) => (f.id ? [{ id: f.id, label: f.label }] : [])),
        reason: saved
          ? SAVED_MAPPING
          : matching
            ? 'Found a notes field on this event type.'
            : 'Adds an AI notes field to this event type.',
      },
    ];
  });
  const people = [...schema.objectsByName.values()]
    .filter((o) => !o.isEvent && !o.hidden)
    .map(personOptions)
    .filter((o) => o.emails.length && o.names.length)
    .map((o) => ({
      ...o,
      names: o.names.filter(
        (name) =>
          personMapping(
            {
              ...current,
              person_type_id: o.typeId,
              person_fields: { email: o.emails[0]?.id, name: name.id },
            },
            schema,
          ) !== null,
      ),
    }))
    .filter((o) => o.names.length);
  const saved = personMapping(current, schema);
  const match = people.find((o) => /^(person|contact|people)$/i.test(o.label));
  const email = match?.emails[0]?.id;
  const name =
    match?.names.find((f) => /^(name|full name)$/i.test(f.label))?.id ?? match?.names[0]?.id;
  const company = match?.companies.find((f) => f.id !== name)?.id;
  return {
    fields,
    people,
    person:
      saved ??
      (current.person_type_id || Object.keys(current.notes_fields).length
        ? null
        : match && email && name
          ? { typeId: match.typeId, email, name, ...(company ? { company } : {}) }
          : 'create'),
    personReason: saved
      ? SAVED_MAPPING
      : match
        ? 'Found a person type with a unique email.'
        : 'A Person type can store guests with a new email address.',
  };
}

export async function applyRecordingNotesSettings(
  tx: Tx,
  caller: Caller,
  schema: CompiledSchema,
  eventTypeId: string | null,
  input: RecordingNotesSettingsInput,
) {
  const current = await readNotesSettings(tx);
  const fields = { ...current.notes_fields };
  const plan = await recordingNotesPlan(tx, schema, eventTypeId);
  const declarations: ExtensionBinding[] = [];
  const choices: ExtensionBindingChoices = {};
  const error = (message: string) => new AppError(422, 'invalid_notes_mapping', message);
  const newFields = new Map<string, string>();
  for (const [type, field] of Object.entries(input.fields ?? {})) {
    const object = schema.objectsById.get(type);
    if (!object || !plan.fields.some((candidate) => candidate.typeId === type)) {
      throw error('Choose an event type that receives recordings.');
    }
    if (field !== 'create') {
      if (!notesFields(object).some((f) => f.id === field))
        throw error('Choose an optional text field on the event type.');
      fields[type] = field;
      continue;
    }
    const key = `meeting${declarations.length}`;
    let name = 'aiNotes';
    for (let n = 2; object.fieldsByName.has(name); n++) name = `aiNotes${n}`;
    declarations.push({
      key,
      label: object.state.labelSingular,
      description: 'Written notes from the recording',
      required: true,
      class: 'event',
      access: 'write',
      fields: [
        {
          key: 'notes',
          label: 'AI notes',
          types: ['text'],
          required: true,
          create: {
            universalId: NOTES_ID,
            name,
            label: name === 'aiNotes' ? 'AI notes' : `AI notes (${name.slice(7)})`,
            type: 'text',
            isNullable: true,
            isSearchable: true,
          },
        },
      ],
    });
    choices[key] = {
      action: 'existing',
      objects: [object.name],
      fields: { notes: { action: 'create' } },
    };
    newFields.set(key, type);
  }
  let personType = current.person_type_id;
  let personFields = current.person_fields;
  if (input.person === null) {
    personType = null;
    personFields = {};
  } else if (input.person === 'create') {
    declarations.push(person);
    choices.person = { action: 'create' };
  } else if (input.person) {
    const { typeId, ...candidate } = input.person;
    const valid = personMapping(
      { ...current, person_type_id: typeId, person_fields: candidate },
      schema,
    );
    if (!valid || (candidate.company && candidate.company !== valid.company))
      throw error('Choose a person type with a name and a unique email field.');
    personType = typeId;
    personFields = candidate;
  }
  let updatedSchema = schema;
  if (declarations.length) {
    const resolved = resolveBindingPlan(
      schema.state,
      { name: 'recording-notes', bindings: declarations },
      choices,
      null,
      'everyone',
    );
    const change = await runSchemaChange(tx, {
      workspaceId: caller.workspaceId,
      actor: caller.actor,
      scopes: caller.scopes,
      ...(caller.staff ? { staff: caller.staff } : {}),
      operations: resolved.operations,
      reason: 'Set up AI recording notes',
    });
    if (change.status !== 'applied' && change.status !== 'unchanged')
      throw error(change.change?.error ?? 'The notes schema could not be saved.');
    updatedSchema = await getSchema(tx, caller.workspaceId);
    for (const [key, type] of newFields) {
      const field = resolved.plan.destinations[key]?.fields.notes?.id;
      const id = notesFields(updatedSchema.objectsById.get(type)).find(
        (f) => f.universalId === field,
      )?.id;
      if (!id) throw error('The new notes field was unavailable.');
      fields[type] = id;
    }
    const newPerson = resolved.plan.destinations.person;
    if (newPerson) {
      const object = updatedSchema.objectsByUniversalId.get(newPerson.objects[0] ?? '');
      const email = object?.activeFields.find(
        (f) => f.universalId === newPerson.fields.email?.id,
      )?.id;
      const name = object?.activeFields.find(
        (f) => f.universalId === newPerson.fields.name?.id,
      )?.id;
      if (!object || !email || !name) throw error('The new person type was unavailable.');
      personType = object.id;
      personFields = { email, name };
    }
  }
  if (!input.enabled) {
    await tx`update recordings set notes_status='off',notes_answer=null,lease_until=null,updated_at=clock_timestamp()
      where notes_status='pending'`;
  }
  await tx`update recording_settings set notes_enabled=${input.enabled},
    notes_fields=${tx.json(fields)}, person_type_id=${personType}, person_fields=${tx.json(personFields)},
    notes_instructions=${input.instructions === undefined ? current.notes_instructions : input.instructions}
    where workspace_id=${caller.workspaceId}`;
  return updatedSchema;
}

const modelPlan = z.strictObject({
  notes: z.array(
    z.object({ typeId: z.string(), field: z.string(), reason: z.string().trim().min(1).max(300) }),
  ),
  person: z.object({
    typeId: z.string(),
    email: z.string(),
    name: z.string(),
    company: z.string(),
    reason: z.string().trim().min(1).max(300),
  }),
});

export type NotesPlanModel = (workspaceId: string, plan: RecordingNotesPlan) => Promise<unknown>;
export function needsNotesSuggestion(plan: RecordingNotesPlan) {
  return (
    plan.fields.some((entry) => entry.reason !== SAVED_MAPPING) ||
    (plan.person !== null && plan.personReason !== SAVED_MAPPING)
  );
}

export function fitNotesPlan(plan: RecordingNotesPlan, answer: unknown): RecordingNotesPlan {
  const parsed = modelPlan.safeParse(answer);
  if (!parsed.success) return plan;
  const fields = plan.fields.map((entry) => {
    const choice = parsed.data.notes.find((item) => item.typeId === entry.typeId);
    if (
      !choice ||
      entry.reason === SAVED_MAPPING ||
      (choice.field !== 'create' && !entry.options.some((field) => field.id === choice.field))
    )
      return entry;
    return { ...entry, field: choice.field, reason: choice.reason };
  });
  const choice = parsed.data.person;
  if (plan.personReason === SAVED_MAPPING || plan.person === null) return { ...plan, fields };
  const candidate = plan.people.find((entry) => entry.typeId === choice.typeId);
  if (choice.typeId === 'create')
    return { ...plan, fields, person: 'create', personReason: choice.reason };
  if (
    !candidate ||
    !candidate.emails.some((field) => field.id === choice.email) ||
    !candidate.names.some((field) => field.id === choice.name)
  )
    return { ...plan, fields };
  const company = candidate.companies.some(
    (field) => field.id === choice.company && field.id !== choice.name,
  )
    ? choice.company
    : null;
  return {
    ...plan,
    fields,
    personReason: choice.reason,
    person: {
      typeId: choice.typeId,
      email: choice.email,
      name: choice.name,
      ...(company ? { company } : {}),
    },
  };
}
