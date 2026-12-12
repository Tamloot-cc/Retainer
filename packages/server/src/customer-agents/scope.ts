import {
  type CustomerAgentDefinition,
  type CustomerTranscript,
  customerPhone,
} from '@retainer/shared';
import type { Fragment } from 'postgres';
import type { Tx } from '../db/tx.js';
import { normalizePhone } from '../records/derive.js';
import type { CompiledSchema } from '../schema/compiled.js';
import { activeField, relationEdge } from './definition.js';
import { localTime } from './times.js';

export type ScopedRecord = {
  handle: string;
  id: string;
  object: string;
  matched: boolean;
  created?: true;
  createdContact?: true;
  example?: Record<string, unknown>;
};
export type CustomerScope = ScopedRecord[];
export const scopeLimit = 50;
export const briefLimit = 3000;

export function customerNumber(raw: string | undefined | null) {
  const number = normalizePhone(raw ?? '');
  return customerPhone.test(number) ? number : null;
}

export async function resolveScope(
  tx: Tx,
  workspace: string,
  schema: CompiledSchema,
  definition: CustomerAgentDefinition,
  number: string | null,
): Promise<CustomerScope> {
  if (!number || definition.records.match.length === 0) return [];
  const phoneFields = definition.records.match.flatMap(
    (id) => activeField(schema, id)?.field.id ?? [],
  );
  return linkedScope(
    tx,
    workspace,
    schema,
    definition,
    tx`select distinct i.record_id as id, true as matched from record_identifiers i
      join records r on r.workspace_id = i.workspace_id and r.id = i.record_id
      where i.workspace_id = ${workspace} and i.kind = 'phone' and i.value = ${number}
        and i.field_id = any(${phoneFields}::uuid[]) and r.deleted_at is null`,
  );
}

/** Root records and the records they link to through the version's declared links. */
async function linkedScope(
  tx: Tx,
  workspace: string,
  schema: CompiledSchema,
  definition: CustomerAgentDefinition,
  roots: ReturnType<Tx>,
): Promise<CustomerScope> {
  const edges = definition.records.links.flatMap((id) => relationEdge(schema, id) ?? []);
  const forward = edges.filter((edge) => !edge.inverse).map((edge) => edge.id);
  const inverse = edges.filter((edge) => edge.inverse).map((edge) => edge.id);
  const rows = await tx<{ id: string; object_type_id: string; matched: boolean }[]>`
    with matched as materialized (${roots}), scoped as (
      select id from matched
      union
      select l.target_record_id from record_links l join matched m on m.id = l.source_record_id
        where l.workspace_id = ${workspace} and l.field_id = any(${forward}::uuid[])
      union
      select l.source_record_id from record_links l join matched m on m.id = l.target_record_id
        where l.workspace_id = ${workspace} and l.field_id = any(${inverse}::uuid[])
    )
    select r.id, r.object_type_id, coalesce(m.matched, false) as matched
    from scoped s join records r on r.id = s.id left join matched m on m.id = s.id
    where r.workspace_id = ${workspace} and r.deleted_at is null
      and r.object_type_id = any(${schema.entityTypeIds}::uuid[])
    order by r.updated_at desc, r.id limit ${scopeLimit}`;
  return rows.map((row, index) => ({
    handle: `r${index + 1}`,
    id: row.id,
    object: row.object_type_id,
    matched: row.matched,
  }));
}

/** The numbers of one record in the phone fields a version matches. */
export async function callableNumbers(
  tx: Tx,
  workspace: string,
  schema: CompiledSchema,
  definition: CustomerAgentDefinition,
  record: string,
) {
  const fields = definition.records.match.flatMap((id) => activeField(schema, id)?.field.id ?? []);
  const rows = await tx<{ value: string }[]>`select distinct value from record_identifiers
    where workspace_id=${workspace} and record_id=${record} and kind='phone'
      and field_id=any(${fields}::uuid[]) order by value`;
  return rows.flatMap(({ value }) => customerNumber(value) ?? []);
}

/**
 * The scope of a call an agent places (outbound spec §7): the record called,
 * the job's focus record, and what either links to, one step. Another record
 * that shares the number is left out.
 */
export async function scopeOfCall(
  tx: Tx,
  workspace: string,
  schema: CompiledSchema,
  definition: CustomerAgentDefinition,
  called: string,
  focus: string | null,
): Promise<CustomerScope> {
  return linkedScope(
    tx,
    workspace,
    schema,
    definition,
    tx`select id, id = ${called} as matched from records
      where workspace_id = ${workspace} and id = any(${focus ? [called, focus] : [called]}::uuid[])
        and deleted_at is null and private_to_user is null`,
  );
}

export function boundedBrief(entries: unknown[]) {
  const result: string[] = [];
  let size = 2;
  for (const entry of entries) {
    const json = JSON.stringify(entry);
    const extra = json.length + Number(result.length > 0);
    if (size + extra > briefLimit) continue;
    result.push(json);
    size += extra;
  }
  return `[${result.join(',')}]`;
}

const boundedValue = (value: unknown) =>
  typeof value === 'string'
    ? value.slice(0, 300)
    : JSON.stringify(value ?? null).length <= 500
      ? value
      : undefined;

export async function prepareBrief(
  tx: Tx,
  schema: CompiledSchema,
  definition: CustomerAgentDefinition,
  scope: CustomerScope,
  number: string | null,
  agent: string | null,
  timeZone: string,
) {
  const recordIds = scope.filter(({ example }) => !example).map(({ id }) => id);
  const createdIds = scope.filter(({ created }) => created).map(({ id }) => id);
  // Check the merge in the same snapshot as each read.
  const notMergedInto = (id: Fragment) => tx`not exists (select 1 from records m
    where m.merged_into_id = ${id} and m.merged_into_id = any(${createdIds}::uuid[]))`;
  const [records, events] = await Promise.all([
    recordIds.length
      ? tx<{ id: string; data: Record<string, unknown> }[]>`
          select id, data from records r where id = any(${recordIds}::uuid[]) and deleted_at is null
          and ${notMergedInto(tx`r.id`)}`
      : [],
    recordIds.length || (number && agent)
      ? tx<{ object_type_id: string; occurred_at: Date; data: Record<string, unknown> }[]>`
          select r.object_type_id, e.occurred_at, r.data
          from event_records e join records r on r.id = e.record_id and r.deleted_at is null
          where r.object_type_id = any(${schema.eventTypeIds}::uuid[]) and (
            exists (select 1 from event_links l where l.event_id = e.record_id
              and l.record_id = any(${recordIds}::uuid[])
              and ${notMergedInto(tx`l.record_id`)})
            or (${agent}::uuid is not null and ${number}::text is not null and e.channel = 'customer_agent'
              and exists (select 1 from customer_conversations c where c.event_id = e.record_id
                and c.agent_id = ${agent} and c.caller_number = ${number})))
          order by e.occurred_at desc, e.record_id limit 8`
      : [],
  ]);
  const data = new Map(records.map((row) => [row.id, row.data]));
  const entries = scope.flatMap(({ id, handle, object, created, example }) => {
    const values = example ?? data.get(id);
    if (!values) return [];
    return [
      {
        record: handle,
        type: schema.objectsById.get(object)?.name,
        created,
        ...(example && { example: true }),
        fields: Object.fromEntries(
          definition.records.brief.flatMap((id) => {
            const info = activeField(schema, id);
            if (!info || info.object.id !== object || !Object.hasOwn(values, info.field.key))
              return [];
            const value = values[info.field.key];
            return [
              [
                info.field.name,
                info.field.type === 'date_time' && typeof value === 'string'
                  ? localTime(value, timeZone)
                  : boundedValue(value),
              ],
            ];
          }),
        ),
      },
    ];
  });
  const history = events.flatMap((row) => {
    const summary = schema.objectsById.get(row.object_type_id)?.core?.summary;
    const value = summary && row.data[summary.key];
    return typeof value === 'string'
      ? [{ date: localTime(row.occurred_at, timeZone), summary: value.slice(0, 300) }]
      : [];
  });
  // Handles take precedence over field values and history when the brief is full.
  const handles = entries.map(({ record, type, created, example }) => ({
    record,
    type: type?.slice(0, 40),
    created,
    example,
  }));
  const fields = entries
    .filter(({ fields }) => Object.keys(fields).length)
    .map(({ record, fields }) => ({ record, fields }));
  return boundedBrief([
    ...handles.filter(({ created }) => created),
    ...handles.filter(({ created }) => !created),
    ...fields,
    ...history,
  ]);
}

export async function previousTurns(
  tx: Tx,
  agent: string | null,
  number: string | null,
): Promise<CustomerTranscript> {
  if (!number || !agent) return [];
  const [prior] = await tx<{ transcript: CustomerTranscript }[]>`
    select finish->'transcript' as transcript from customer_conversations
    where agent_id = ${agent} and caller_number = ${number} and channel = 'text'
      and status = 'logged' and ended_at > now() - interval '48 hours'
    order by ended_at desc limit 1`;
  return prior?.transcript?.slice(-12) ?? [];
}
