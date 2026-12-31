import { isMemberSet, type JobRecordFilter } from '@retainer/shared';
import type { AgentRules, TriggerSource } from '../assignment-runtime/types.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import {
  invalidJobFilter,
  isInvalidFilter,
  jobFilterClause,
  jobFilterObject,
} from '../records/agent-schema.js';
import { resolveMemberFilter } from '../records/members.js';
import { mapFilter } from '../records/plan-data.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';

export { invalidJobFilter, isInvalidFilter, jobFilterClause, jobFilterObject };

/** A source as it is saved, or one a schema change still names by its object. */
type FilteredSource = TriggerSource | { objectId: string };

/** A trigger whose filter no longer fits the schema stops until an admin fixes it. */
export async function blockTrigger(tx: Tx, workspaceId: string, triggerId: string) {
  await tx`update agent_triggers set status='blocked',blocked_code='invalid_filter',updated_at=clock_timestamp()
    where workspace_id=${workspaceId} and id=${triggerId}`;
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
 * The stop rule fails closed: nothing is sent on a rule that no longer fits the
 * schema (§10.1). `stopMatches` counts it as a match. An agent asks
 * `invalidStop` first, and holds its work until the rule is fixed.
 */
export const jobRules: AgentRules = {
  async invalidStop(tx, workspaceId, rules, focusRecordId) {
    const stop = rules?.stopWhen;
    if (!stop || !focusRecordId) return false;
    const schema = await getSchema(tx, workspaceId);
    try {
      const object = jobFilterObject(schema, stop.objectTypeId);
      jobFilterClause(tx, workspaceId, schema, object, stop.filter);
      return false;
    } catch (error) {
      if (isInvalidFilter(error)) return true;
      throw error;
    }
  },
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
