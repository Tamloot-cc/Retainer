import type { PageRecord, RecordReference } from '@retainer/shared';
import { followMerges, MAX_MERGE_HOPS } from '../records/participant-matches.js';
import { references } from '../records/references.js';
import { resolveRecordId } from '../records/write.js';
import type { PagesScope } from './access.js';

/** Each record a link was made for, where it is now and with its current label. */
export async function pageRecords(
  { tx, caller, schema }: PagesScope,
  recordIds: readonly (string | null)[],
): Promise<(recordId: string | null) => PageRecord | null> {
  const ids = [...new Set(recordIds.filter((id) => id !== null))];
  const merged = await followMerges(tx, caller.workspaceId, ids);
  const current = new Map(merged.map((record) => [record.start_id, record.id]));
  const labels: Record<string, RecordReference> = await references(tx, schema, [
    ...new Set(current.values()),
  ]);
  return (id) => (id === null ? null : { id, record: labels[current.get(id) ?? ''] ?? null });
}

/** A record's ID and those merged into it: every ID its links may have been made with. */
export async function mergedIds({ tx, caller }: PagesScope, id: string): Promise<string[]> {
  const survivor = await resolveRecordId(tx, caller.workspaceId, id);
  const rows = await tx<{ id: string }[]>`
    with recursive merged (id, hops) as (
      select ${survivor}::uuid, 0
      union all
      select r.id, m.hops + 1 from merged m join records r on r.merged_into_id = m.id
      where m.hops < ${MAX_MERGE_HOPS})
    select id from merged`;
  return rows.map((row) => row.id);
}
