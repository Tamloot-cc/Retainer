import type { Actor } from '@retainer/shared';
import type { Sql } from '../db/client.js';
import { isUuid } from '../db/ids.js';
import { getWorkspace } from '../db/workspaces.js';
import { AppError, notFound } from '../errors.js';
import { withWrite } from '../records/service.js';
import { lockRecordsForUpdate, writeFields } from '../records/write.js';

/**
 * Frees the unique values (an email, a domain) a deleted record still holds
 * (ARCHITECTURE.md 1.2), so another record can take them. The record stays
 * deleted. Its claims to those fields are retracted and the operator's empty
 * value wins, so no later recompute or schema change can claim them back.
 * Running it again changes nothing.
 */
export async function releaseDeletedRecord(
  sql: Sql,
  operator: Actor,
  input: { workspace: string; record: string },
) {
  if (!isUuid(input.record)) throw new AppError(400, 'invalid_request', 'use the record ID');
  const workspace = await getWorkspace(sql, input.workspace);
  const caller = { workspaceId: workspace.id, actor: operator, scopes: ['write' as const] };
  const released = await withWrite(sql, caller, async (tx, context) => {
    const [record] = await lockRecordsForUpdate(tx, workspace.id, [input.record]);
    if (!record) throw notFound('record in that workspace');
    if (record.merged_into_id)
      throw new AppError(
        409,
        'record_merged',
        `the record was merged into ${record.merged_into_id}, which holds its values`,
      );
    if (!record.deleted_at) throw new AppError(409, 'record_live', 'the record is not deleted');
    const object = context.schema.objectsById.get(record.object_type_id);
    if (!object) throw notFound('object of that record');

    const claims = await tx<{ field_id: string; kind: string; value: string }[]>`
      select field_id, kind, value from record_identifiers
      where workspace_id = ${workspace.id} and record_id = ${record.id} and is_claim
      order by kind, value`;
    const fields = [...new Set(claims.map((c) => c.field_id))].flatMap(
      (id) => object.fieldsById.get(id) ?? [],
    );
    if (fields.length === 0) return [];
    await tx`update field_assertions set status = 'retracted'
      where workspace_id = ${workspace.id} and record_id = ${record.id}
        and field_id = any(${fields.map((f) => f.id as string)}::uuid[])
        and status in ('active', 'superseded', 'pending_review')`;
    await writeFields(tx, context, object, record, new Map(fields.map((f) => [f, null])));
    return claims.map(({ kind, value }) => ({ kind, value }));
  });
  return { workspace: workspace.slug, record: input.record, released };
}
