import { LINKEDIN_OPAQUE_ID } from '@retainer/shared';
import type { Sql } from '../db/client.js';
import { lockSchemaShared, type Tx } from '../db/tx.js';
import { getSchema } from '../schema/compiled.js';
import { identifiersFor } from './derive.js';

/** Session advisory lock: one process rederives at a time. */
const REBUILD_LOCK = 0x52544e08;

/**
 * The value an opaque member ID took when every profile slug was
 * lowercased. The pattern has only literal letters and ranges, so its
 * lowercase source matches exactly the lowercase forms of opaque IDs.
 */
const LOWERCASED_OPAQUE_ID = LINKEDIN_OPAQUE_ID.source.toLowerCase();

/**
 * Rederives the `linkedin` identifiers that may have lost their case
 * (companion-linkedin-sync.md §2). Opaque member IDs used to be lowercased
 * whole; they now keep their case, so each candidate field's `linkedin`
 * rows become what `identifiersFor` derives from the stored links. A field
 * whose stored link no longer shows the case derives the lowercase value
 * again and is left as it is: case is never guessed.
 *
 * Runs on every boot and in the hosted migrate command, as the migration
 * role, like `rebuildSearchText`. Once repaired, only rows whose derived
 * value really is lowercase remain candidates, and they write nothing. A
 * process that finds another one rederiving returns at once. Each
 * workspace is one transaction that takes the schema lock, then its
 * records' row locks, as writers do. `sql` must have `max: 1`, so the
 * session lock and the transactions share one connection. Returns how
 * many fields it rewrote.
 */
export async function rebuildLinkedInIdentifiers(sql: Sql): Promise<number> {
  const [lock] = await sql<{ locked: boolean }[]>`
    select pg_try_advisory_lock(${REBUILD_LOCK}) as locked`;
  if (!lock?.locked) return 0;
  try {
    const workspaces = await sql<{ workspace_id: string }[]>`
      select distinct workspace_id from record_identifiers
      where kind = 'linkedin' and value ~ ${LOWERCASED_OPAQUE_ID}`;
    let rewritten = 0;
    for (const { workspace_id: workspaceId } of workspaces) {
      rewritten += (await sql.begin((tx) => rederive(tx as unknown as Tx, workspaceId))) as number;
    }
    return rewritten;
  } finally {
    await sql`select pg_advisory_unlock(${REBUILD_LOCK})`;
  }
}

async function rederive(tx: Tx, workspaceId: string): Promise<number> {
  await lockSchemaShared(tx, workspaceId);
  const records = await tx<{ id: string; data: Record<string, unknown> }[]>`
    select id, data from records
    where workspace_id = ${workspaceId} and id in (
      select record_id from record_identifiers
      where workspace_id = ${workspaceId} and kind = 'linkedin' and value ~ ${LOWERCASED_OPAQUE_ID})
    order by id for update`;
  // Read under the row locks, so no write lands between this and the rewrite.
  const fields = await tx<{ record_id: string; field_id: string; stored: string[] }[]>`
    select record_id, field_id, array_agg(value) as stored from record_identifiers
    where workspace_id = ${workspaceId} and kind = 'linkedin'
      and record_id = any(${records.map((r) => r.id)}::uuid[])
    group by record_id, field_id
    having bool_or(value ~ ${LOWERCASED_OPAQUE_ID})`;
  const data = new Map(records.map((r) => [r.id, r.data]));
  const schema = await getSchema(tx, workspaceId);
  let rewritten = 0;
  for (const { record_id: record, field_id: fieldId, stored } of fields) {
    const field = schema.fieldOwners.get(fieldId)?.fieldsById.get(fieldId);
    const values = data.get(record);
    if (field?.type !== 'links' || !values) continue;
    let derived: string[];
    try {
      derived = identifiersFor(field, values[field.key] ?? null)
        .filter((identifier) => identifier.kind === 'linkedin')
        .map((identifier) => identifier.value)
        .sort();
    } catch {
      // A value no write could store derives nothing; leave its rows rather than fail the boot.
      continue;
    }
    if (JSON.stringify(stored.sort()) === JSON.stringify(derived)) continue;
    await tx`delete from record_identifiers
      where record_id = ${record} and field_id = ${fieldId} and kind = 'linkedin'`;
    await tx`
      insert into record_identifiers (workspace_id, record_id, field_id, kind, value, is_claim)
      select ${workspaceId}, ${record}, ${fieldId}, 'linkedin', value, ${field.isUnique}
      from unnest(${derived}::text[]) as derived(value)`;
    rewritten += 1;
  }
  return rewritten;
}
