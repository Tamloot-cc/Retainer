import type { WorkspaceBindingsDiff, WorkspaceBindingsInput } from '@retainer/shared';
import { writeRules } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { readOnlyFieldsFor } from '../extension-runtime/owned-fields.js';
import {
  type FieldState,
  type ObjectState,
  type SchemaIssue,
  type SchemaState,
  SchemaValidationError,
} from '../schema/types.js';
import { acceptsNotes, visibleActive } from '../schema/workspace-bindings.js';

export type WorkspaceBindingsReview = {
  from: WorkspaceBindingsInput | null;
  existingTargets: (string | null)[];
  diff: WorkspaceBindingsDiff;
};

export function sameBindings(a: WorkspaceBindingsInput | null, b: WorkspaceBindingsInput | null) {
  return (
    a === b ||
    (!!a &&
      !!b &&
      a.contact.object === b.contact.object &&
      a.contact.emails === b.contact.emails &&
      a.contact.phones === b.contact.phones &&
      a.conversation.object === b.conversation.object &&
      a.conversation.notes === b.conversation.notes)
  );
}

export async function workspaceBindingState(tx: Tx, workspaceId: string) {
  const [row] = await tx<
    { workspace_bindings: WorkspaceBindingsInput | null; initialized_at: Date | null }[]
  >`
    select workspace_bindings, initialized_at from workspaces where id = ${workspaceId}`;
  return {
    saved: row?.workspace_bindings ?? null,
    legacy: !!row?.initialized_at && !row.workspace_bindings,
  };
}

type BindingTargets = {
  contact: { object: ObjectState; label: FieldState; emails: FieldState; phones: FieldState };
  conversation: { object: ObjectState; notes: FieldState };
};

function bindingKeys(
  targets: BindingTargets,
  objectKey: (object: ObjectState) => string,
  fieldKey: (field: FieldState) => string,
): WorkspaceBindingsInput {
  return {
    contact: {
      object: objectKey(targets.contact.object),
      emails: fieldKey(targets.contact.emails),
      phones: fieldKey(targets.contact.phones),
    },
    conversation: {
      object: objectKey(targets.conversation.object),
      notes: fieldKey(targets.conversation.notes),
    },
  };
}

export function validateWorkspaceBindings(
  state: SchemaState,
  saved: WorkspaceBindingsInput | null,
  submitted: WorkspaceBindingsInput | undefined,
  readOnly: ReadonlySet<string>,
  legacy = false,
) {
  const declaration = submitted ?? saved;
  const issues: SchemaIssue[] = [];
  const issue = (path: string, requirement: string, message: string) =>
    issues.push({ path: `workspaceBindings.${path}`, requirement, message });
  if (!declaration) {
    if (!legacy && state.objects.some((o) => visibleActive(o) && o.class !== 'calendar')) {
      issue(
        'contact',
        'required',
        'Declare an active contact entity with a label, unique emails, and non-unique phones.',
      );
      issue(
        'conversation',
        'required',
        'Declare an active conversation event with an optional, non-unique text field for notes.',
      );
    }
    if (issues.length) throw new SchemaValidationError(issues);
    return null;
  }

  const objectFor = (ref: string, role: 'contact' | 'conversation', kind: 'entity' | 'event') => {
    const object = state.objects.find(
      (o) => (submitted ? o.nameSingular : o.id) === ref && visibleActive(o),
    );
    if (object?.class === kind) return object;
    issue(
      `${role}.object`,
      kind,
      `Choose an active, visible ${kind} by its singular API name in the resulting schema.`,
    );
  };
  const contact = objectFor(declaration.contact.object, 'contact', 'entity');
  const conversation = objectFor(declaration.conversation.object, 'conversation', 'event');
  const fieldFor = (object: ObjectState, ref: string) =>
    object.fields.find((f) => f.status === 'active' && (submitted ? f.name : f.id) === ref);
  const label = contact?.fields.find(
    (f) => f.universalId === contact.labelFieldId && f.status === 'active',
  );
  const emails = contact && fieldFor(contact, declaration.contact.emails);
  const phones = contact && fieldFor(contact, declaration.contact.phones);
  const notes = conversation && fieldFor(conversation, declaration.conversation.notes);

  const checkField = (
    path: string,
    field: FieldState | undefined,
    types: string[],
    unique: boolean,
    isNotes = false,
  ) => {
    const name = field?.name ?? 'The selected field';
    if (!field || !types.includes(field.type)) {
      issue(
        path,
        'field_type',
        `Choose a field of type ${types.join(' or ')} on the bound object.`,
      );
      return;
    }
    if (!writeRules(field).acceptsNull)
      issue(
        path,
        'nullable',
        `${name} is required on creation. Make it optional so ${isNotes ? 'the event can be logged before notes arrive' : 'a contact can be created with any one identifier'}.`,
      );
    if (field.isUnique !== unique)
      issue(
        path,
        'unique',
        `Make ${name} ${unique ? 'unique to claim normalized email addresses' : 'non-unique'}.`,
      );
    if (
      field.settings.isInverse ||
      field.coreRole ||
      (field.id && readOnly.has(field.id)) ||
      readOnly.has(field.universalId)
    )
      issue(
        path,
        'writable',
        `Use a writable field${isNotes ? ' separate from the event title and summary' : ''}.`,
      );
  };
  if (contact) {
    checkField('contact.label', label, ['text', 'full_name'], false);
    checkField('contact.emails', emails, ['emails'], true);
    checkField('contact.phones', phones, ['phones'], false);
  }
  if (conversation) checkField('conversation.notes', notes, ['text'], false, true);

  for (const [role, object, supplied] of [
    ['contact', contact, [label, emails, phones]],
    ['conversation', conversation, [notes]],
  ] as const) {
    for (const field of object?.fields ?? []) {
      if (
        field.status === 'active' &&
        !field.coreRole &&
        !supplied.some((selected) => selected === field) &&
        writeRules(field).required
      ) {
        issue(
          `${role}.object`,
          'creation',
          `${field.name} is required on ${object?.nameSingular}. Make it optional or choose another destination.`,
        );
      }
    }
  }
  if (issues.length) throw new SchemaValidationError(issues);
  if (!contact || !label || !emails || !phones || !conversation || !notes)
    throw new Error('Validated workspace bindings are incomplete');
  const targets: BindingTargets = {
    contact: { object: contact, label, emails, phones },
    conversation: { object: conversation, notes },
  };
  return {
    universalIds: bindingKeys(
      targets,
      (o) => o.universalId,
      (f) => f.universalId,
    ),
    names: bindingKeys(
      targets,
      (o) => o.nameSingular,
      (f) => f.name,
    ),
    existingTargets: [contact, label, emails, phones, conversation, notes].map(
      (target) => target.id ?? null,
    ),
    changed:
      [
        contact.id !== saved?.contact.object,
        emails.id !== saved?.contact.emails,
        phones.id !== saved?.contact.phones,
        conversation.id !== saved?.conversation.object,
        notes.id !== saved?.conversation.notes,
      ].some(Boolean) || !saved,
  };
}

function namedSaved(
  state: SchemaState,
  saved: WorkspaceBindingsInput | null,
): WorkspaceBindingsInput | null {
  if (!saved) return null;
  const contact = state.objects.find((o) => o.id === saved.contact.object);
  const conversation = state.objects.find((o) => o.id === saved.conversation.object);
  return {
    contact: {
      object: contact?.nameSingular ?? saved.contact.object,
      emails:
        contact?.fields.find((f) => f.id === saved.contact.emails)?.name ?? saved.contact.emails,
      phones:
        contact?.fields.find((f) => f.id === saved.contact.phones)?.name ?? saved.contact.phones,
    },
    conversation: {
      object: conversation?.nameSingular ?? saved.conversation.object,
      notes:
        conversation?.fields.find((f) => f.id === saved.conversation.notes)?.name ??
        saved.conversation.notes,
    },
  };
}

export async function planWorkspaceBindings(
  tx: Tx,
  workspaceId: string,
  desired: SchemaState,
  submitted?: WorkspaceBindingsInput,
  installationOwned: readonly string[] = [],
) {
  const { saved, legacy } = await workspaceBindingState(tx, workspaceId);
  const readOnly =
    saved || submitted ? await readOnlyFieldsFor(tx, { workspaceId }) : new Set<string>();
  for (const id of installationOwned) readOnly.add(id);
  const resolved = validateWorkspaceBindings(desired, saved, submitted, readOnly, legacy);
  return { saved, resolved, readOnly, legacy };
}

export async function reviewWorkspaceBindings(
  tx: Tx,
  workspaceId: string,
  current: SchemaState,
  desired: SchemaState,
  saved: WorkspaceBindingsInput | null,
  resolved: NonNullable<ReturnType<typeof validateWorkspaceBindings>>,
  readOnly: ReadonlySet<string>,
): Promise<WorkspaceBindingsReview> {
  const affectedCustomerAgents = !saved
    ? []
    : await tx<{ id: string; name: string }[]>`
    select a.id, v.definition->>'name' as name
    from customer_agents a join customer_agent_versions v
      on v.workspace_id = a.workspace_id and v.id = a.active_version_id
    join object_types o on o.workspace_id = a.workspace_id
      and v.definition->>'event' in (o.id::text, o.universal_id::text)
    where a.workspace_id = ${workspaceId} and o.id = ${saved.conversation.object}
      and v.definition->'voice'->>'record' is distinct from 'false'
    order by name, a.id`;
  const oldType = desired.objects.find((o) => o.id === saved?.conversation.object);
  const [settings] =
    oldType && affectedCustomerAgents.length
      ? await tx<
          { notes_fields: Record<string, string> }[]
        >`select notes_fields from recording_settings where workspace_id = ${workspaceId}`
      : [];
  const replacement = oldType?.fields.find(
    (f) => f.id && f.id === settings?.notes_fields[oldType.id ?? ''],
  );
  const losesNotes =
    oldType?.universalId !== resolved.universalIds.conversation.object &&
    !(replacement && acceptsNotes(replacement, readOnly));
  return {
    from: saved,
    existingTargets: resolved.existingTargets,
    diff: {
      from: namedSaved(current, saved),
      to: resolved.names,
      affectedCustomerAgents: losesNotes ? affectedCustomerAgents : [],
    },
  };
}
