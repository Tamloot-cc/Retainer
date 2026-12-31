import {
  type CustomerAction,
  type VoiceAgentDefinition,
  whatsappVariables,
} from '@retainer/shared';
import { z } from 'zod';
import type { Tx } from '../db/tx.js';
import { withoutPageAddresses } from '../page-address.js';
import { textOf } from '../records/derive.js';
import { memberNamesForCustomers } from '../records/members.js';
import type { CompiledObject, CompiledSchema } from '../schema/compiled.js';
import { relationTargetIds } from '../schema/types.js';
import { localTime } from '../voice-agent-runtime/times.js';
import { activeField, definitionObject } from './definition.js';

/**
 * What a capability returns and sends, worked out once for live conversations
 * and for an agent's assignments. Each caller decides which records are in
 * reach before it calls these (shared-agent-capabilities §3).
 */

type Data = Record<string, unknown>;

/** The most records one list returns. `more` says when there were others. */
export const LIST_LIMIT = 50;
const CONVERSATION_LIMIT = 20;

/** Only the fields a capability names, in the workspace's own time, with members by name. */
export async function presentFields(
  tx: Tx,
  schema: CompiledSchema,
  ids: readonly string[],
  rows: readonly Data[],
  timeZone: string,
) {
  const fields = ids.flatMap((id) => activeField(schema, id)?.field ?? []);
  const nameOf = await memberNamesForCustomers(tx, fields, rows);
  return rows.map((data) =>
    Object.fromEntries(
      fields.flatMap((field) => {
        if (field.type === 'relation' || field.type === 'files') return [];
        const value = data[field.key] ?? null;
        if (field.type === 'member') return [[field.name, nameOf(field, value)]];
        return [
          [
            field.name,
            field.type === 'date_time' && typeof value === 'string'
              ? localTime(value, timeZone)
              : value,
          ],
        ];
      }),
    ),
  );
}

export const dateRange = z
  .strictObject({ fromDate: z.iso.date().optional(), toDate: z.iso.date().optional() })
  .refine(({ fromDate, toDate }) => !fromDate || !toDate || fromDate <= toDate);

/**
 * The person's own conversations: events linked to them, their family or their
 * records. An event that another person of the same kind took part in is left
 * out, because it would tell one family about another.
 */
export async function personConversations(
  tx: Tx,
  schema: CompiledSchema,
  person: {
    /** Every record in reach. */
    records: readonly string[];
    /** The people among them, and the object types that hold people. */
    people: readonly string[];
    types: readonly string[];
    /** In a fenced assignment, the only events it may read. */
    events?: readonly string[] | undefined;
  },
  range: z.infer<typeof dateRange>,
  timeZone: string,
) {
  const rows = person.records.length
    ? await tx<{ object_type_id: string; channel: string; occurred_at: Date; data: Data }[]>`
        select r.object_type_id, e.channel, e.occurred_at, r.data
        from event_records e join records r on r.id = e.record_id
        where r.deleted_at is null and r.private_to_user is null
          and r.object_type_id = any(${schema.eventTypeIds}::uuid[])
          and (${person.events ? [...person.events] : null}::uuid[] is null
            or r.id = any(${person.events ? [...person.events] : null}::uuid[]))
          and exists (select 1 from event_links l where l.event_id = r.id
            and l.private_to_user is null and l.record_id = any(${[...person.records]}::uuid[]))
          and not exists (select 1 from event_links l join records other on other.id = l.record_id
            where l.event_id = r.id and other.deleted_at is null
              and other.object_type_id = any(${[...person.types]}::uuid[])
              and not (other.id = any(${[...person.people]}::uuid[])))
          and (${range.fromDate ?? null}::date is null
            or (e.occurred_at at time zone ${timeZone})::date >= ${range.fromDate ?? null}::date)
          and (${range.toDate ?? null}::date is null
            or (e.occurred_at at time zone ${timeZone})::date <= ${range.toDate ?? null}::date)
        order by e.occurred_at desc, e.record_id limit ${CONVERSATION_LIMIT + 1}`
    : [];
  const text = (value: unknown) =>
    typeof value === 'string' ? withoutPageAddresses(value).slice(0, 1000) : null;
  return {
    conversations: rows.slice(0, CONVERSATION_LIMIT).map((row) => {
      const core = schema.objectsById.get(row.object_type_id)?.core;
      return {
        date: localTime(row.occurred_at, timeZone),
        channel: row.channel,
        title: core?.title ? text(row.data[core.title.key]) : null,
        summary: core?.summary ? text(row.data[core.summary.key]) : null,
      };
    }),
    more: rows.length > CONVERSATION_LIMIT,
  };
}

type TemplateAction = Extract<CustomerAction, { kind: 'whatsapp_send' | 'whatsapp_template' }>;

/** Why this person may not be messaged on WhatsApp, or null. */
export function whatsappRefusal(
  schema: CompiledSchema,
  action: Pick<TemplateAction, 'consent' | 'optOut'>,
  contact: Data | undefined,
) {
  const consent = activeField(schema, action.consent);
  const optOut = action.optOut ? activeField(schema, action.optOut) : undefined;
  if (!consent || (action.optOut && !optOut)) return 'The consent fields are unavailable';
  const blocked = consent.object.fieldsByName.get('doNotContact');
  return contact?.[consent.field.key] !== true ||
    (blocked?.type === 'boolean' && contact[blocked.key] === true) ||
    (optOut && contact[optOut.field.key] === true)
    ? 'WhatsApp consent is not recorded or the contact opted out'
    : null;
}

/** The contacts a booking names, or undefined while it is not confirmed. */
export async function confirmedContacts(
  tx: Tx,
  schema: CompiledSchema,
  action: Extract<CustomerAction, { kind: 'whatsapp_template' }>,
  booking: { id: string; data: Data },
) {
  const status = activeField(schema, action.bookingStatus);
  const contact = activeField(schema, action.bookingContact);
  if (!status || !contact?.field.id || booking.data[status.field.key] !== action.confirmedValue)
    return undefined;
  const links = await tx<{ id: string }[]>`select target_record_id as id from record_links
    where source_record_id=${booking.id} and field_id=${contact.field.id}`;
  return links.map(({ id }) => id);
}

/** The template's values, or null when one is missing. `record` holds the fields they name. */
export function templateValues(
  schema: CompiledSchema,
  variables: TemplateAction['variables'],
  {
    record,
    contact,
    input,
    timeZone,
  }: {
    record: { object: string; data: Data };
    contact: { object: CompiledObject; data: Data };
    input: Data;
    timeZone: string;
  },
) {
  const values = Object.entries(variables).map(([key, binding]) => {
    if ('value' in binding) return [key, binding.value];
    if ('argument' in binding) return [key, input[binding.argument]];
    if ('contactName' in binding) {
      const name = contact.object.labelField;
      const value = name && contact.data[name.key];
      return [key, name?.type === 'full_name' ? textOf(name, value) : value];
    }
    const field = activeField(schema, binding.field);
    const value = field?.object.id === record.object ? record.data[field.field.key] : null;
    if (field?.field.type !== 'date_time' || typeof value !== 'string') return [key, value];
    return [
      key,
      binding.format
        ? new Intl.DateTimeFormat('en-GB', {
            timeZone,
            ...(binding.format === 'date' ? { dateStyle: 'short' } : { timeStyle: 'short' }),
          }).format(new Date(value))
        : localTime(value, timeZone),
    ];
  });
  const parsed = whatsappVariables.safeParse(Object.fromEntries(values));
  return parsed.success ? parsed.data : null;
}

/** The objects that hold the people an agent works with: those its phone fields are on. */
export const peopleTypes = (schema: CompiledSchema, definition: VoiceAgentDefinition) => [
  ...new Set(definition.records.match.flatMap((id) => activeField(schema, id)?.object.id ?? [])),
];

/**
 * Why an assignment cannot use a capability the agent has while it talks, or
 * null (shared-agent-capabilities §4, "Keep these two scopes for now").
 */
export function assignmentLimit(
  schema: CompiledSchema,
  action: CustomerAction,
  /** The objects whose records are family members. */
  people: readonly string[],
): 'contact_details' | 'new_person' | null {
  if (action.kind !== 'create' && action.kind !== 'update') return null;
  const object = definitionObject(schema, action.object);
  if (action.kind === 'create' && object && people.includes(object.id)) return 'new_person';
  const fields = Object.keys(action.values).flatMap((id) => activeField(schema, id)?.field ?? []);
  if (fields.some(({ type }) => type === 'emails' || type === 'phones')) return 'contact_details';
  const toPeople = fields.some(
    (field) =>
      field.type === 'relation' &&
      relationTargetIds(field.settings).some((target) =>
        people.includes(definitionObject(schema, target)?.id ?? ''),
      ),
  );
  return action.kind === 'update' && toPeople ? 'contact_details' : null;
}
