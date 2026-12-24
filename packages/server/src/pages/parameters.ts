import {
  type EmailsValue,
  type FieldType,
  FieldValueError,
  type FullNameValue,
  type MoneyValue,
  normalizeFieldValue,
  PAGE_FIELD_TYPES,
  PAGE_LIMITS,
  type PageParameter,
  type PhonesValue,
} from '@retainer/shared';
import type { StoredPageParameter } from '../db/schema.js';
import { AppError } from '../errors.js';
import { fieldFor } from '../records/plan-data.js';
import { findLiveRecord, type RecordRow } from '../records/read.js';
import { workspaceTimeZone } from '../records/relative-date.js';
import { type CompiledObject, type CompiledSchema, objectNamed } from '../schema/compiled.js';
import type { FieldState } from '../schema/types.js';
import type { PagesScope } from './access.js';
import { unstorable } from './text.js';

const isProjected = (type: FieldType) => (PAGE_FIELD_TYPES as readonly FieldType[]).includes(type);

type Issue = { input: string; field?: string; message: string; allowed?: unknown };

function refuse(code: string, message: string, issues: Issue[]): never {
  throw new AppError(422, code, `${message}: ${issues.map((i) => i.message).join('; ')}`, {
    issues,
  });
}

const fieldNames = (object: CompiledObject) =>
  object.activeFields.filter((field) => isProjected(field.type)).map((field) => field.name);

/** Declared names turned into the stable identities a page stores. */
export function storeParameters(
  schema: CompiledSchema,
  parameters: readonly PageParameter[],
): StoredPageParameter[] {
  const issues: Issue[] = [];
  const stored = parameters.map((parameter): StoredPageParameter => {
    const { key, label, type } = parameter;
    const recipient = parameter.type === 'record' && parameter.recipient === true;
    const base = {
      key,
      label,
      type,
      ...(parameter.required || recipient ? { required: true } : {}),
    };
    if (parameter.type !== 'record') return base;
    const object = objectNamed(schema, parameter.object) ?? visible(schema, parameter.object);
    if (!object) {
      issues.push({
        input: key,
        message: `"${key}" names an unknown object "${parameter.object}"`,
        allowed: [...schema.objectsByName.keys()],
      });
      return base;
    }
    const fields: Record<string, string> = {};
    for (const [output, ref] of Object.entries(parameter.fields ?? {})) {
      const field = fieldFor(object, ref);
      if (field && isProjected(field.type)) {
        fields[output] = field.key;
        continue;
      }
      issues.push({
        input: key,
        field: ref,
        message: field
          ? `a page cannot show ${object.name}.${field.name} (${field.type})`
          : `${object.name} has no field "${ref}"`,
        allowed: fieldNames(object),
      });
    }
    return {
      ...base,
      objectId: object.state.universalId,
      fields,
      ...(recipient ? { recipient } : {}),
    };
  });
  if (issues.length)
    refuse('invalid_page_parameters', 'the parameters do not fit the schema', issues);
  return stored;
}

function visible(schema: CompiledSchema, universalId: string | undefined) {
  const object = schema.objectsByUniversalId.get(universalId ?? '');
  return object && schema.objectsByName.has(object.name) && !object.hidden ? object : undefined;
}

/** Stored parameters with today's names. A removed object or field keeps its stable identity. */
export function presentParameters(
  schema: CompiledSchema,
  parameters: readonly StoredPageParameter[],
): PageParameter[] {
  return parameters.map((stored) => {
    const { key, label, type, required } = stored;
    const base = { key, label, ...(required ? { required } : {}) };
    if (type !== 'record') return { ...base, type };
    const object = visible(schema, stored.objectId);
    return {
      ...base,
      type,
      object: object?.name ?? stored.objectId ?? '',
      fields: Object.fromEntries(
        Object.entries(stored.fields ?? {}).map(([output, fieldKey]) => [
          output,
          (object && fieldFor(object, fieldKey)?.name) ?? fieldKey,
        ]),
      ),
      ...(stored.recipient ? { recipient: true } : {}),
    };
  });
}

/** Parameters whose object or field has been removed since they were saved. */
export function parameterProblems(
  schema: CompiledSchema,
  parameters: readonly StoredPageParameter[],
): Issue[] {
  return parameters.flatMap((parameter): Issue[] => {
    if (parameter.type !== 'record') return [];
    const object = visible(schema, parameter.objectId);
    if (!object)
      return [
        { input: parameter.key, message: `the object behind "${parameter.key}" was removed` },
      ];
    return Object.entries(parameter.fields ?? {}).flatMap(([output, key]) =>
      object.activeFields.some((field) => field.key === key)
        ? []
        : [
            {
              input: parameter.key,
              field: key,
              message: `the ${object.name} field behind "${output}" was removed`,
              allowed: fieldNames(object),
            },
          ],
    );
  });
}

export function requireParameters(
  schema: CompiledSchema,
  parameters: readonly StoredPageParameter[],
) {
  const issues = parameterProblems(schema, parameters);
  if (issues.length) refuse('invalid_page_parameters', 'update the page parameters first', issues);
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
      'invalid_page_inputs',
      'display data cannot hold a NUL character or half of a surrogate pair',
    );
  const bytes = Buffer.byteLength(JSON.stringify(data));
  if (bytes > PAGE_LIMITS.dataBytes)
    throw new AppError(
      413,
      'page_data_too_large',
      `the display data is ${bytes} bytes; a page takes at most ${PAGE_LIMITS.dataBytes}. Send less`,
      { bytes, limit: PAGE_LIMITS.dataBytes },
    );
  return data;
}

type IssuedRecord = { id: string; parameter?: string; isRecipient: boolean };

type LinkInputs = {
  inputs?: Record<string, unknown> | undefined;
  recipient?: string | undefined;
  context?: string[] | undefined;
};

/** The records a link's inputs name, as given: nothing about them is read or checked yet. */
export function namedRecords(
  parameters: readonly StoredPageParameter[],
  { inputs = {}, recipient, context = [] }: LinkInputs,
): { id: string; isRecipient: boolean }[] {
  const picked = parameters.flatMap(({ key, type, recipient: isRecipient }) => {
    const id = type === 'record' && Object.hasOwn(inputs, key) ? inputs[key] : undefined;
    return typeof id === 'string' ? [{ id, isRecipient: isRecipient === true }] : [];
  });
  return [
    ...picked,
    ...(recipient === undefined ? [] : [{ id: recipient, isRecipient: true }]),
    ...context.map((id) => ({ id, isRecipient: false })),
  ];
}

type Personalization = { data: Record<string, unknown>; records: IssuedRecord[] };

/**
 * Turns a link's inputs into the exact data its visitor sees, and the records
 * it is about. Only declared fields are read, through the caller's own access.
 */
export async function personalize(
  { tx, caller, schema }: PagesScope,
  parameters: readonly StoredPageParameter[],
  input: LinkInputs,
  /** The records an automation may use here: each ID as given, with the live record it stands for. */
  authorized?: ReadonlyMap<string, string>,
): Promise<Personalization> {
  requireParameters(schema, parameters);
  const issues: Issue[] = [];
  const records: IssuedRecord[] = [];
  const inputs = input.inputs ?? {};
  // Without a declaration the inputs are the display data.
  const data: Record<string, unknown> = parameters.length ? {} : { ...inputs };

  const liveRecord = async (name: string, id: string): Promise<RecordRow | undefined> => {
    const live = authorized ? authorized.get(id) : id;
    if (!live) throw new Error('a page link may read only the records it was authorized for');
    try {
      return await findLiveRecord(tx, caller.workspaceId, schema, live);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      issues.push({ input: name, message: `"${name}": ${error.message}` });
      return undefined;
    }
  };

  if (parameters.length) {
    const declared = new Set(parameters.map((parameter) => parameter.key));
    for (const key of Object.keys(inputs))
      if (!declared.has(key))
        issues.push({
          input: key,
          message: `"${key}" is not a parameter of this page`,
          allowed: [...declared],
        });
    const [workspace] = await tx<{ zone: string }[]>`select ${workspaceTimeZone(tx)} as zone`;
    const zone = workspace?.zone ?? 'UTC';
    for (const parameter of parameters) {
      const { key, type } = parameter;
      const value = Object.hasOwn(inputs, key) ? inputs[key] : undefined;
      if (value === undefined || value === null || (type === 'text' && value === '')) {
        if (parameter.required)
          issues.push({ input: key, message: `"${key}" (${parameter.label}) is required` });
        else if (value === '') data[key] = '';
        continue;
      }
      if (type !== 'record') {
        try {
          data[key] = normalizeFieldValue({ type, settings: {} }, value);
        } catch (error) {
          if (!(error instanceof FieldValueError)) throw error;
          issues.push({ input: key, message: `"${key}": ${error.message}` });
        }
        continue;
      }
      if (typeof value !== 'string') {
        issues.push({ input: key, message: `"${key}" takes a record ID` });
        continue;
      }
      const row = await liveRecord(key, value);
      if (!row) continue;
      const object = visible(schema, parameter.objectId);
      if (!object || row.object_type_id !== object.id) {
        const actual = schema.objectsById.get(row.object_type_id)?.name ?? 'another object';
        issues.push({ input: key, message: `"${key}" takes a ${object?.name}, not a ${actual}` });
        continue;
      }
      records.push({ id: row.id, parameter: key, isRecipient: parameter.recipient === true });
      for (const [output, fieldKey] of Object.entries(parameter.fields ?? {})) {
        const field = fieldFor(object, fieldKey);
        const shown = field && projectValue(field, row.data[field.key], zone);
        if (shown !== undefined) data[output] = shown;
      }
    }
  }

  if (input.recipient !== undefined) {
    const picker = parameters.find((parameter) => parameter.recipient);
    if (picker)
      issues.push({
        input: 'recipient',
        message: `this page's recipient comes from its "${picker.key}" input; leave recipient out`,
      });
    else {
      const row = await liveRecord('recipient', input.recipient);
      if (row) records.unshift({ id: row.id, isRecipient: true });
    }
  }
  for (const id of input.context ?? []) {
    const row = await liveRecord('context', id);
    if (row && !records.some((record) => record.id === row.id))
      records.push({ id: row.id, isRecipient: false });
  }
  if (issues.length) refuse('invalid_page_inputs', 'the inputs do not fit this page', issues);
  return { data: boundedData(data), records };
}
