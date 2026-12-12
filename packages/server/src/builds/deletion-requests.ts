import type { Actor, DeletionRequestDetail, DeletionRequestStatus } from '@retainer/shared';
import { z } from 'zod';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import type { Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { retractEventClaims } from '../memory/events.js';
import { lockLinkedInThreadsOf } from '../memory/linkedin-threads.js';
import { recheckBrowserWrite } from '../memory/profiles.js';
import { references } from '../records/references.js';
import { deletionCounts, eventsAmong, withRead, withWrite } from '../records/service.js';
import {
  deletionPlan,
  lockRecordsForUpdate,
  markDeleted,
  refuseOwnedRecordChange,
} from '../records/write.js';
import type { CompiledSchema } from '../schema/compiled.js';

export const deletionRequestInput = z.strictObject({
  recordIds: z.array(z.uuid().toLowerCase()).min(1).max(200),
  reason: z.string().trim().min(1).max(1000),
});
export const approveDeletionInput = z.strictObject({
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
});

type RequestRow = {
  id: string;
  record_ids: string[];
  reason: string;
  fingerprint: string;
  status: DeletionRequestStatus;
  requested_by: Actor;
  created_at: Date;
};

/** The requested records still live, what goes with them, and a hash of exactly that. */
async function impactOf(tx: Tx, workspaceId: string, schema: CompiledSchema, recordIds: string[]) {
  const live = await references(tx, schema, recordIds);
  const plan = await deletionPlan(
    tx,
    workspaceId,
    schema,
    recordIds.filter((id) => live[id]),
  );
  // One statement reads what the person sees and its revision, so a concurrent
  // rename can't pair an old label with a new fingerprint.
  const rows = await tx<{ id: string; label: string | null; revision: string }[]>`
    select id, label, extract(epoch from updated_at)::text as revision from records
    where id = any(${plan}::uuid[]) order by id`;
  const labels = new Map(rows.map(({ id, label }) => [id, label]));
  return {
    records: recordIds.flatMap((id) => {
      const record = live[id];
      return record ? [{ ...record, label: labels.get(id) ?? null }] : [];
    }),
    plan,
    related: await deletionCounts(
      tx,
      schema,
      plan.filter((id) => !live[id]),
    ),
    fingerprint: requestHash(rows.map(({ id, revision }) => [id, revision])),
  };
}

async function detail(
  tx: Tx,
  caller: Caller,
  schema: CompiledSchema,
  row: RequestRow,
): Promise<DeletionRequestDetail> {
  const { records, related, fingerprint } = await impactOf(
    tx,
    caller.workspaceId,
    schema,
    row.record_ids,
  );
  return {
    id: row.id,
    status: row.status,
    records,
    related,
    reason: row.reason,
    requestedBy: row.requested_by,
    createdAt: row.created_at.toISOString(),
    fingerprint,
    changed: fingerprint !== row.fingerprint,
  };
}

/** Files a request for a person to decide. It changes no record, so read access is enough. */
export function requestDeletion(
  sql: Sql,
  caller: Caller,
  input: z.infer<typeof deletionRequestInput>,
  publicOrigin?: string,
) {
  if (caller.run || caller.installation || caller.routine || caller.agent?.task)
    throw forbidden('This connection cannot request a deletion');
  return withRead(sql, caller, async (tx, schema) => {
    const recordIds = [...new Set(input.recordIds)];
    const { records, fingerprint } = await impactOf(tx, caller.workspaceId, schema, recordIds);
    if (records.length !== recordIds.length) {
      const live = new Set(records.map(({ id }) => id));
      throw notFound('record', { ids: recordIds.filter((id) => !live.has(id)) });
    }
    const [row] = await tx<RequestRow[]>`
      insert into deletion_requests (workspace_id, record_ids, reason, fingerprint, requested_by)
      values (${caller.workspaceId}, ${recordIds}::uuid[], ${input.reason}, ${fingerprint},
        ${tx.json(caller.actor)})
      returning *`;
    if (!row) throw new Error('the deletion request was not saved');
    const reviewPath = `/app${caller.staff ? '/staff' : ''}/deletion-requests/${caller.workspaceId}/${row.id}`;
    return {
      ...(await detail(tx, caller, schema, row)),
      reviewPath,
      ...(publicOrigin ? { reviewUrl: new URL(reviewPath, publicOrigin).href } : {}),
    };
  });
}

export function deletionRequest(sql: Sql, caller: Caller, id: string) {
  return withRead(sql, caller, async (tx, schema) => {
    const [row] = await tx<RequestRow[]>`select * from deletion_requests where id = ${id}`;
    if (!row) throw notFound('deletion request');
    return detail(tx, caller, schema, row);
  });
}

/**
 * A person's decision on the whole request. Approving deletes every record or
 * none, and only if what would be deleted is still what the person saw.
 */
export function decideDeletion(
  sql: Sql,
  caller: Caller,
  id: string,
  decision: { status: 'approved'; fingerprint: string } | { status: 'declined' },
  browser: boolean,
) {
  if (!browser || caller.actor.type !== 'user' || (!caller.userId && !caller.apiKey))
    throw notFound('deletion request');
  return withWrite(sql, caller, async (tx, context) => {
    const [row] = await tx<RequestRow[]>`
      select * from deletion_requests where id = ${id} for update`;
    if (!row) throw notFound('deletion request');
    if (row.status !== 'pending')
      throw new AppError(409, 'not_pending', `This request was already ${row.status}.`);
    let deletedRecordIds: string[] = [];
    if (decision.status === 'approved') {
      const impact = () => impactOf(tx, context.workspaceId, context.schema, row.record_ids);
      await lockLinkedInThreadsOf(tx, context.workspaceId, (await impact()).plan);
      const reviewed = await impact();
      const locked = await lockRecordsForUpdate(tx, context.workspaceId, reviewed.plan);
      // Checked again under the locks: nothing can join or leave the set from here on.
      for (const { fingerprint } of [reviewed, await impact()])
        if (fingerprint !== decision.fingerprint)
          throw new AppError(
            409,
            'record_changed',
            'The records changed since you opened this request. Look at them again before approving.',
          );
      await refuseOwnedRecordChange(tx, context, locked, 'delete');
      // The whole set goes at once. Deleting record by record would plan each
      // one again, and retracting an event's claims can change what cascades.
      deletedRecordIds = await markDeleted(tx, context, reviewed.plan);
      const events = await eventsAmong(tx, context.schema, deletedRecordIds);
      if (events.length) await retractEventClaims(tx, context, events);
    }
    await tx`
      update deletion_requests set status = ${decision.status},
        decided_by = ${tx.json(context.actor)}, decided_at = clock_timestamp()
      where id = ${id}`;
    await recheckBrowserWrite(tx, caller);
    return { id, status: decision.status, deletedRecordIds };
  });
}
