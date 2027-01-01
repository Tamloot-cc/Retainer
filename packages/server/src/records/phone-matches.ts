import type { RecordReference } from '@retainer/shared';
import { customerPhone } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { invalid, notFound } from '../errors.js';
import type { CompiledSchema } from '../schema/compiled.js';
import { normalizePhone, phoneTail, samePhone } from './derive.js';
import { followMerges } from './participant-matches.js';
import { references } from './references.js';

/**
 * Who a chat is with (docs/specs/whatsapp-page-v0.md §4): every live, shared
 * record with the contact's number in a phone field. Never stored, so a record
 * added later names the chat at once.
 */
export type People = Map<string, RecordReference[]>;

const phoneObjects = (schema: CompiledSchema) =>
  schema.entityTypeIds.flatMap((id) => {
    const object = schema.objectsById.get(id);
    const fields = object?.activeFields.flatMap((field) =>
      field.type === 'phones' && field.id ? [field.id] : [],
    );
    return object && fields?.length ? [{ id, name: object.name, fields }] : [];
  });

/** The records of each phone number. A number without one has no entry. */
export async function matchPeople(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  phones: readonly string[],
): Promise<People> {
  const people: People = new Map();
  const objects = phoneObjects(schema);
  const byTail = new Map<string, string[]>();
  for (const phone of new Set(phones)) {
    const tail = phoneTail(phone);
    if (tail) byTail.set(tail, [...(byTail.get(tail) ?? []), phone]);
  }
  if (!objects.length || !byTail.size) return people;
  const rows = await tx<{ value: string; id: string }[]>`
    select distinct i.value, record.id
    from record_identifiers i
    join records held on held.workspace_id = i.workspace_id and held.id = i.record_id
    join records record on record.workspace_id = i.workspace_id
      and record.id = coalesce(held.merged_into_id, held.id)
      and record.deleted_at is null and record.merged_into_id is null
      and record.private_to_user is null
    where i.workspace_id = ${workspaceId} and i.kind = 'phone'
      and i.field_id = any(${objects.flatMap(({ fields }) => fields)}::uuid[])
      and right(i.value, 7) = any(${[...byTail.keys()]}::text[])`;
  const named = await references(tx, schema, [...new Set(rows.map(({ id }) => id))]);
  for (const { value, id } of rows) {
    const record = named[id];
    if (!record) continue;
    for (const phone of byTail.get(phoneTail(value) ?? '') ?? []) {
      if (!samePhone(phone, value)) continue;
      const records = people.get(phone) ?? [];
      // A record can hold one number twice, with and without its country code.
      if (!records.some((other) => other.id === id)) records.push(record);
      people.set(phone, records);
    }
  }
  for (const records of people.values())
    records.sort(
      (a, b) =>
        Number(a.label === null) - Number(b.label === null) ||
        (a.label ?? '').localeCompare(b.label ?? '') ||
        a.id.localeCompare(b.id),
    );
  return people;
}

/**
 * The first records to tell an agent of when a number is on many: one of each
 * type in turn, so that a hundred tasks never hide the one person.
 */
export function firstMatches(records: readonly RecordReference[], max: number): RecordReference[] {
  const seen = new Map<string, number>();
  return records
    .map((record) => {
      const turn = seen.get(record.object) ?? 0;
      seen.set(record.object, turn + 1);
      return { record, turn };
    })
    .toSorted((a, b) => a.turn - b.turn)
    .slice(0, max)
    .map(({ record }) => record);
}

/** Refuses an object no chat can match, rather than listing nothing. */
export function requirePhoneObject(schema: CompiledSchema, name: string): void {
  const objects = phoneObjects(schema);
  if (objects.some((object) => object.name === name)) return;
  throw invalid(
    `"${name}" is not an object with a phone field. ` +
      (objects.length
        ? `Use one of: ${objects.map((object) => object.name).join(', ')}`
        : 'This workspace has none yet'),
  );
}

/** The record a filter names, or the one it was merged into. */
export async function filterRecord(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  id: string,
): Promise<string> {
  const [row] = await followMerges(tx, workspaceId, [id], true);
  if (!row || row.deleted_at || !schema.entityTypeIds.includes(row.object_type_id))
    throw notFound('record');
  return row.id;
}

/** A number a customer can be called or written to on, or null. */
export function customerNumber(raw: string | undefined | null) {
  const number = normalizePhone(raw ?? '');
  return customerPhone.test(number) ? number : null;
}
