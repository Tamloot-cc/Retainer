import type { PageRecord, RecordReference } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { MAX_MERGE_HOPS } from '../records/participant-matches.js';
import { references } from '../records/references.js';
import { resolveRecordId } from '../records/write.js';
import type { CompiledSchema } from '../schema/compiled.js';
import type { PagesScope } from './access.js';

type LinkRecordRow = {
  link_id: string;
  record_id: string;
  parameter: string | null;
  is_recipient: boolean;
};

/** Where merged records live now, by the ID they were issued with. */
async function survivors(tx: Tx, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await tx<{ start: string; id: string }[]>`
    with recursive chain (start, id, merged_into_id, hops) as (
      select id, id, merged_into_id, 0 from records where id = any(${ids}::uuid[])
      union all
      select c.start, r.id, r.merged_into_id, c.hops + 1
      from chain c join records r on r.id = c.merged_into_id where c.hops < ${MAX_MERGE_HOPS})
    select start, id from chain where merged_into_id is null`;
  return new Map(rows.map((row) => [row.start, row.id]));
}

export type LinkRecords = { recipient: PageRecord | null; context: PageRecord[] };

/** Each link's recipient and context, with the records' current labels. */
export async function linkRecords(
  tx: Tx,
  schema: CompiledSchema,
  linkIds: string[],
): Promise<(linkId: string) => LinkRecords> {
  const rows = linkIds.length
    ? await tx<LinkRecordRow[]>`
        select link_id, record_id, parameter, is_recipient from page_link_records
        where link_id = any(${linkIds}::uuid[]) order by link_id, position`
    : [];
  const current = await survivors(tx, [...new Set(rows.map((row) => row.record_id))]);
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
