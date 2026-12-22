import type { PageRecord, RecordReference } from '@retainer/shared';
import { followMerges, MAX_MERGE_HOPS } from '../records/participant-matches.js';
import { references } from '../records/references.js';
import { resolveRecordId } from '../records/write.js';
import type { PagesScope } from './access.js';

type LinkRecordRow = {
  link_id: string;
  record_id: string;
  parameter: string | null;
  is_recipient: boolean;
};

export type LinkRecords = { recipient: PageRecord | null; context: PageRecord[] };

/** Each link's recipient and context, with the records' current labels. */
export async function linkRecords(
  { tx, caller, schema }: PagesScope,
  linkIds: string[],
): Promise<(linkId: string) => LinkRecords> {
  const rows = linkIds.length
    ? await tx<LinkRecordRow[]>`
        select link_id, record_id, parameter, is_recipient from page_link_records
        where link_id = any(${linkIds}::uuid[]) order by link_id, position`
    : [];
  const merged = await followMerges(tx, caller.workspaceId, [
    ...new Set(rows.map((row) => row.record_id)),
  ]);
  const current = new Map(merged.map((record) => [record.start_id, record.id]));
  const labels: Record<string, RecordReference> = await references(tx, schema, [
    ...new Set(current.values()),
  ]);
  const byLink = new Map<string, LinkRecords>();
  for (const row of rows) {
    const found = byLink.get(row.link_id) ?? { recipient: null, context: [] };
    byLink.set(row.link_id, found);
    const record: PageRecord = {
      id: row.record_id,
      ...(row.parameter ? { parameter: row.parameter } : {}),
      record: labels[current.get(row.record_id) ?? ''] ?? null,
    };
    if (row.is_recipient) found.recipient = record;
    else found.context.push(record);
  }
  return (id) => byLink.get(id) ?? { recipient: null, context: [] };
}

/** A record's ID and those merged into it: every ID its links may have been issued with. */
export async function issuedIds({ tx, caller }: PagesScope, id: string): Promise<string[]> {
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
