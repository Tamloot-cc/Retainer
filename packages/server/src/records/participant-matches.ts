import type { Tx } from '../db/tx.js';
import type { CompiledSchema } from '../schema/compiled.js';

/**
 * Merges flatten chains (4.2), so a merged ID is one hop from its survivor;
 * the limit only stops a corrupt cycle.
 */
export const MAX_MERGE_HOPS = 16;

/**
 * Follows `merged_into_id` from each ID to the surviving record (4.2) and
 * reports whether it is deleted. Unknown IDs, events, and records of hidden
 * or deleted objects are absent from the map: a handle only ever matches an
 * entity (1.3).
 */
async function canonicalRecords(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  ids: readonly string[],
  sharedOnly: boolean,
): Promise<Map<string, { id: string; deleted: boolean }>> {
  const rows = await followMerges(tx, workspaceId, ids, sharedOnly);
  const entities = new Set(schema.entityTypeIds);
  return new Map(
    rows
      .filter((r) => entities.has(r.object_type_id))
      .map((r) => [r.start_id, { id: r.id, deleted: r.deleted_at !== null }]),
  );
}

/**
 * Follows `merged_into_id` from each ID to the surviving record (4.2), with
 * its object and whether it is deleted. Unknown IDs are absent.
 */
export async function followMerges(
  tx: Tx,
  workspaceId: string,
  ids: readonly string[],
  sharedOnly = false,
): Promise<{ start_id: string; id: string; object_type_id: string; deleted_at: Date | null }[]> {
  if (ids.length === 0) return [];
  return tx<{ start_id: string; id: string; object_type_id: string; deleted_at: Date | null }[]>`
    with recursive chain (start_id, id, merged_into_id, object_type_id, deleted_at, private_to_user, hops) as (
      select r.id, r.id, r.merged_into_id, r.object_type_id, r.deleted_at, r.private_to_user, 0 from records r
      where r.workspace_id = ${workspaceId} and r.id = any(${ids as string[]}::uuid[])
      union all
      select c.start_id, r.id, r.merged_into_id, r.object_type_id, r.deleted_at, r.private_to_user, c.hops + 1
      from chain c
      join records r on r.id = c.merged_into_id and r.workspace_id = ${workspaceId}
      where c.hops < ${MAX_MERGE_HOPS}
    )
    select start_id, id, object_type_id, deleted_at from chain where merged_into_id is null and (not ${sharedOnly} or private_to_user is null)`;
}

export type EmailMatch = { live: string[]; deleted: string[] };

/**
 * The records whose unique identifiers claim each email (1.2), resolved
 * through merges and split into live and deleted. Only claims count: a
 * non-unique email never selects a record.
 */
export async function matchEmails(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  emails: readonly string[],
  sharedOnly = false,
): Promise<Map<string, EmailMatch>> {
  const matches = new Map<string, EmailMatch>();
  if (emails.length === 0) return matches;
  const claims = await tx<{ value: string; record_id: string }[]>`
    select value, record_id from record_identifiers
    where workspace_id = ${workspaceId} and kind = 'email' and is_claim
      and value = any(${emails as string[]}::text[])`;
  const canonical = await canonicalRecords(
    tx,
    workspaceId,
    schema,
    claims.map((c) => c.record_id),
    sharedOnly,
  );
  for (const claim of claims) {
    const record = canonical.get(claim.record_id);
    if (!record) continue;
    const match = matches.get(claim.value) ?? { live: [], deleted: [] };
    const list = record.deleted ? match.deleted : match.live;
    if (!list.includes(record.id)) list.push(record.id);
    matches.set(claim.value, match);
  }
  for (const match of matches.values()) {
    match.live.sort();
    match.deleted.sort();
  }
  return matches;
}
