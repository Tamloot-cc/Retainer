import type { Sql } from '../db/client.js';
import { lockSchemaShared, type Tx } from '../db/tx.js';
import { getSchema } from '../schema/compiled.js';
import { identifiersFor } from './derive.js';

/** Session advisory lock: one process rederives at a time. */
const REBUILD_LOCK = 0x52544e08;

/**
 * The value an opaque LinkedIn member ID (`/in/ACoAA…`) took when every
 * profile slug was lowercased. Such a row may have lost its case.
 */
const LOWERCASED_OPAQUE_ID = '^acoaa[a-z0-9_-]{20,}$';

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
    const candidates = await sql<{ workspace_id: string; record_id: string; field_id: string }[]>`
      select distinct workspace_id, record_id, field_id from record_identifiers
      where kind = 'linkedin' and value ~ ${LOWERCASED_OPAQUE_ID}
      order by workspace_id, record_id, field_id`;
    const byWorkspace = new Map<string, { record: string; field: string }[]>();
    for (const c of candidates) {
      const list = byWorkspace.get(c.workspace_id) ?? [];
      list.push({ record: c.record_id, field: c.field_id });
      byWorkspace.set(c.workspace_id, list);
    }
    let rewritten = 0;
    for (const [workspaceId, fields] of byWorkspace) {
      rewritten += (await sql.begin((tx) =>
        rederive(tx as unknown as Tx, workspaceId, fields),
      )) as number;
    }
    return rewritten;
  } finally {
    await sql`select pg_advisory_unlock(${REBUILD_LOCK})`;
  }
}

async function rederive(
  tx: Tx,
  workspaceId: string,
  candidates: { record: string; field: string }[],
): Promise<number> {
  await lockSchemaShared(tx, workspaceId);
  const records = await tx<{ id: string; data: Record<string, unknown> }[]>`
    select id, data from records
    where workspace_id = ${workspaceId} and id = any(${[...new Set(candidates.map((c) => c.record))]}::uuid[])
    order by id for update`;
  const data = new Map(records.map((r) => [r.id, r.data]));
  const schema = await getSchema(tx, workspaceId);
  let rewritten = 0;
  for (const { record, field: fieldId } of candidates) {
    const field = schema.fieldOwners.get(fieldId)?.fieldsById.get(fieldId);
    const values = data.get(record);
    if (field?.type !== 'links' || !values) continue;
    let derived: string[];
    try {
      derived = [
        ...new Set(
          identifiersFor(field, values[field.key] ?? null)
            .filter((identifier) => identifier.kind === 'linkedin')
            .map((identifier) => identifier.value),
        ),
      ].sort();
    } catch {
      // A value no write could store derives nothing; leave its rows rather than fail the boot.
      continue;
    }
    const stored = (
      await tx<{ value: string }[]>`
        select value from record_identifiers
        where record_id = ${record} and field_id = ${fieldId} and kind = 'linkedin'
        order by value`
    ).map((row) => row.value);
    if (JSON.stringify([...stored].sort()) === JSON.stringify(derived)) continue;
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
