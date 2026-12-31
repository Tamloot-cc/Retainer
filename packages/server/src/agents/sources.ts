import { type Actor, JOB_PLAN_LIVE_JOBS_MAX } from '@retainer/shared';
import { liveJobStates, type TriggerSource } from '../assignment-runtime/types.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';
import { invalidJobFilter, jobFilterClause, jobFilterObject } from './rules.js';

export const systemActor: Actor = { type: 'system', id: 'retainer' };

/** Capture already runs under the record locks. These locks linearize a later Start with merge or deletion. */
export async function lockJobFocus(tx: Tx, workspaceId: string, recordId: string | null) {
  if (!recordId) return null;
  let id = recordId;
  const seen = new Set<string>();
  while (!seen.has(id)) {
    seen.add(id);
    const [row] = await tx<
      {
        id: string;
        merged_into_id: string | null;
        deleted_at: Date | null;
        object_type_id: string;
      }[]
    >`
      select id,merged_into_id,deleted_at,object_type_id from records where workspace_id=${workspaceId} and id=${id}
      and private_to_user is null`;
    if (!row) return null;
    if (row.merged_into_id) {
      id = row.merged_into_id;
      continue;
    }
    const [locked] = await tx<
      (typeof row)[]
    >`select id,merged_into_id,deleted_at,object_type_id from records
      where workspace_id=${workspaceId} and id=${id} and private_to_user is null for share`;
    if (!locked || locked.deleted_at || locked.merged_into_id) {
      if (locked?.merged_into_id)
        throw new AppError(409, 'job_focus_moved', 'the focus merged while admitting work');
      return null;
    }
    return (await getSchema(tx, workspaceId)).visibleObjectIds.includes(locked.object_type_id)
      ? id
      : null;
  }
  return null;
}

/** Live assignments of a plan. A trigger starts no job past JOB_PLAN_LIVE_JOBS_MAX. */
export async function liveJobCount(tx: Tx, workspaceId: string, planId: string) {
  // Counting stops at the cap: past it, the exact number changes nothing.
  const [row] = await tx<
    { n: number }[]
  >`select count(*)::integer as n from (select 1 from assignments
    where workspace_id=${workspaceId} and agent_id=${planId} and test is null
      and state=any(${[...liveJobStates]}::text[]) limit ${JOB_PLAN_LIVE_JOBS_MAX}) live`;
  return row?.n ?? 0;
}

/** The `where` clause and focus expression of a sweep, or `invalid_filter`. */
export function sweepQuery(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  spec: NonNullable<Extract<TriggerSource, { kind: 'schedule' }>['records']>,
) {
  const object = jobFilterObject(schema, spec.objectTypeId);
  const where = jobFilterClause(tx, workspaceId, schema, object, spec.filter);
  if (!spec.focusField) return { object, where, focus: tx`r.id` };
  const field = object.activeFields.find((candidate) => candidate.key === spec.focusField);
  const target = field?.settings.targetObjectId
    ? schema.objectsByUniversalId.get(field.settings.targetObjectId)
    : undefined;
  if (
    field?.type !== 'relation' ||
    field.settings.relationCardinality !== 'many_to_one' ||
    !target ||
    !schema.visibleObjectIds.includes(target.id)
  )
    throw invalidJobFilter(
      `focusField must be a single relation of ${object.name} to a visible record type`,
    );
  return {
    object,
    where,
    focus: tx`(select l.target_record_id from record_links l join records t
      on t.id=l.target_record_id and t.deleted_at is null
      where l.source_record_id=r.id and l.field_id=${field.id as string} order by l.target_record_id limit 1)`,
  };
}
