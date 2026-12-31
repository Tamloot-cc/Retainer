import {
  actionInChannel,
  type CustomerAction,
  type CustomerBinding,
  type CustomerDisclosure,
  type CustomerTool,
  customerAccountIds,
  customerChannel,
  customerHandlePattern,
  customerPhone,
  customerTimeMembers,
  GOOGLE_CALENDAR_REGISTRATION_ID,
  isMemberSet,
  isRecordId,
  isSharedAction,
  type MemberReferences,
  memberHandle,
  type ToolContract,
  UNKNOWN_MEMBER,
  type VoiceAgentDefinition,
  type VoiceDefinitionWarning,
  type VoiceDisclosureField,
} from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import { validateInput } from '../extension-runtime/queue.js';
import { calendarOwnerTool, installedTools, toolContract } from '../extensions/tools.js';
import { JOB_AGENT_TOOL_NAMES } from '../job-runtime/agent-tool-names.js';
import { validTimeZone } from '../job-runtime/cron.js';
import { toolRole } from '../job-runtime/tool-roles.js';
import { workspaceTemplates } from '../job-runtime/whatsapp.js';
import { publishedPages } from '../pages/service.js';
import { memberIdsIn, memberReferences } from '../records/members.js';
import { normalizeFieldValue } from '../records/values.js';
import { relationTargets } from '../records/write.js';
import { hasBlockingObjects } from '../schema/calendar.js';
import type { CompiledObject, CompiledSchema } from '../schema/compiled.js';
import type { FieldState } from '../schema/types.js';

export type DefinitionProblem = VoiceDefinitionWarning;
export type CustomerContracts = Record<string, ToolContract>;

export function activeField(schema: CompiledSchema, id: string) {
  const object =
    schema.fieldOwners.get(id) ??
    [...schema.objectsByName.values()].find((object) =>
      object.activeFields.some((field) => field.universalId === id),
    );
  if (!object || object.hidden || object.state.status !== 'active') return;
  const field =
    object.fieldsById.get(id) ?? object.activeFields.find((field) => field.universalId === id);
  if (field?.status === 'active') return { object, field };
}

export function definitionObject(schema: CompiledSchema, id: string) {
  return schema.objectsByUniversalId.get(id) ?? schema.objectsById.get(id);
}

function entity(schema: CompiledSchema, id: string): CompiledObject | undefined {
  const object = definitionObject(schema, id);
  if (object && schema.entityTypeIds.includes(object.id)) return object;
}

function displayable(field: FieldState) {
  return !['relation', 'files'].includes(field.type);
}

export function relationEdge(schema: CompiledSchema, id: string) {
  const info = activeField(schema, id);
  if (!info || info.field.type !== 'relation' || !entity(schema, info.object.id)) return;
  if (!relationTargets(schema, info.field).every(({ id }) => entity(schema, id))) return;
  if (!info.field.settings.isInverse && info.field.id) return { id: info.field.id, inverse: false };
  const inverse = info.field.settings.inverseFieldId;
  for (const object of schema.objectsById.values()) {
    const field = object.activeFields.find((field) => field.universalId === inverse);
    if (field?.id && field.type === 'relation') return { id: field.id, inverse: true };
  }
}

export function actionBindings(action: CustomerAction) {
  switch (action.kind) {
    case 'create':
    case 'update':
      return action.values;
    case 'tool':
    case 'page_link':
      return action.inputs;
    default:
      return {};
  }
}

/** Each member field a definition fills with someone it names, and who. */
export function memberBindings(schema: CompiledSchema, definition: VoiceAgentDefinition) {
  return definition.actions.flatMap((action) =>
    action.kind === 'create' || action.kind === 'update'
      ? Object.entries(action.values).flatMap(([fieldId, binding]) => {
          const field = activeField(schema, fieldId)?.field;
          const ids = field ? boundMembers(field, binding) : [];
          return field && ids.length ? [{ action, fieldId, label: field.label, ids }] : [];
        })
      : [],
  );
}

/** Every member a definition names, to list or to always assign. */
export const definitionMembers = (schema: CompiledSchema, definition: VoiceAgentDefinition) => [
  ...memberBindings(schema, definition).flatMap(({ ids }) => ids),
  ...definition.actions.flatMap((action) =>
    action.kind === 'find_times' ? customerTimeMembers(action).map((m) => m.member) : [],
  ),
];

/** What a version in use can no longer do because someone it names lost access. */
export function memberWarnings(
  schema: CompiledSchema,
  definition: VoiceAgentDefinition,
  members: MemberReferences,
): DefinitionProblem[] {
  return memberBindings(schema, definition).flatMap(({ action, fieldId, label, ids }) =>
    ids.flatMap((id) => {
      const member = members[id];
      return !member || member.status === 'active'
        ? []
        : [
            {
              path: `actions.${definition.actions.indexOf(action)}.${fieldId}`,
              message: `${label}: ${member.name} no longer has access, so ${action.name} cannot assign them. Choose someone else and publish a new version`,
            },
          ];
    }),
  );
}

/** What tools need to know about the members a definition names. */
export type MemberChoices = {
  names: MemberReferences;
  /** Whether the member field a binding fills holds several members. */
  several: (fieldId: string) => boolean;
};

export async function memberChoices(
  tx: Tx,
  schema: CompiledSchema,
  definition: VoiceAgentDefinition,
): Promise<MemberChoices> {
  return {
    names: await memberReferences(tx, definitionMembers(schema, definition)),
    several: (id) => {
      const field = activeField(schema, id)?.field;
      return !!field && isMemberSet(field);
    },
  };
}

/** The members one binding of a member field names; none for a record's own member. */
function boundMembers(field: FieldState, binding: CustomerBinding) {
  if (binding.source === 'member') return binding.members.map((id) => id.toLowerCase());
  return binding.source === 'fixed' && field.type === 'member'
    ? memberIdsIn(binding.value)
        .map((id) => id.toLowerCase())
        .filter(isRecordId)
    : [];
}

export function takesMessage(definition: VoiceAgentDefinition, action: CustomerAction) {
  const handOver = definition.actions.find(({ name }) => name === definition.handOver);
  return (
    action.kind === 'create' && handOver?.kind === 'create' && action.object === handOver.object
  );
}

/** The listed members the model may offer: a handle and a name each, without those who left. */
function offeredMembers(
  binding: Extract<CustomerBinding, { source: 'member' }>,
  members: MemberReferences,
) {
  return binding.members.flatMap((id, index) => {
    const member = members[id.toLowerCase()];
    return member?.status === 'active'
      ? [{ handle: memberHandle(index), name: member.name.slice(0, 100) }]
      : [];
  });
}

export function customerTool(
  action: CustomerAction,
  contracts: CustomerContracts,
  members: MemberChoices = { names: {}, several: () => false },
  /** A conversation names records by its own handles, and an assignment by their IDs. */
  recordIds = false,
): CustomerTool {
  const offered = new Set<string>();
  const properties: CustomerTool['parameters']['properties'] = Object.create(null);
  const record = recordIds
    ? { type: 'string' as const, description: 'A record ID.' }
    : { type: 'string' as const, pattern: customerHandlePattern };
  if (['read', 'update', 'remember', 'whatsapp_send'].includes(action.kind))
    properties.record = record;
  if (action.kind === 'whatsapp_template') properties.booking = record;
  if (action.kind === 'remember')
    properties.text = {
      type: 'string',
      maxLength: 1500,
      description: 'One plain-language fact, such as "Prefers calls after four".',
    };
  if (action.kind === 'whatsapp_send' || action.kind === 'whatsapp_template')
    for (const binding of Object.values(action.variables))
      if ('argument' in binding) properties[binding.argument] = { type: 'string', maxLength: 1024 };
  for (const [key, binding] of Object.entries(actionBindings(action))) {
    if (binding.source === 'member') {
      const choices = offeredMembers(binding, members.names);
      const handles = choices.length ? { enum: choices.map(({ handle }) => handle) } : {};
      const list = choices.map(({ handle, name }) => `${handle} is ${name}`).join(', ');
      for (const { name } of choices) offered.add(name);
      properties[binding.argument] = members.several(key)
        ? {
            type: 'array',
            items: { type: 'string', ...handles },
            maxItems: binding.members.length,
            description: `Handles of one or more of these people: ${list || 'nobody is available'}.`,
          }
        : {
            type: 'string',
            ...handles,
            description: `The handle of one of these people: ${list || 'nobody is available'}.`,
          };
    }
    if (binding.source === 'record') properties[binding.argument] = record;
    // An assignment's slot spells out its start, end and member.
    if (binding.source === 'slot')
      properties[binding.argument] = { type: 'string', maxLength: 128 };
    if (binding.source === 'caller') {
      properties[binding.argument] = {
        type:
          binding.type === 'integer' || binding.type === 'number' || binding.type === 'boolean'
            ? binding.type
            : 'string',
        ...(binding.type === 'string' || binding.type === 'full_name' ? { maxLength: 1500 } : {}),
        ...(binding.type === 'phone' && {
          pattern: customerPhone.source,
          description: 'International phone number with +, country code and digits only.',
        }),
        ...(binding.type === 'date' && {
          pattern: '^\\d{4}-\\d{2}-\\d{2}$',
          description: 'Date as YYYY-MM-DD, such as 2026-12-13.',
        }),
        ...(binding.type === 'datetime' && {
          description:
            'ISO 8601 date and time with Z or a UTC offset, such as 2026-12-13T09:30:00+02:00.',
        }),
      };
    }
  }
  if (action.kind === 'find_times') {
    if (action.members) {
      const choices = action.members.map(({ member }, index) => ({
        handle: memberHandle(index),
        name: members.names[member]?.name ?? UNKNOWN_MEMBER,
      }));
      properties.member = {
        type: 'string',
        enum: choices.map((c) => c.handle),
        description:
          'Optional member: ' +
          choices.map((c) => c.handle + ' is ' + c.name).join(', ') +
          '. Omit to search anyone.',
      };
    }
    properties.fromDate = {
      type: 'string',
      description: 'Optional first date (inclusive), YYYY-MM-DD in the workspace time zone.',
    };
    properties.toDate = {
      type: 'string',
      description: 'Optional last date (inclusive), YYYY-MM-DD in the workspace time zone.',
    };
    properties.timeOfDay = {
      type: 'string',
      description:
        'Optional: morning (before noon), afternoon (noon to 5 PM), or evening (5 PM onward).',
    };
  }
  if (action.kind === 'conversations') {
    properties.fromDate = {
      type: 'string',
      description: 'Optional first date (inclusive), YYYY-MM-DD in the workspace time zone.',
    };
    properties.toDate = {
      type: 'string',
      description: 'Optional last date (inclusive), YYYY-MM-DD in the workspace time zone.',
    };
  }
  // The model that speaks sees only descriptions, so it learns here whom it can offer.
  const people = offered.size ? ` People to choose from: ${[...offered].join(', ')}.` : '';
  const effect =
    action.kind === 'whatsapp_template' || action.kind === 'whatsapp_send'
      ? 'send'
      : action.kind === 'tool'
        ? (contracts[action.name]?.effect ?? 'write')
        : ['read', 'list', 'conversations', 'find_times', 'web_search'].includes(action.kind)
          ? 'read'
          : action.kind === 'end'
            ? 'none'
            : 'write';
  return {
    name: action.name,
    description:
      action.kind === 'find_times'
        ? `${action.description} Search with a date range and time of day when requested. No matching times means other times are free; no available times means the configured booking window is full.`
        : `${action.description}${people}`,
    parameters: {
      type: 'object',
      properties,
      required:
        action.kind === 'find_times' || action.kind === 'conversations'
          ? []
          : Object.keys(properties),
      additionalProperties: false,
    },
    effect,
    ...(action.kind === 'end' && { end: true }),
    ...(action.kind === 'web_search' && { webSearch: true }),
  };
}

function bindingKind(binding: CustomerBinding, schema: CompiledSchema) {
  if (binding.source === 'record')
    return binding.field ? activeField(schema, binding.field)?.field.type : 'relation';
  if (binding.source === 'member') return 'member';
  if (binding.source === 'slot') return binding.part === 'member' ? 'member' : 'datetime';
  if (binding.source === 'caller') return binding.type;
}

function checkValues(
  schema: CompiledSchema,
  object: CompiledObject,
  action: Extract<CustomerAction, { kind: 'create' | 'update' }>,
  problem: (path: string, message: string) => void,
) {
  for (const [id, binding] of Object.entries(action.values)) {
    const field = activeField(schema, id)?.field;
    if (
      !field ||
      !object.fieldsById.has(field.id ?? '') ||
      field.settings.isInverse ||
      field.isProtected ||
      field.type === 'files'
    ) {
      problem(id, 'Choose an active writable field on this object');
      continue;
    }
    if (field.type === 'relation') {
      if (binding.source !== 'record' || binding.field)
        problem(id, 'A relation must be bound to a record handle');
      continue;
    }
    if (field.type === 'member') {
      checkMemberBinding(schema, field, binding, (message) => problem(id, message));
      continue;
    }
    if (binding.source === 'fixed') {
      try {
        normalizeFieldValue(field, binding.value);
      } catch {
        problem(id, 'The fixed value does not match this field');
      }
      continue;
    }
    const kind = bindingKind(binding, schema);
    if (kind === field.type || (field.type === 'number' && kind === 'integer')) continue;
    if (kind === 'string' && ['text', 'select'].includes(field.type)) continue;
    if (kind === 'phone' && field.type === 'phones') continue;
    if (kind === 'datetime' && field.type === 'date_time') continue;
    problem(id, 'The binding type does not match this field');
  }
  if (!Object.keys(action.values).length) problem('values', 'Bind at least one field');
  if (action.kind === 'create')
    for (const field of object.activeFields)
      if (
        !field.isNullable &&
        !field.settings.isInverse &&
        field.id &&
        !Object.hasOwn(action.values, field.id) &&
        !Object.hasOwn(action.values, field.universalId)
      )
        problem(field.id, 'Bind this required field');
}

/** Whether a template's values come from fixed text, the agent or readable fields of one object. */
function checkVariables(
  schema: CompiledSchema,
  object: CompiledObject | undefined,
  variables: Extract<CustomerAction, { kind: 'whatsapp_send' }>['variables'],
  problem: (path: string, message: string) => void,
) {
  for (const binding of Object.values(variables)) {
    if (!('field' in binding)) continue;
    const info = activeField(schema, binding.field);
    if (
      !info ||
      info.object.id !== object?.id ||
      !['text', 'date', 'date_time', 'select'].includes(info.field.type) ||
      (binding.format && info.field.type !== 'date_time')
    )
      problem('variables', 'Use fixed text or a text, date, or select field on the same record');
  }
}

/** Whether the binding fits a member field. Who the members are is checked for the whole draft. */
function checkMemberBinding(
  schema: CompiledSchema,
  field: FieldState,
  binding: CustomerBinding,
  problem: (message: string) => void,
) {
  if (binding.source === 'member' || (binding.source === 'slot' && binding.part === 'member'))
    return;
  if (binding.source === 'fixed') {
    try {
      if (memberIdsIn(normalizeFieldValue(field, binding.value)).every(isRecordId)) return;
    } catch {
      // The value has the wrong shape, which the same message explains.
    }
    return problem(
      isMemberSet(field)
        ? 'Give an array of member IDs from list_members. "me" is nobody here'
        : 'Give one member ID from list_members. "me" is nobody here',
    );
  }
  const source =
    binding.source === 'record' && binding.field
      ? activeField(schema, binding.field)?.field
      : undefined;
  if (source?.type !== 'member')
    return problem(
      'Bind a member field to a fixed member, a list of members (source "member"), a record member field or a slot with part member',
    );
  if (isMemberSet(source) && !isMemberSet(field))
    problem('This field holds one member, and the record’s field holds several');
}

export async function checkDefinition(
  tx: Tx,
  workspace: string,
  schema: CompiledSchema,
  definition: VoiceAgentDefinition,
  catalog: RuntimeCatalog,
  /** False for a version already in use: what changed around it warns and does not stop it. */
  draft = true,
) {
  const problems: DefinitionProblem[] = [];
  const warnings: VoiceDefinitionWarning[] = [];
  const problem = (path: string, message: string) => problems.push({ path, message });
  const contracts: CustomerContracts = Object.create(null);
  const templateNames = new Map<string, string>();
  const pageNames = new Map<string, string>();
  if (JSON.stringify(definition).length > 64_000)
    problem('definition', 'Use at most 64,000 characters');
  if (!schema.eventTypeIds.includes(definitionObject(schema, definition.event)?.id ?? ''))
    problem('event', 'Choose an active event type');
  for (const id of definition.records.match) {
    const info = activeField(schema, id);
    if (!info || info.field.type !== 'phones' || !entity(schema, info.object.id))
      problem('records.match', 'Choose active phone fields on entity objects');
  }
  for (const id of definition.records.links)
    if (!relationEdge(schema, id)) problem('records.links', 'Choose active entity relations');
  for (const id of definition.records.brief) {
    const info = activeField(schema, id);
    if (!info || !entity(schema, info.object.id) || !displayable(info.field))
      problem('records.brief', 'Choose active entity fields that contain values');
  }
  const bound = memberBindings(schema, definition);
  const members = await memberReferences(tx, definitionMembers(schema, definition));
  const timeMemberIds = definition.actions.flatMap((action) =>
    action.kind === 'find_times' ? (action.members?.map((m) => m.member) ?? []) : [],
  );
  const connectedMembers = new Set(
    timeMemberIds.length
      ? (
          await tx<{ owner_id: string }[]>`
    select distinct conn.owner_id from extension_connections conn
    join extension_installations i on i.id=conn.installation_id
    where conn.owner_id=any(${timeMemberIds}::text[]) and conn.state='active' and i.state='active'
      and i.registration_id=${GOOGLE_CALENDAR_REGISTRATION_ID}`
        ).map((row) => row.owner_id)
      : [],
  );
  const toolActions = definition.actions.some((action) => action.kind === 'tool');
  const shared = draft && definition.actions.some(isSharedAction);
  const tools = toolActions || shared ? await installedTools(tx, catalog) : [];
  const names = new Set<string>();
  const slotChannels = new Set(
    customerChannel.options.filter((channel) =>
      definition.actions.some(
        (action) => action.kind === 'find_times' && actionInChannel(action, channel),
      ),
    ),
  );
  for (const [index, action] of definition.actions.entries()) {
    const path = `actions.${index}`;
    const assigned = bound.filter((entry) => entry.action === action);
    const at = (field: string, message: string) => problem(`${path}.${field}`, message);
    if (names.has(action.name)) at('name', 'Action names must be unique');
    names.add(action.name);
    if (action.name === 'voicemail') at('name', 'voicemail is reserved for calls the agent places');
    if (action.name === 'no_answer')
      at('name', 'no_answer is reserved for WhatsApp messages the agent leaves unanswered');
    if (
      draft &&
      isSharedAction(action) &&
      (JOB_AGENT_TOOL_NAMES.includes(action.name) || tools.some(({ name }) => name === action.name))
    )
      at(
        'name',
        `${action.name} is already the name of a tool in assignments. Choose another name`,
      );
    if (action.channels && new Set(action.channels).size !== action.channels.length)
      at('channels', 'List each channel once');
    const argumentsUsed = new Map<string, string>();
    if (['update', 'remember', 'whatsapp_send'].includes(action.kind))
      argumentsUsed.set('record', 'record');
    if (action.kind === 'whatsapp_template') argumentsUsed.set('booking', 'record');
    if (action.kind === 'whatsapp_send' || action.kind === 'whatsapp_template')
      for (const binding of Object.values(action.variables)) {
        if (!('argument' in binding)) continue;
        if ((argumentsUsed.get(binding.argument) ?? 'string') !== 'string')
          at('variables', 'An argument must have one type');
        argumentsUsed.set(binding.argument, 'string');
      }
    for (const [key, binding] of Object.entries(actionBindings(action))) {
      if (binding.source === 'fixed') continue;
      const target = activeField(schema, key)?.field;
      const use =
        binding.source === 'caller'
          ? binding.type
          : // One argument offers one list, and takes one handle or several.
            binding.source === 'member'
            ? JSON.stringify([binding.members, !!target && isMemberSet(target)])
            : binding.source;
      const prior = argumentsUsed.get(binding.argument);
      if (prior && prior !== use) at(key, 'An argument must have one type');
      argumentsUsed.set(binding.argument, use);
      if (binding.source === 'record' && binding.field) {
        const info = activeField(schema, binding.field);
        if (!info || !entity(schema, info.object.id) || !displayable(info.field))
          at(key, 'Bind an active entity field that contains a value');
      }
      if (
        binding.source === 'slot' &&
        customerChannel.options.some(
          (channel) => actionInChannel(action, channel) && !slotChannels.has(channel),
        )
      )
        at(key, 'Add find_times on every channel that uses a slot');
    }
    if ('object' in action) {
      const object = entity(schema, action.object);
      if (!object) at('object', 'Choose an active entity object');
      else if (action.kind === 'remember') {
        // Any entity record can hold a fact.
      } else if (action.kind === 'whatsapp_send') {
        const phones = definition.records.match.some(
          (id) => activeField(schema, id)?.object.id === object.id,
        );
        if (!phones) at('object', 'Choose an object whose phone field is in records.match');
        for (const [key, id] of [
          ['consent', action.consent],
          ['optOut', action.optOut],
        ] as const) {
          const info = id && activeField(schema, id);
          if (id && (!info || info.field.type !== 'boolean' || info.object.id !== object.id))
            at(key, `Choose a yes/no field on ${object.name}`);
        }
        checkVariables(schema, object, action.variables, at);
      } else if (action.kind === 'read' || action.kind === 'list') {
        for (const id of action.fields) {
          const info = activeField(schema, id);
          if (!info || info.object.id !== object.id || !displayable(info.field))
            at('fields', 'Choose active value fields of this object');
        }
      } else {
        checkValues(schema, object, action, at);
        // A version in use only warns about them (memberWarnings).
        for (const { fieldId, label, ids } of draft ? assigned : [])
          for (const memberId of ids) {
            const member = members[memberId];
            if (member && member.status !== 'active')
              at(
                fieldId,
                `${label}: ${member.name} (${memberId}) is not a current member of this workspace. Choose someone from list_members`,
              );
          }
      }
      // An assignment applies at once, whoever made the last one (member-field spec §5.3).
      if (
        action.kind === 'update' &&
        Object.keys(action.values).some((id) => activeField(schema, id)?.field.type !== 'member')
      )
        warnings.push({ path, message: 'Values set by people or integrations require review.' });
    }
    if (action.kind === 'find_times') {
      if (!validTimeZone(action.timeZone)) at('timeZone', 'Choose an IANA time zone');
      for (const member of action.members ?? []) {
        const ref = members[member.member];
        if (ref?.status !== 'active') {
          (draft ? problems : warnings).push({
            path,
            message: `${ref?.name ?? member.member}: no longer has access`,
            calendar: { member: member.member, reason: 'left' },
          });
        }
        const connected = connectedMembers.has(member.member);
        if (member.calendar && !connected)
          warnings.push({
            path,
            message: `${ref?.name ?? member.member}: the calendar connection is unavailable.`,
            calendar: { member: member.member, reason: 'unavailable' },
          });
        if (!member.calendar) {
          if (!hasBlockingObjects(schema))
            (draft ? problems : warnings).push({
              path,
              message: 'Configure an object that blocks time before using Retainer records only.',
            });
          if (connected)
            warnings.push({
              path,
              message: `${ref?.name ?? member.member}: the connected calendar is not being read.`,
              calendar: { member: member.member, reason: 'ignored' },
            });
        }
      }
    }
    if (action.kind === 'create' || action.kind === 'update') {
      const usesSlot = Object.values(action.values).some((b) => b.source === 'slot');
      const object = entity(schema, action.object);
      if (usesSlot && action.kind === 'create' && !object?.state.calendar?.blocks)
        warnings.push({
          path,
          message: 'This booking does not block time. Configure calendar.blocks.',
        });
      if (usesSlot && definition.actions.some((a) => a.kind === 'find_times' && a.members)) {
        const blocks = object?.state.calendar?.blocks;
        if (
          blocks &&
          'field' in blocks &&
          !Object.keys(action.values).some(
            (id) => activeField(schema, id)?.field.universalId === blocks.field,
          )
        )
          warnings.push({
            path,
            message: 'This booking must assign the blocking member field from slot part member.',
          });
        for (const [key, binding] of Object.entries(action.values)) {
          if (
            activeField(schema, key)?.field.type === 'member' &&
            !(binding.source === 'slot' && binding.part === 'member')
          )
            warnings.push({
              path,
              message:
                'Bind the booking member with slot part member to use the member whose time was offered.',
            });
        }
      }
    }
    if (action.kind === 'whatsapp_template') {
      const contact = activeField(schema, action.bookingContact);
      const status = activeField(schema, action.bookingStatus);
      const consent = activeField(schema, action.consent);
      const optOut = action.optOut && activeField(schema, action.optOut);
      if (
        !contact ||
        !relationEdge(schema, action.bookingContact) ||
        contact.field.settings.isInverse ||
        contact.field.settings.relationCardinality === 'many_to_many' ||
        contact.object.id !== status?.object.id
      )
        at('bookingContact', 'Choose a single contact relation on the booking');
      if (
        status?.field.type !== 'select' ||
        !status.field.settings.options?.some(({ value }) => value === action.confirmedValue)
      )
        at('bookingStatus', 'Choose a booking status and its confirmed value');
      if (
        consent?.field.type !== 'boolean' ||
        !contact ||
        !relationTargets(schema, contact.field).some(({ id }) => id === consent.object.id)
      )
        at('consent', 'Choose a WhatsApp consent field on the booking contact');
      if (
        action.optOut &&
        (!optOut || optOut.field.type !== 'boolean' || optOut.object.id !== consent?.object.id)
      )
        at('optOut', 'Choose an opt-out field on the booking contact');
      checkVariables(schema, status?.object, action.variables, at);
    }
    if (action.kind === 'whatsapp_template' || action.kind === 'whatsapp_send') {
      if (draft) {
        const [template] = await workspaceTemplates(tx, workspace, [action.template]);
        if (template) templateNames.set(action.template, template.content.name);
        if (
          !template ||
          template.content.variables.length !== Object.keys(action.variables).length ||
          template.content.variables.some((key) => !Object.hasOwn(action.variables, key))
        )
          at('template', 'Choose a registered WhatsApp template and bind every placeholder');
      }
    }
    if (action.kind === 'page_link') {
      for (const [key, binding] of Object.entries(action.inputs))
        if (
          !(
            binding.source === 'fixed' ||
            binding.source === 'caller' ||
            (binding.source === 'record' && !binding.field)
          )
        )
          at(`inputs.${key}`, 'Bind a page input to a fixed value, a record or the caller');
      if (draft) {
        const [page] = await publishedPages(tx, schema, [action.page]);
        if (!page) at('page', 'Choose a published page from get_automation_capabilities');
        else {
          pageNames.set(action.page, page.title);
          if (page.object && !Object.hasOwn(action.inputs, 'record'))
            at('inputs.record', `Bind record to the ${page.object} this page shows`);
          for (const key of Object.keys(action.inputs))
            if (key !== 'record' || !page.object)
              at(
                `inputs.${key}`,
                page.object
                  ? 'A page link takes only record. The page reads its fields from that record'
                  : 'This page is the same for everyone; leave inputs empty',
              );
        }
      }
    }
    if (action.kind !== 'tool') continue;
    const tool = tools.find(({ name }) => name === action.tool);
    if (!tool || (tool.status !== 'ready' && !calendarOwnerTool(tool))) {
      at('tool', 'Choose an installed and available extension tool');
      continue;
    }
    if ((tool.connection === 'member') !== !!action.accountOwner)
      at(
        'accountOwner',
        'Member tools require an account owner. Workspace tools use their workspace connection.',
      );
    contracts[action.name] = toolContract(tool);
    const inputFields = tool.inputSchema.properties ?? {};
    for (const key of tool.inputSchema.required ?? [])
      if (!Object.hasOwn(action.inputs, key)) at(key, 'Bind this required tool input');
    for (const [key, binding] of Object.entries(action.inputs)) {
      const expected = Object.hasOwn(inputFields, key) ? inputFields[key] : undefined;
      if (!expected) {
        at(key, 'Bind an input declared by the tool');
        continue;
      }
      if (binding.source === 'member' || bindingKind(binding, schema) === 'member')
        at(key, 'Members can be bound only in create and update actions');
      if (binding.source === 'fixed') {
        try {
          validateInput(expected, binding.value);
        } catch {
          at(key, 'The fixed value does not match this input');
        }
      }
      // The tool gets the record's primary address or number, as text.
      if (
        binding.source === 'record' &&
        ['emails', 'phones'].includes(bindingKind(binding, schema) ?? '') &&
        expected.type !== 'string'
      )
        at(key, 'Bind an email or phone field to a text input');
      if (binding.source === 'caller' && binding.type === 'full_name')
        at(key, 'Use full_name to write a full_name record field');
    }
    const outputFields = tool.outputSchema.properties ?? {};
    for (const key of action.outputs)
      if (!Object.hasOwn(outputFields, key)) at('outputs', 'Choose outputs declared by the tool');
    try {
      validateInput(tool.outputSchema, action.example);
    } catch {
      at('example', 'The example must satisfy the tool output schema');
    }
  }
  if (!definition.handOver)
    warnings.push({ path: 'handOver', message: 'Add a create action to take a message.' });
  else if (
    !definition.actions.some(
      (action) => action.kind === 'create' && action.name === definition.handOver,
    )
  )
    problem('handOver', 'Choose a create action');
  return {
    problems,
    warnings,
    contracts,
    disclosure: disclosure(schema, definition, templateNames, pageNames, contracts, members),
  };
}

function disclosure(
  schema: CompiledSchema,
  definition: VoiceAgentDefinition,
  templateNames: ReadonlyMap<string, string>,
  pageNames: ReadonlyMap<string, string>,
  contracts: CustomerContracts,
  members: MemberReferences,
): CustomerDisclosure {
  const bound = memberBindings(schema, definition);
  const field = (id: string): VoiceDisclosureField => {
    const info = activeField(schema, id);
    const object = info?.object.state.labelSingular ?? '';
    const label = info?.field.label ?? id;
    return {
      objectTypeId: info?.object.id ?? '',
      fieldId: info?.field.id ?? id,
      object,
      label,
      text: object ? `${object} · ${label}` : label,
    };
  };
  const matched = definition.records.match.flatMap((id) => activeField(schema, id)?.object ?? []);
  // Links between records of a matched type, such as a parent's children, are followed once more.
  const family = definition.records.links.some((id) => {
    const info = activeField(schema, id);
    return (
      info &&
      matched.includes(info.object) &&
      relationTargets(schema, info.field).some((target) => matched.includes(target))
    );
  });
  const history: CustomerDisclosure['hear'] = [
    ...(matched.length
      ? [
          {
            kind: 'record_history' as const,
            linked: !!definition.records.links.length,
            text: `Dates and summaries of recent events on matching${definition.records.links.length ? ' and linked' : ''} records`,
          },
        ]
      : []),
    ...(family
      ? [
          {
            kind: 'family_history' as const,
            text: 'The same for people linked to a matching record, such as their children, and the records linked to them',
          },
        ]
      : []),
    {
      kind: 'conversation_history',
      text: 'Dates and summaries of recent conversations with this agent from the same number',
    },
    {
      kind: 'text_history',
      text: 'Up to 12 turns of a previous text conversation from the same number within 48 hours',
    },
  ];
  const hear: CustomerDisclosure['hear'] = [
    ...definition.records.brief.map((id) => ({ kind: 'field' as const, ...field(id) })),
    ...history,
    ...definition.actions.flatMap((action): CustomerDisclosure['hear'] => {
      if (action.kind === 'conversations')
        return [
          {
            kind: 'conversations',
            text: 'Dates, titles and summaries of the person’s own conversations',
          },
        ];
      if (action.kind === 'read' || action.kind === 'list')
        return action.fields.map((id) => ({ kind: 'field', ...field(id) }));
      if (action.kind === 'tool')
        return action.outputs.map((output) => ({
          kind: 'tool_output',
          registrationId: contracts[action.name]?.registrationId ?? null,
          operation: action.tool,
          output,
          text: `${action.tool} · ${output}`,
        }));
      if (action.kind === 'find_times')
        return action.members
          ? action.members.map((m) => ({
              kind: 'calendar_times' as const,
              memberName: members[m.member]?.name ?? m.member,
              calendar: m.calendar,
              text: `${members[m.member]?.name ?? m.member}: ${m.calendar ? 'Calendar and Retainer records' : 'Retainer records only'}`,
            }))
          : [{ kind: 'calendar_times', text: 'Available calendar times' }];
      return [];
    }),
  ];
  return {
    match: definition.records.match.map(field),
    calls: !!definition.voice.outboundGreeting,
    hear: [...new Map(hear.map((item) => [JSON.stringify(item), item])).values()],
    change: definition.actions.flatMap((action): CustomerDisclosure['change'] => {
      if (action.kind === 'create' || action.kind === 'update') {
        const object = definitionObject(schema, action.object);
        const fields = Object.keys(action.values).map(field);
        const assigns = bound
          .filter((entry) => entry.action === action)
          .map(({ fieldId, label, ids }) => ({
            fieldId: field(fieldId).fieldId,
            label,
            members: ids.flatMap((id) => members[id]?.name ?? []),
          }));
        return [
          {
            kind: action.kind,
            objectTypeId: object?.id ?? action.object,
            object: object?.state.labelSingular ?? action.object,
            fields: fields.map(({ fieldId, label }) => ({ id: fieldId, label })),
            ...(assigns.length && { assigns }),
            text: `${action.kind}: ${fields
              .map(({ fieldId, text }) => {
                const assigned = assigns.find((entry) => entry.fieldId === fieldId);
                return assigned ? `${text} (${assigned.members.join(', ')})` : text;
              })
              .join(', ')}`,
          },
        ];
      }
      if (action.kind === 'tool') {
        const registrationId = contracts[action.name]?.registrationId ?? null;
        return [
          {
            kind: 'tool',
            registrationId,
            operation: action.tool,
            label: action.tool,
            role: registrationId ? toolRole(registrationId, action.tool) : null,
            text: action.tool,
          },
        ];
      }
      if (action.kind === 'remember') {
        const object = definitionObject(schema, action.object);
        const label = object?.state.labelSingular ?? action.object;
        return [
          {
            kind: 'remember',
            objectTypeId: object?.id ?? action.object,
            object: label,
            text: `Save facts · ${label}`,
          },
        ];
      }
      if (action.kind === 'web_search') return [{ kind: 'web_search', text: 'Search the web' }];
      if (action.kind === 'page_link') {
        const name = pageNames.get(action.page) ?? action.page;
        return [
          { kind: 'page_link', pageId: action.page, name, text: `Make personal links · ${name}` },
        ];
      }
      if (action.kind === 'whatsapp_send') {
        const name = templateNames.get(action.template) ?? action.template;
        return [
          {
            kind: 'whatsapp_send',
            templateId: action.template,
            name,
            text: `Send WhatsApp template · ${name}`,
          },
        ];
      }
      if (action.kind === 'whatsapp_template') {
        const name = templateNames.get(action.template) ?? action.template;
        return [
          {
            kind: 'whatsapp_confirmation',
            templateId: action.template,
            name,
            text: `Send WhatsApp booking confirmation · ${name}`,
          },
        ];
      }
      return [];
    }),
    accounts: [...new Set(definition.actions.flatMap(customerAccountIds))],
  };
}

export function requireDefinition(checked: Awaited<ReturnType<typeof checkDefinition>>) {
  if (checked.problems.length)
    throw new AppError(422, 'invalid_voice_agent', 'The voice agent has blocking problems', {
      problems: checked.problems,
    });
  return checked;
}
