import { normalizeEmail, type RecorderPerson } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { likeLiteral } from '../records/query.js';
import { labelPrefixQuery } from '../records/search-sql.js';
import type { CompiledSchema } from '../schema/compiled.js';
import { type NotesSettingsRow, personMapping } from './notes-settings.js';

/** The most people one search returns (companion-app.md §9.1). */
const LIMIT = 10;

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
  const name = labelPrefixQuery(tx, query);
  const address = `${likeLiteral(normalizeEmail(query))}%`;
  // A person's addresses: the mapped email field's, or any unique email.
  const email = tx`i.kind='email' and i.is_claim ${mapped ? tx`and i.field_id=${mapped.email}` : tx``}`;
  const claims = tx`select i.value from record_identifiers i
    where i.workspace_id=r.workspace_id and i.record_id=r.id and ${email}`;
  // Each branch is found on its own index: names on the records' search
  // index, addresses on the workspace's email identifiers.
  return tx<RecorderPerson[]>`
    with hits as (
      select r.id from records r
      where r.workspace_id=${workspaceId} and r.object_type_id=any(${types}::uuid[])
        and r.search @@ ${name} ${mapped ? tx`` : tx`and exists(${claims})`}
      union
      select i.record_id from record_identifiers i
      where i.workspace_id=${workspaceId} and i.value like ${address} and ${email}
    )
    select r.id, r.label as name,
      (${claims} order by (i.value like ${address}) desc, i.created_at, i.value limit 1) as email
    from hits h join records r on r.id=h.id and r.workspace_id=${workspaceId}
    where r.deleted_at is null and r.merged_into_id is null
      and r.object_type_id=any(${types}::uuid[])
    order by (r.search @@ ${name}) desc, ts_rank_cd(r.search, ${name}) desc,
      lower(r.label) nulls last, r.id
    limit ${LIMIT}`;
}
