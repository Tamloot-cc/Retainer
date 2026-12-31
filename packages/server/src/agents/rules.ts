import { isMemberSet, type JobRecordFilter } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { JobRules, TriggerSource } from '../job-runtime/types.js';
import { resolveMemberFilter } from '../records/members.js';
import { mapFilter } from '../records/plan-data.js';
import { matchingRecords } from '../records/query.js';
import { type CompiledObject, type CompiledSchema, getSchema } from '../schema/compiled.js';

/** A source as it is saved, or one a schema change still names by its object. */
type FilteredSource = TriggerSource | { objectId: string };

/** A trigger or rule filter that no longer fits the schema (jobs-upgrade §7.1). */
export const invalidJobFilter = (message: string) => new AppError(422, 'invalid_filter', message);

export const isInvalidFilter = (error: unknown) =>
  error instanceof AppError && error.code === 'invalid_filter';

/** A trigger whose filter no longer fits the schema stops until an admin fixes it. */
export async function blockTrigger(tx: Tx, workspaceId: string, triggerId: string) {
  await tx`update job_triggers set status='blocked',blocked_code='invalid_filter',updated_at=clock_timestamp()
    where workspace_id=${workspaceId} and id=${triggerId}`;
}

/** The visible object a trigger or rule names, or a 422. */
export function jobFilterObject(schema: CompiledSchema, objectTypeId: string): CompiledObject {
  const object = schema.objectsById.get(objectTypeId);
  if (!object || !schema.visibleObjectIds.includes(object.id))
    throw invalidJobFilter('the filter names an unavailable record type');
  return object;
}

/**
 * A filter as it is stored: member emails become IDs, so a changed address or
 * a removed member does not break it, and `me` is refused with `no_person`
 * whoever saves it, since nobody asks when it runs (member-field spec §6).
 * A filter that does not fit the object is returned as it is, for
 * `checkJobFilter` to refuse.
 */
export async function resolveJobFilter<T extends JobRecordFilter | undefined>(
  tx: Tx,
  schema: CompiledSchema,
  objectTypeId: string,
  filter: T,
): Promise<T> {
  const object = schema.objectsById.get(objectTypeId);
  if (!filter || !object?.activeFields.some((field) => field.type === 'member')) return filter;
  let named: ReturnType<typeof mapFilter>;
  try {
    named = mapFilter(object, filter, 'name');
  } catch (error) {
    if (error instanceof AppError) return filter;
    throw error;
  }
  const resolved = await resolveMemberFilter(tx, object, named, 'refuse');
  return mapFilter(object, resolved, 'key') as T;
}

/** A trigger's source with the members its filter, or the value it waits for, names resolved. */
export const resolveTriggerMembers = async <T extends FilteredSource>(
  tx: Tx,
  schema: CompiledSchema,
  source: T,
): Promise<T> => (await resolvedSource(tx, schema, source)) as T;

async function resolvedSource(
  tx: Tx,
  schema: CompiledSchema,
  source: FilteredSource,
): Promise<FilteredSource> {
  const within = async (part: { objectTypeId: string; filter?: JobRecordFilter | undefined }) => {
    const filter = await resolveJobFilter(tx, schema, part.objectTypeId, part.filter);
    return filter ? { filter } : {};
  };
  if ('objectId' in source) return source;
  if (source.kind === 'record_event' && source.focus)
    return { ...source, focus: { ...source.focus, ...(await within(source.focus)) } };
  if (source.kind === 'schedule' && source.records)
    return { ...source, records: { ...source.records, ...(await within(source.records)) } };
  if (source.kind !== 'record_change') return source;
  const resolved = { ...source, ...(await within(source)) };
  const field = schema.objectsById
    .get(source.objectTypeId)
    ?.activeFields.find(({ key }) => key === source.fieldKey);
  if (field?.type !== 'member' || typeof source.enteredValue !== 'string') return resolved;
  if (isMemberSet(field))
    throw invalidJobFilter(
      `${field.name} holds several members, so no single value enters it; use a filter with containsAny`,
    );
  const { [field.key]: entered } = (await resolveJobFilter(tx, schema, source.objectTypeId, {
    [field.key]: source.enteredValue,
  })) as Record<string, unknown>;
  return { ...resolved, enteredValue: entered as string };
}

/**
 * The `where` clause over `records r` for a filter keyed by field key, as
 * `records.query` reads it. Throws `invalid_filter` when it does not compile.
 */
export function jobFilterClause(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  object: CompiledObject,
  filter: JobRecordFilter | undefined,
) {
  try {
    return matchingRecords(
      tx,
      workspaceId,
      schema,
      object,
      filter ? { filter: mapFilter(object, filter, 'name') } : {},
      'source',
    );
  } catch (error) {
    if (error instanceof AppError && error.status < 500)
      throw invalidJobFilter(`the filter does not fit ${object.name}: ${error.message}`);
    throw error;
  }
}

/** Compiles and plans a filter once, so a broken one is refused when it is saved. */
export async function checkJobFilter(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  objectTypeId: string,
  filter: JobRecordFilter | undefined,
) {
  const object = jobFilterObject(schema, objectTypeId);
  const where = jobFilterClause(tx, workspaceId, schema, object, filter);
  try {
    await tx.savepoint((sp) => sp`select 1 from records r where ${where} limit 0`);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw invalidJobFilter(`the filter does not fit ${object.name}`);
  }
}

/**
 * Whether one record matches a filter now. A record of another object never
 * matches. Throws `invalid_filter` when the filter no longer compiles.
 */
export async function recordMatches(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  objectTypeId: string,
  filter: JobRecordFilter | undefined,
  recordId: string,
) {
  const object = jobFilterObject(schema, objectTypeId);
  const where = jobFilterClause(tx, workspaceId, schema, object, filter);
  const [row] = await tx`select 1 from records r where ${where} and r.id=${recordId}`;
  return !!row;
}

/**
 * The stop rule fails closed: a rule that no longer fits the schema matches,
 * so no message goes out until an admin fixes the plan (§10.1).
 */
export const jobRules: JobRules = {
  async stopMatches(tx, workspaceId, rules, focusRecordId) {
    const stop = rules?.stopWhen;
    if (!stop || !focusRecordId) return false;
    const schema = await getSchema(tx, workspaceId);
    try {
      return await recordMatches(
        tx,
        workspaceId,
        schema,
        stop.objectTypeId,
        stop.filter,
        focusRecordId,
      );
    } catch (error) {
      if (isInvalidFilter(error)) return true;
      throw error;
    }
  },
};
