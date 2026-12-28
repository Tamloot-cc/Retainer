import {
  type EmailsValue,
  type FieldType,
  type FullNameValue,
  type MoneyValue,
  PAGE_FIELD_TYPES,
  PAGE_LIMITS,
  type PageFields,
  type PhonesValue,
} from '@retainer/shared';
import type { StoredPageField } from '../db/schema.js';
import type { Tx } from '../db/tx.js';
import { AppError, invalid } from '../errors.js';
import { fieldFor } from '../records/plan-data.js';
import { findLiveRecord } from '../records/read.js';
import { workspaceTimeZone } from '../records/relative-date.js';
import { type CompiledObject, type CompiledSchema, objectNamed } from '../schema/compiled.js';
import type { FieldState } from '../schema/types.js';
import { unstorable } from './text.js';

/** What fills a page, as stored: an object by universal ID and its fields by `fields.key`. */
export type StoredFields = { object_id: string | null; fields: StoredPageField[] };

const isProjected = (type: FieldType) => (PAGE_FIELD_TYPES as readonly FieldType[]).includes(type);

type Issue = { field?: string; message: string; allowed?: unknown };

function refuse(message: string, issues: Issue[]): never {
  throw new AppError(
    422,
    'invalid_page_fields',
    `${message}: ${issues.map((i) => i.message).join('; ')}`,
    { issues },
  );
}

const fieldNames = (object: CompiledObject) =>
  object.activeFields.filter((field) => isProjected(field.type)).map((field) => field.name);

function visible(schema: CompiledSchema, universalId: string | null) {
  const object = schema.objectsByUniversalId.get(universalId ?? '');
  // By ID: a new object may have taken a removed one's name.
  return object && schema.visibleObjectIds.includes(object.id) ? object : undefined;
}

/**
 * The fields to store after a save that sent `object` or `fields`. A field the
 * page already shows keeps its name in `window.retainer.data`, so renaming it
 * in the schema never breaks the page's script.
 */
export function storeFields(
  schema: CompiledSchema,
  before: StoredFields,
  input: { object?: string | null | undefined; fields?: readonly string[] | undefined },
): StoredFields {
  if (input.object === undefined && input.fields === undefined) return before;
  if (input.object === null) {
    if (input.fields?.length)
      throw invalid('a page without an object has no fields; leave fields out');
    return { object_id: null, fields: [] };
  }
  const object =
    input.object === undefined
      ? visible(schema, before.object_id)
      : (objectNamed(schema, input.object) ?? visible(schema, input.object));
  if (!object) {
    if (input.object === undefined && before.object_id === null)
      throw invalid('fields need an object: send the object they belong to');
    refuse('the page does not fit the schema', [
      {
        message:
          input.object === undefined
            ? 'the object behind this page was removed'
            : `there is no object "${input.object}"`,
        allowed: [...schema.objectsByName.keys()],
      },
    ]);
  }
  const objectId = object.state.universalId;
  const same = objectId === before.object_id;
  if (!input.fields) {
    if (same) return before;
    throw invalid(`send fields too: the ${object.name} fields a visitor may see`);
  }
  const issues: Issue[] = [];
  const listed = new Map<string, string>();
  for (const ref of input.fields) {
    const field = fieldFor(object, ref);
    if (field && isProjected(field.type)) {
      listed.set(field.key, field.name);
      continue;
    }
    issues.push({
      field: ref,
      message: field
        ? `a page cannot show ${object.name}.${field.name} (${field.type})`
        : `${object.name} has no field "${ref}"`,
      allowed: fieldNames(object),
    });
  }
  if (issues.length) refuse('the fields do not fit the schema', issues);
  const names = new Set(listed.values());
  const kept = new Map(same ? before.fields.map(({ key, name }) => [key, name]) : []);
  return {
    object_id: objectId,
    fields: [...listed].map(([key, name]) => {
      const old = kept.get(key);
      // A listed field whose own name this is comes first.
      return { key, name: old !== undefined && !names.has(old) ? old : name };
    }),
  };
}

/** Stored fields with today's names. A removed object or field keeps its stable identity. */
export function presentFields(schema: CompiledSchema, stored: StoredFields): PageFields {
  const object = visible(schema, stored.object_id);
  const named = stored.fields.map(({ key, name }) => ({
    name,
    field: (object && fieldFor(object, key)?.name) ?? key,
  }));
  const renamed = named.filter(({ name, field }) => name !== field);
  return {
    object: object?.name ?? stored.object_id,
    fields: named.map(({ field }) => field),
    ...(renamed.length
      ? { dataNames: Object.fromEntries(renamed.map(({ name, field }) => [field, name])) }
      : {}),
  };
}

/** Whether the object behind a page was removed since it was saved. */
export const objectGone = (schema: CompiledSchema, { object_id }: StoredFields) =>
  object_id !== null && !visible(schema, object_id);

/** What was removed from the schema since these fields were saved. */
export function fieldProblems(schema: CompiledSchema, stored: StoredFields): string[] {
  if (stored.object_id === null) return [];
  const object = visible(schema, stored.object_id);
  if (!object) return ['The object behind this page was removed, so its links do not open.'];
  return stored.fields.flatMap(({ key, name }) =>
    object.activeFields.some((field) => field.key === key)
      ? []
      : [`The ${object.name} field behind "${name}" was removed, so the page never gets it.`],
  );
}

/** A moment in the workspace's zone, such as "2026-12-24 10:00 GMT+02:00 (Asia/Jerusalem)". */
export function zonedTime(value: string, timeZone: string): string {
  const time = new Date(value);
  const parts = (options: Intl.DateTimeFormatOptions) =>
    Object.fromEntries(
      new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', ...options })
        .formatToParts(time)
        .map((part) => [part.type, part.value]),
    );
  const at = parts({
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  const { timeZoneName } = parts({ timeZoneName: 'longOffset' });
  return `${at.year}-${at.month}-${at.day} ${at.hour}:${at.minute} ${timeZoneName} (${timeZone})`;
}

function moneyText({ amountMicros, currency }: MoneyValue): string {
  try {
    return new Intl.NumberFormat('en', {
      style: 'currency',
      currency,
      maximumFractionDigits: 6,
    }).format(amountMicros / 1e6);
  } catch {
    return `${amountMicros / 1e6} ${currency}`;
  }
}

/** A field's value as a visitor sees it, or undefined when it holds none. */
export function projectValue(
  field: Pick<FieldState, 'type' | 'settings'>,
  value: unknown,
  timeZone: string,
): string | number | boolean | undefined {
  if (value === null || value === undefined) return undefined;
  switch (field.type) {
    case 'text':
    case 'date':
      return value as string;
    case 'number':
      return value as number;
    case 'boolean':
      return value as boolean;
    case 'date_time':
      return zonedTime(value as string, timeZone);
    case 'select':
      return (
        field.settings.options?.find((option) => option.value === value)?.label ?? (value as string)
      );
    case 'full_name': {
      const { first, last } = value as FullNameValue;
      return [first, last].filter(Boolean).join(' ') || undefined;
    }
    case 'money':
      return moneyText(value as MoneyValue);
    case 'emails':
      return (value as EmailsValue).primary ?? undefined;
    case 'phones':
      return (value as PhonesValue).primary?.number;
    default:
      throw new Error(`pages cannot project a ${field.type} field`);
  }
}

/** Refuses display data over the limit; returns it unchanged. */
export function boundedData(data: Record<string, unknown>): Record<string, unknown> {
  if (unstorable(data))
    throw new AppError(
      422,
      'invalid_page_data',
      'the record holds text a page cannot show: display data cannot hold a NUL character or half of a surrogate pair',
    );
  const bytes = Buffer.byteLength(JSON.stringify(data));
  if (bytes > PAGE_LIMITS.dataBytes)
    throw new AppError(
      413,
      'page_data_too_large',
      `this record gives the page ${bytes} bytes; it takes at most ${PAGE_LIMITS.dataBytes}. Show fewer fields`,
      { bytes, limit: PAGE_LIMITS.dataBytes },
    );
  return data;
}

export type ShownRecord = { id: string; data: Record<string, unknown>; empty: string[] };

/**
 * What a visitor sees of one record now: only the listed fields, and only what
 * the whole workspace sees. A merged record gives its survivor's values. Fields
 * with no value, or removed since, are absent.
 */
export async function readShown(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  stored: StoredFields,
  recordId: string,
): Promise<ShownRecord> {
  const object = visible(schema, stored.object_id);
  if (!object)
    throw new AppError(422, 'invalid_page_fields', 'the object behind this page was removed');
  const row = await findLiveRecord(tx, workspaceId, schema, recordId);
  if (row.object_type_id !== object.id) {
    const actual = schema.objectsById.get(row.object_type_id)?.name ?? 'another object';
    throw new AppError(
      422,
      'invalid_page_record',
      `this page shows a ${object.name}, not a ${actual}. Pass the ID of a ${object.name}`,
    );
  }
  const fields = stored.fields.map(({ key, name }) => ({
    key,
    name,
    field: object.activeFields.find((active) => active.key === key),
  }));
  const [workspace] = fields.some(({ field }) => field?.type === 'date_time')
    ? await tx<{ zone: string }[]>`select ${workspaceTimeZone(tx)} as zone`
    : [];
  const zone = workspace?.zone ?? 'UTC';
  const data: Record<string, unknown> = {};
  const empty: string[] = [];
  for (const { key, name, field } of fields) {
    const shown = field && projectValue(field, row.data[key], zone);
    if (shown === undefined || shown === '') empty.push(name);
    else data[name] = shown;
  }
  return { id: row.id, data: boundedData(data), empty };
}

/** How many of an object's newest records are compared to find one worth previewing. */
const PREVIEW_CANDIDATES = 200;

/** The recently updated record with the most listed fields filled, for a preview nobody chose. */
export async function likelyRecord(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  stored: StoredFields,
): Promise<string | undefined> {
  const object = visible(schema, stored.object_id);
  if (!object) return undefined;
  const keys = stored.fields.map(({ key }) => key);
  const [row] = await tx<{ id: string }[]>`
    select id from (
      select id, data, updated_at from records
      where workspace_id = ${workspaceId} and object_type_id = ${object.id}
        and deleted_at is null and merged_into_id is null and private_to_user is null
      order by updated_at desc, id desc limit ${PREVIEW_CANDIDATES}) r
    order by (select count(*) from unnest(${keys}::text[]) k
        where jsonb_typeof(r.data -> k) <> 'null') desc, updated_at desc, id desc
    limit 1`;
  return row?.id;
}
