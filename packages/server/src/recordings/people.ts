import { normalizeEmail, type RecorderPerson, type WorkspaceBindingsInput } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { likeLiteral } from '../records/query.js';
import { labelPrefixQuery } from '../records/search-sql.js';

/** The most people one search returns (companion-app.md §9.1). */
const LIMIT = 10;

/** Find people by their record label or an email in the workspace's contact binding. */
export async function searchPeople(
  tx: Tx,
  workspaceId: string,
  bindings: WorkspaceBindingsInput | null,
  query: string,
): Promise<RecorderPerson[]> {
  if (!bindings) return [];
  const contact = bindings.contact;
  const name = labelPrefixQuery(tx, query);
  const address = `${likeLiteral(normalizeEmail(query))}%`;
  const email = tx`i.kind='email' and i.is_claim and i.field_id=${contact.emails}`;
  const claims = tx`select i.value from record_identifiers i
    where i.workspace_id=r.workspace_id and i.record_id=r.id and ${email}`;
  // Each branch is found on its own index: names on the records' search
  // index, addresses on the workspace's email identifiers.
  return tx<RecorderPerson[]>`
    with hits as (
      select r.id from records r
      where r.workspace_id=${workspaceId} and r.object_type_id=${contact.object}
        and r.search @@ ${name}
      union
      select i.record_id from record_identifiers i
      where i.workspace_id=${workspaceId} and i.value like ${address} and ${email}
    )
    select r.id, r.label as name,
      (${claims} order by (i.value like ${address}) desc, i.created_at, i.value limit 1) as email
    from hits h join records r on r.id=h.id and r.workspace_id=${workspaceId}
    where r.deleted_at is null and r.merged_into_id is null
      and r.object_type_id=${contact.object}
    order by (r.search @@ ${name}) desc, ts_rank_cd(r.search, ${name}) desc,
      lower(r.label) nulls last, r.id
    limit ${LIMIT}`;
}
