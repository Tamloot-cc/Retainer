import {
  type CustomerTranscript,
  customerPhone,
  isMemberSet,
  type VoiceAgentDefinition,
} from '@retainer/shared';
import type { Fragment } from 'postgres';
import { agentAssignments, recentSends } from '../db/agent-work.js';
import type { Tx } from '../db/tx.js';
import { normalizePhone } from '../records/derive.js';
import { memberIdsIn, memberReferences } from '../records/members.js';
import type { CompiledSchema } from '../schema/compiled.js';
import type { FieldState } from '../schema/types.js';
import { activeField, relationEdge } from './definition.js';
import { localTime } from './times.js';

export type ScopedRecord = {
  handle: string;
  id: string;
  object: string;
  matched: boolean;
  /** Handles of the records this one was reached from, such as the child whose appointment it is. */
  linkedTo?: string[];
  created?: true;
  createdContact?: true;
  example?: Record<string, unknown>;
};
export type CustomerScope = ScopedRecord[];
export const scopeLimit = 50;
export const briefLimit = 12_000;
const summaryLimit = 1000;

export function customerNumber(raw: string | undefined | null) {
  const number = normalizePhone(raw ?? '');
  return customerPhone.test(number) ? number : null;
}

export async function resolveScope(
  tx: Tx,
  workspace: string,
  schema: CompiledSchema,
  definition: VoiceAgentDefinition,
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
    true,
  );
}

/**
 * Root records and the records they link to through the version's declared
 * links. With `family`, linked records of a matched record's own type are
 * followed one step more: a parent calls, and their children's appointments
 * are in scope.
 */
async function linkedScope(
  tx: Tx,
  workspace: string,
  schema: CompiledSchema,
  definition: VoiceAgentDefinition,
  roots: ReturnType<Tx>,
  family: boolean,
  limit = scopeLimit,
): Promise<CustomerScope> {
  const edges = definition.records.links.flatMap((id) => relationEdge(schema, id) ?? []);
  const forward = edges.filter((edge) => !edge.inverse).map((edge) => edge.id);
  const inverse = edges.filter((edge) => edge.inverse).map((edge) => edge.id);
  const linksOf = (from: Fragment) => tx`
    select l.source_record_id as owner, l.target_record_id as id
      from ${from} f join record_links l on l.source_record_id = f.id
      where l.workspace_id = ${workspace} and l.field_id = any(${forward}::uuid[])
    union
    select l.target_record_id, l.source_record_id
      from ${from} f join record_links l on l.target_record_id = f.id
      where l.workspace_id = ${workspace} and l.field_id = any(${inverse}::uuid[])`;
  const live = tx`r.workspace_id = ${workspace} and r.deleted_at is null
    and r.object_type_id = any(${schema.entityTypeIds}::uuid[])`;
  const nearest = tx`order by step, matched desc, updated_at desc, id limit ${limit}`;
  const rows = await tx<
    { id: string; object_type_id: string; matched: boolean; owners: string[] | null }[]
  >`
    with roots as materialized (${roots}),
    first_links as materialized (${linksOf(tx`roots`)}),
    near as materialized (
      select r.id, r.object_type_id, r.updated_at, coalesce(m.matched, false) as matched,
        case when m.id is null then 1 else 0 end as step
      from (select id from roots union select id from first_links) s
      join records r on r.id = s.id left join roots m on m.id = s.id
      where ${live} ${nearest}
    ),
    family as materialized (
      select id from near where ${family} and step = 1
        and object_type_id in (select object_type_id from near where matched)
    ),
    family_links as materialized (${linksOf(tx`family`)}),
    scoped as materialized (
      select * from near
      union all
      select r.id, r.object_type_id, r.updated_at, false, 2
      from (select id from family_links except select id from near) s
      join records r on r.id = s.id where ${live}
      ${nearest}
    ),
    owned (target, owners) as (
      select s.id, array_agg(o.id order by o.id)
      from (select * from first_links union select * from family_links) l
      join scoped o on o.id = l.owner
      join scoped s on s.id = l.id
      -- A child's link back to the parent who called says nothing about the parent.
      where o.id <> s.id and (o.matched or not s.matched)
      group by s.id
    )
    select id, object_type_id, matched, owners
    from scoped left join owned on target = id ${nearest}`;
  const handles = new Map(rows.map(({ id }, index) => [id, `r${index + 1}`]));
  return rows.map(({ id, object_type_id, matched, owners }) => {
    const linkedTo = owners?.flatMap((owner) => handles.get(owner) ?? []);
    return {
      handle: handles.get(id) as string,
      id,
      object: object_type_id,
      matched,
      ...(linkedTo?.length && { linkedTo }),
    };
  });
}

/** More than anyone's records, so a check of current links never misses one for being old. */
const reachLimit = 1000;

/**
 * The conversation's records as they are linked now. A handle names a record
 * and proves nothing about it later: one that was linked to the person and no
 * longer is has left. With `add`, records of that object linked since join it,
 * but never another person: only the caller's number or a create does that.
 */
export async function currentScope(
  tx: Tx,
  workspace: string,
  schema: CompiledSchema,
  definition: VoiceAgentDefinition,
  scope: CustomerScope,
  call: { called: string | null; job: string | null },
  add?: string,
): Promise<CustomerScope> {
  const [job] = call.job
    ? await tx<{ focus: string | null }[]>`select focus_record_id as focus from jobs
        where workspace_id = ${workspace} and id = ${call.job}`
    : [];
  const matched = scope.filter((entry) => entry.matched && !entry.example).map(({ id }) => id);
  const roots = call.called ? [call.called, ...(job?.focus ? [job.focus] : [])] : matched;
  const reached = roots.length
    ? await linkedScope(
        tx,
        workspace,
        schema,
        definition,
        tx`select id, id = any(${matched}::uuid[]) as matched from records
          where workspace_id = ${workspace} and id = any(${roots}::uuid[]) and deleted_at is null
            and private_to_user is null`,
        !call.called,
        reachLimit,
      )
    : [];
  const live = new Set(reached.map(({ id }) => id));
  const kept = scope.filter(
    ({ id, matched, created, example }) => matched || created || example || live.has(id),
  );
  if (!add) return kept;
  const people = new Set(scope.flatMap(({ matched, object }) => (matched ? [object] : [])));
  const known = new Set(scope.map(({ id }) => id));
  // Never reuse a handle of a record that left.
  let last = Math.max(0, ...scope.map(({ handle }) => Number(/^r(\d+)$/.exec(handle)?.[1] ?? 0)));
  const handles = new Map(scope.map(({ id, handle }) => [id, handle]));
  const owners = new Map(reached.map(({ id, handle }) => [handle, id]));
  const joined = reached
    .filter(({ id, object }) => object === add && !people.has(object) && !known.has(id))
    .slice(0, Math.max(0, 999 - last))
    .map(({ id, object, linkedTo }): ScopedRecord => {
      last += 1;
      const linked = linkedTo?.flatMap((from) => handles.get(owners.get(from) ?? '') ?? []);
      return {
        handle: `r${last}`,
        id,
        object,
        matched: false,
        ...(linked?.length && { linkedTo: linked }),
      };
    });
  return [...kept, ...joined];
}

/** The numbers of one record in the phone fields a version matches. */
export async function callableNumbers(
  tx: Tx,
  workspace: string,
  schema: CompiledSchema,
  definition: VoiceAgentDefinition,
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
  definition: VoiceAgentDefinition,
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
    false,
  );
}

export function boundedBrief(
  entries: unknown[],
  limit = briefLimit,
  measure = (json: string) => json.length,
) {
  const result: string[] = [];
  let size = 2;
  for (const entry of entries) {
    const json = JSON.stringify(entry);
    const extra = measure(json) + Number(result.length > 0);
    if (size + extra > limit) continue;
    result.push(json);
    size += extra;
  }
  return `[${result.join(',')}]`;
}

/**
 * How member fields read to a customer: names only, never an ID or an email
 * (member-field spec §11.1). Several are listed, and nobody reads as null.
 */
export async function memberNames(
  tx: Tx,
  fields: readonly FieldState[],
  rows: readonly Record<string, unknown>[],
) {
  const keys = fields.filter(({ type }) => type === 'member').map(({ key }) => key);
  const names = await memberReferences(
    tx,
    rows.flatMap((data) => keys.flatMap((key) => memberIdsIn(data[key]))),
  );
  return (field: FieldState, value: unknown) => {
    const held = memberIdsIn(value).flatMap((id) => names[id]?.name ?? []);
    return isMemberSet(field) ? held : (held[0] ?? null);
  };
}

/** Leaves no half of a surrogate pair on the cut: the stored brief is jsonb, which refuses one. */
const cut = (text: string, max: number) => text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');

const boundedValue = (value: unknown) =>
  typeof value === 'string'
    ? cut(value, 300)
    : JSON.stringify(value ?? null).length <= 500
      ? value
      : undefined;

export async function prepareBrief(
  tx: Tx,
  schema: CompiledSchema,
  definition: VoiceAgentDefinition,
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
            or (${agent}::uuid is not null and ${number}::text is not null and e.channel = 'voice_agent'
              and exists (select 1 from customer_conversations c where c.event_id = e.record_id
                and c.agent_id = ${agent} and c.caller_number = ${number})))
          order by e.occurred_at desc, e.record_id limit 8`
      : [],
  ]);
  const data = new Map(records.map((row) => [row.id, row.data]));
  const nameOf = await memberNames(
    tx,
    definition.records.brief.flatMap((id) => activeField(schema, id)?.field ?? []),
    scope.map(({ id, example }) => example ?? data.get(id) ?? {}),
  );
  const entries = scope.flatMap(({ id, handle, object, matched, linkedTo, created, example }) => {
    const values = example ?? data.get(id);
    if (!values) return [];
    return [
      {
        record: handle,
        matched: matched || undefined,
        type: schema.objectsById.get(object)?.name,
        linkedTo,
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
                  : boundedValue(info.field.type === 'member' ? nameOf(info.field, value) : value),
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
      ? [{ date: localTime(row.occurred_at, timeZone), summary: cut(value, summaryLimit) }]
      : [];
  });
  // Handles take precedence over field values and history when the brief is full.
  const handles = entries.map(({ record, type, matched, linkedTo, created, example }) => ({
    record,
    type: cut(type ?? '', 40) || undefined,
    matched,
    linkedTo,
    created,
    example,
  }));
  const fields = entries
    .filter(({ fields }) => Object.keys(fields).length)
    .map(({ record, fields }) => ({ record, fields }));
  const handleOf = new Map(scope.map(({ id, handle }) => [id, handle]));
  // What this agent is already doing for them (automation-agents §9.1). Its messages are in the history.
  const assignments = agent
    ? (await agentAssignments(tx, agent, recordIds)).map((assignment) => ({
        assignment: {
          for: handleOf.get(assignment.focus),
          since: localTime(assignment.started_at, timeZone),
          ...(assignment.next_at && {
            nextStep: localTime(assignment.next_at, timeZone),
            why: cut(assignment.next_reason ?? '', 300) || undefined,
          }),
          notes: boundedValue(assignment.notes),
        },
      }))
    : [];
  const sent = recordIds.length
    ? (await recentSends(tx, recordIds)).map(({ kind, operation, status, at }) => ({
        sent: {
          what: kind === 'call' ? 'phone call' : operation,
          status,
          at: localTime(at, timeZone),
        },
      }))
    : [];
  return boundedBrief([
    ...handles.filter(({ created }) => created),
    ...handles.filter(({ created }) => !created),
    ...assignments,
    ...sent,
    ...fields,
    ...history,
  ]);
}

/** The end of the last text conversation from the same number, unless its event was deleted. */
export async function previousTurns(
  tx: Tx,
  agent: string | null,
  number: string | null,
): Promise<CustomerTranscript> {
  if (!number || !agent) return [];
  const [prior] = await tx<{ transcript: CustomerTranscript }[]>`
    select c.finish->'transcript' as transcript from customer_conversations c
    join records r on r.id = c.event_id and r.deleted_at is null
    where c.agent_id = ${agent} and c.caller_number = ${number} and c.channel = 'text'
      and c.status = 'logged' and c.ended_at > now() - interval '48 hours'
    order by c.ended_at desc limit 1`;
  return prior?.transcript?.slice(-12) ?? [];
}
