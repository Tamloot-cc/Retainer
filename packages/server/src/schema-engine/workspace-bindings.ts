import {
  WORKSPACE_BINDING_REQUIREMENTS,
  type WorkspaceBindingsInput,
  writeRules,
} from '@retainer/shared';
import type { WorkspaceBindingsReview } from '../db/schema.js';
import type { Tx } from '../db/tx.js';
import { readOnlyFieldsFor } from '../extension-runtime/owned-fields.js';
import { sameValue } from '../records/winner.js';
import {
  type FieldState,
  type ObjectState,
  type SchemaIssue,
  type SchemaState,
  SchemaValidationError,
} from '../schema/types.js';
import {
  acceptsNotes,
  bindingFieldProblems,
  hasBusinessTypes,
  mapBindings,
  visibleActive,
} from '../schema/workspace-bindings.js';

async function workspaceBindingState(tx: Tx, workspaceId: string) {
  const [row] = await tx<
    { workspace_bindings: WorkspaceBindingsInput | null; initialized_at: Date | null }[]
  >`
    select workspace_bindings, initialized_at from workspaces where id = ${workspaceId}`;
  return {
    saved: row?.workspace_bindings ?? null,
    legacy: !!row?.initialized_at && !row.workspace_bindings,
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
    if (!legacy && hasBusinessTypes(state)) {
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
  const linkedInRef = declaration.contact.linkedin;
  const linkedin =
    contact && linkedInRef !== undefined ? fieldFor(contact, linkedInRef) : undefined;
  const notes = conversation && fieldFor(conversation, declaration.conversation.notes);

  const checkField = (
    path: string,
    field: FieldState | undefined,
    rule: { types: readonly string[]; unique: boolean },
  ) => {
    const isNotes = path === 'conversation.notes';
    const name = field?.name ?? 'The selected field';
    const messages = {
      field_type: `Choose a field of type ${rule.types.join(' or ')} on the bound object.`,
      nullable: `${name} is required on creation. Make it optional so ${isNotes ? 'the event can be logged before notes arrive' : 'a contact can be created with any one identifier'}.`,
      unique: `Make ${name} ${rule.unique ? 'unique to claim normalized email addresses' : 'non-unique'}.`,
      writable: `Use a writable field${isNotes ? ' separate from the event title and summary' : ''}.`,
    };
    const problems = field
      ? bindingFieldProblems(field, rule, readOnly)
      : (['field_type'] as const);
    for (const problem of problems) issue(path, problem, messages[problem]);
  };
  const required = WORKSPACE_BINDING_REQUIREMENTS;
  if (contact) {
    checkField('contact.label', label, required.contact.label);
    checkField('contact.emails', emails, required.contact.emails);
    checkField('contact.phones', phones, required.contact.phones);
    if (linkedInRef !== undefined)
      checkField('contact.linkedin', linkedin, required.contact.linkedin);
  }
  if (conversation) checkField('conversation.notes', notes, required.conversation.notes);

  for (const [role, object, supplied] of [
    ['contact', contact, [label, emails, phones, linkedin]],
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
  const targets = {
    contact: { object: contact, emails, phones, linkedin },
    conversation: { object: conversation, notes },
  };
  const ids = mapBindings(
    targets,
    (o) => o.id ?? '',
    (f) => f.id ?? '',
  );
  return {
    universalIds: mapBindings(
      targets,
      (o) => o.universalId,
      (f) => f.universalId,
    ),
    names: mapBindings(
      targets,
      (o) => o.nameSingular,
      (f) => f.name,
    ),
    existingTargets: [contact, label, emails, phones, conversation, notes, linkedin].map(
      (target) => target?.id ?? null,
    ),
    changed: !sameValue(saved, ids),
  };
}

function namedSaved(state: SchemaState, saved: WorkspaceBindingsInput) {
  const fields = state.objects.flatMap((o) => o.fields);
  return mapBindings(
    saved,
    (id) => state.objects.find((o) => o.id === id)?.nameSingular ?? id,
    (id) => fields.find((f) => f.id === id)?.name ?? id,
  );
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

/** Published agents still logging to the old conversation type, once it has no notes field. */
async function agentsLosingNotes(
  tx: Tx,
  workspaceId: string,
  desired: SchemaState,
  saved: WorkspaceBindingsInput,
  conversation: string,
  readOnly: ReadonlySet<string>,
) {
  const oldId = saved.conversation.object;
  const oldType = desired.objects.find((o) => o.id === oldId);
  if (oldType?.universalId === conversation) return [];
  const agents = await tx<{ id: string; name: string }[]>`
    select a.id, v.definition->>'name' as name
    from customer_agents a join customer_agent_versions v
      on v.workspace_id = a.workspace_id and v.id = a.active_version_id
    join object_types o on o.workspace_id = a.workspace_id
      and v.definition->>'event' in (o.id::text, o.universal_id::text)
    where a.workspace_id = ${workspaceId} and o.id = ${oldId}
      and v.definition->'voice'->>'record' is distinct from 'false'
    order by name, a.id`;
  if (!oldType || !agents.length) return agents;
  const [settings] = await tx<{ notes_fields: Record<string, string> }[]>`
    select notes_fields from recording_settings where workspace_id = ${workspaceId}`;
  const override = settings?.notes_fields[oldId];
  const keepsNotes = oldType.fields.some(
    (f) => f.id && f.id === override && acceptsNotes(f, readOnly),
  );
  return keepsNotes ? [] : agents;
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
  const conversation = resolved.universalIds.conversation.object;
  return {
    from: saved,
    existingTargets: resolved.existingTargets,
    diff: {
      from: saved && namedSaved(current, saved),
      to: resolved.names,
      affectedCustomerAgents: saved
        ? await agentsLosingNotes(tx, workspaceId, desired, saved, conversation, readOnly)
        : [],
    },
  };
}
