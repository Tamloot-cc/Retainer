import type { Sql } from '../db/client.js';
import { isUuid } from '../db/ids.js';
import { getWorkspace } from '../db/workspaces.js';
import { AppError, notFound } from '../errors.js';
import { withWrite } from '../records/service.js';
import { lockRecordsForUpdate, type RemovedClaim, releaseAndRecompute } from '../records/write.js';
import { OPERATOR } from './actor.js';

/**
 * Frees the unique values (an email, a domain) a deleted record still holds
 * (ARCHITECTURE.md 1.2), so another record can take them. The record stays
 * deleted. Its assertions for those fields are retracted, so no later
 * recompute or schema change can claim the values back.
 * Running it again changes nothing.
 */
export async function releaseDeletedRecord(sql: Sql, input: { workspace: string; record: string }) {
  if (!isUuid(input.record)) throw new AppError(400, 'invalid_request', 'use the record ID');
  const workspace = await getWorkspace(sql, input.workspace);
  const caller = { workspaceId: workspace.id, actor: OPERATOR, scopes: ['write' as const] };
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

    const claims = await tx<{ field_id: string; kind: string; value: string }[]>`
      select field_id, kind, value from record_identifiers
      where workspace_id = ${workspace.id} and record_id = ${record.id} and is_claim
      order by kind, value`;
    if (claims.length === 0) return [];
    const removed = await tx<RemovedClaim[]>`
      with target as (
        select id, status from field_assertions
        where workspace_id = ${workspace.id} and record_id = ${record.id}
          and field_id = any(${claims.map((c) => c.field_id)}::uuid[])
          and status in ('active', 'superseded', 'pending_review')
      )
      update field_assertions a set status = 'retracted',
        reviewed_by = ${tx.json(OPERATOR)}, reviewed_at = clock_timestamp()
      from target t where a.id = t.id
      returning a.record_id, a.field_id, t.status`;
    await releaseAndRecompute(tx, context, [record], removed);
    return claims.map(({ kind, value }) => ({ kind, value }));
  });
  return { workspace: workspace.slug, record: input.record, released };
}
