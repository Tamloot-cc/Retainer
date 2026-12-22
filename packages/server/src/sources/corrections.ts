import type { Actor, SourceEventCorrection, SourceEventCorrectionResult } from '@retainer/shared';
import { type Caller, canApproveDestructive } from '../caller.js';
import { recheckCliDecisionWrite } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import type { Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { recheckBrowserWrite } from '../memory/profiles.js';
import { withWrite } from '../records/service.js';
import { normalizeFieldValue } from '../records/values.js';
import {
  lockRecord,
  objectOf,
  type RemovedClaim,
  releaseAndRecompute,
  type WriteContext,
  writeFields,
} from '../records/write.js';
import { eventText } from '../schema/compiled.js';
import type { FieldState } from '../schema/types.js';
import { trustConnection } from '../trust.js';

const roles = ['title', 'summary'] as const;

async function lockSyncedEvent(tx: Tx, context: WriteContext, eventId: string) {
  const record = await lockRecord(tx, context.workspaceId, eventId);
  const object = objectOf(context.schema, record);
  const core = object.core;
  if (!core) throw notFound('synced event', { eventId });
  return { record, object, core };
}

/** A managed event's original assertions are initial. Its only non-initial
 * text assertions are workspace admin corrections. */
export async function correctSourceEvent(
  sql: Sql,
  caller: Caller,
  eventId: string,
  input: SourceEventCorrection,
): Promise<SourceEventCorrectionResult> {
  if (
    caller.staff ||
    (!canApproveDestructive(caller.actor, caller.scopes) && !trustConnection(caller))
  )
    throw forbidden('A workspace admin must apply the correction');
  return withWrite(
    sql,
    caller,
    async (tx, context) => {
      const [item] = await tx<{ id: string }[]>`
      select i.id from source_items i join source_revisions r on r.item_id = i.id
      where i.workspace_id = ${context.workspaceId} and r.event_id = ${eventId}
      for update of i`;
      if (!item) throw notFound('synced event', { eventId });
      // Sync takes the same item lock first. Read the current revision after
      // acquiring it, since a sync could have committed while we waited.
      const [current] = await tx<{ event_id: string }[]>`
      select event_id from source_revisions
      where workspace_id = ${context.workspaceId} and item_id = ${item.id} and is_current`;
      if (current?.event_id !== eventId.toLowerCase())
        throw new AppError(
          409,
          'source_superseded',
          'Correct the current revision of this synced event.',
          {
            currentEventId: current?.event_id,
          },
        );

      const { record, object, core } = await lockSyncedEvent(tx, context, current.event_id);
      if (caller.cli) await recheckCliDecisionWrite(tx, caller.workspaceId, caller.cli, 'admin');
      else if (caller.actor.type === 'user') await recheckBrowserWrite(tx, caller, 'admin');

      const initial = await tx<{ field_id: string; value: unknown }[]>`
        select field_id, value from field_assertions where record_id = ${record.id} and is_initial
          and field_id in (${core.title.id as string}, ${core.summary.id as string})`;
      const writes = new Map<FieldState, unknown>();
      const cleared: string[] = [];
      for (const role of roles) {
        const value = input[role];
        if (value === undefined) continue;
        const field = core[role];
        const fieldId = field.id as string;
        const normalized = value === null ? null : normalizeFieldValue(field, value);
        if (
          normalized === null ||
          normalized === initial.find((row) => row.field_id === fieldId)?.value
        ) {
          cleared.push(fieldId);
        } else if (record.data[field.key] !== normalized) {
          writes.set(field, normalized);
        }
      }
      if (cleared.length) {
        const removed = await tx<RemovedClaim[]>`
          update field_assertions a set status = 'retracted',
            reviewed_by = ${tx.json(context.actor)}, reviewed_at = clock_timestamp()
          from (select id, status from field_assertions
            where record_id = ${record.id} and field_id = any(${cleared}::uuid[]) and not is_initial
              and status in ('active', 'superseded')) old
          where a.id = old.id
          returning a.record_id, a.field_id, old.status`;
        await releaseAndRecompute(tx, context, [record], removed);
      }
      if (writes.size)
        await writeFields(tx, context, object, record, writes, {
          sourceCorrection: true,
          sourceRecordId: record.id,
        });

      return { eventId: record.id, sourceItemId: item.id, ...eventText(object, record.data) };
    },
    { asPerson: false, decision: { role: 'admin', what: 'correct a synced event' } },
  );
}

/** Carry the current corrections forward under the source-item lock. Each
 * revision keeps its own provider assertions and the actor of each correction. */
export async function carrySourceEventCorrections(
  tx: Tx,
  context: WriteContext,
  previous: string,
  next: string,
) {
  const corrections = await tx<
    { role: (typeof roles)[number]; value: string; actor: Actor; observed_at: Date }[]
  >`
    select f.core_role as role, a.value, a.actor, a.observed_at
    from field_assertions a join fields f on f.id = a.field_id
    where a.record_id = ${previous} and not a.is_initial and a.status = 'active'
      and f.core_role in ('title', 'summary')`;
  if (!corrections.length) return;
  const { record, object, core } = await lockSyncedEvent(tx, context, next);
  for (const correction of corrections) {
    await writeFields(
      tx,
      { ...context, actor: correction.actor },
      object,
      record,
      new Map([[core[correction.role], correction.value]]),
      {
        sourceCorrection: true,
        sourceRecordId: record.id,
        observedAt: correction.observed_at,
      },
    );
  }
}
