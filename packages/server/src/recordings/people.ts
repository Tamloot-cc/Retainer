import { RECORDER_PEOPLE_LIMIT, type RecorderPerson } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { labelPrefixQuery } from '../records/search-sql.js';
import type { CompiledSchema } from '../schema/compiled.js';
import { type NotesSettingsRow, personMapping } from './notes-settings.js';

/** `like` wildcards in what was typed match only themselves. */
const literal = (text: string) => text.replace(/[\\%_]/g, (char) => `\\${char}`);

/**
 * The people a recorder can add to a meeting (companion-app.md §6.2), by
 * their name (the record's label) or the start of an email. These are the
 * records of the person type the recording settings map (recording-notes.md);
 * without that mapping, any record with a unique email, which is what a
 * participant's address matches. Only the label, one email and the ID leave,
 * and no other field can make a record match. Private records stay hidden by
 * row security.
 */
export async function searchPeople(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  settings: NotesSettingsRow,
  query: string,
): Promise<RecorderPerson[]> {
  const mapped = personMapping(settings, schema);
  const types = mapped ? [mapped.typeId] : schema.entityTypeIds;
  if (types.length === 0) return [];
  const emailField = mapped?.email ?? null;
  const name = labelPrefixQuery(tx, query);
  const address = `${literal(query.trim().toLowerCase())}%`;
  const claims = tx`select i.value from record_identifiers i
    where i.workspace_id=r.workspace_id and i.record_id=r.id and i.kind='email' and i.is_claim
      and (${emailField}::uuid is null or i.field_id=${emailField})`;
  // Each branch is found on its own index: names on the records' search
  // index, addresses on the workspace's email identifiers.
  const rows = await tx<{ id: string; label: string | null; email: string | null }[]>`
    with hits as (
      select r.id from records r
      where r.workspace_id=${workspaceId} and r.object_type_id=any(${types}::uuid[])
        and r.search @@ ${name}
      union
      select i.record_id from record_identifiers i
      where i.workspace_id=${workspaceId} and i.kind='email' and i.value like ${address}
        and i.is_claim and (${emailField}::uuid is null or i.field_id=${emailField})
    )
    select r.id, r.label,
      (${claims} order by (i.value like ${address}) desc, i.created_at, i.value limit 1) as email
    from hits h join records r on r.id=h.id and r.workspace_id=${workspaceId}
    where r.deleted_at is null and r.merged_into_id is null
      and r.object_type_id=any(${types}::uuid[])
      and (${!!mapped} or exists(${claims}))
    order by (r.search @@ ${name}) desc, ts_rank_cd(r.search, ${name}) desc,
      lower(r.label) nulls last, r.id
    limit ${RECORDER_PEOPLE_LIMIT}`;
  return rows.map((row) => ({ id: row.id, name: row.label, email: row.email }));
}
