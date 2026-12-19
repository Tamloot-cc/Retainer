import { z } from 'zod';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { recheckBrowserWrite } from '../memory/profiles.js';
import { MergeRaceError, mergeRecords } from '../records/merge.js';
import { findLiveRecord } from '../records/read.js';
import { withRead, withWrite } from '../records/service.js';

export const mergeInput = z.strictObject({
  kind: z.literal('merge'),
  recordId: z.uuid(),
  mergedId: z.uuid(),
});
export const recordActionInput = mergeInput;
export const confirmRecordInput = mergeInput.extend({
  keptUpdatedAt: z.iso.datetime(),
  mergedUpdatedAt: z.iso.datetime(),
});

export async function previewRecordAction(
  sql: Sql,
  caller: Caller,
  input: z.infer<typeof recordActionInput>,
  publicOrigin?: string,
) {
  if (caller.run || caller.installation || caller.agent?.task)
    throw forbidden('This connection cannot prepare a record action');
  return withRead(sql, caller, async (tx, schema) => {
    const record = await findLiveRecord(tx, caller.workspaceId, schema, input.recordId);
    if (record.id !== input.recordId.toLowerCase())
      throw new AppError(
        409,
        'record_changed',
        'The record was merged. Review the current record first.',
      );
    const current = { id: record.id, label: record.label, updatedAt: record.updated_at };
    const basePath = `/app${caller.staff ? '/staff' : ''}/record-actions/${caller.workspaceId}/${record.id}`;
    const link = (previewPath: string) => ({
      previewPath,
      ...(publicOrigin ? { previewUrl: new URL(previewPath, publicOrigin).href } : {}),
    });
    const merged = await findLiveRecord(tx, caller.workspaceId, schema, input.mergedId);
    const object = schema.objectsById.get(record.object_type_id);
    if (
      merged.id === record.id ||
      merged.id !== input.mergedId.toLowerCase() ||
      merged.object_type_id !== record.object_type_id ||
      object?.isEvent ||
      object?.state.class === 'calendar'
    )
      throw new AppError(
        422,
        'invalid_merge',
        'Choose two different live records of the same mergeable object.',
      );
    const [impact] = await tx<{ relations: number; events: number; facts: number }[]>`
      select
        (select count(distinct source_record_id)::int from record_links where target_record_id=${merged.id}) as relations,
        (select count(distinct event_id)::int from event_links where record_id=${merged.id}) as events,
        (select count(*)::int from facts where record_id=${merged.id} and deleted_at is null) as facts`;
    return {
      kind: input.kind,
      record: current,
      merged: { id: merged.id, label: merged.label, updatedAt: merged.updated_at },
      impact: impact ?? { relations: 0, events: 0, facts: 0 },
      ...link(`${basePath}/merge/${merged.id}`),
    };
  });
}

export function confirmRecordAction(
  sql: Sql,
  caller: Caller,
  input: z.infer<typeof confirmRecordInput>,
  browser: boolean,
) {
  if (!browser || caller.actor.type !== 'user' || (!caller.userId && !caller.apiKey))
    throw notFound('record action');
  const exact = { ...input, recordId: input.recordId.toLowerCase() };
  return withWrite(sql, caller, async (tx, context) => {
    const result = await mergeRecords(
      tx,
      context,
      exact.recordId,
      { recordId: input.mergedId.toLowerCase() },
      undefined,
      input,
    );
    await recheckBrowserWrite(tx, caller);
    return result;
  }).catch((error: unknown) => {
    if (error instanceof MergeRaceError)
      throw new AppError(409, 'record_changed', 'The records changed. Refresh the merge preview.');
    throw error;
  });
}
