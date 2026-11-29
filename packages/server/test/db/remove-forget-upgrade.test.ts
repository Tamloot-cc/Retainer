import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { expect, inject, it } from 'vitest';
import { runMigrations } from '../../src/db/migrate.js';
import { databaseUrl } from '../helpers/db.js';

// Removing `forget`, PR 2 (docs/specs/remove-forget.md §7): a database
// populated with every kind of row `forget` left behind upgrades cleanly.

const MIGRATIONS = fileURLToPath(new URL('../../drizzle', import.meta.url));
const LAST_BEFORE_REMOVAL = '0168_routine_version_flow';

async function migrationsBefore(tag: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'retainer-migrations-'));
  await cp(MIGRATIONS, dir, { recursive: true });
  const journalPath = join(dir, 'meta', '_journal.json');
  const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
    entries: { idx: number; tag: string }[];
  };
  const last = journal.entries.findIndex((entry) => entry.tag === tag);
  journal.entries = journal.entries.slice(0, last + 1);
  await writeFile(journalPath, JSON.stringify(journal));
  return dir;
}

it('rewrites what forget left behind and removes its tables, values and privileges', async () => {
  const adminUrl = inject('adminDatabaseUrl');
  const name = `retainer_test_upgrade_${Math.random().toString(16).slice(2, 10)}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: false });
  await admin.unsafe(`create database "${name}"`);
  const folder = await migrationsBefore(LAST_BEFORE_REMOVAL);
  const url = databaseUrl(adminUrl, name);
  const sql = postgres(url, { max: 1, onnotice: false });
  try {
    for (const extension of ['pg_trgm', 'btree_gin', 'unaccent']) {
      await sql.unsafe(`create extension if not exists ${extension}`);
    }
    await migrate(drizzle(sql), { migrationsFolder: folder });

    const ws = randomUUID(),
      objectType = randomUUID(),
      event = randomUUID(),
      account = randomUUID(),
      erased = randomUUID(),
      live = randomUUID(),
      installation = randomUUID(),
      citingJob = randomUUID(),
      forgetJob = randomUUID(),
      file = randomUUID(),
      erasedRun = randomUUID(),
      stoppedRun = randomUUID();
    const actor = JSON.stringify({ type: 'user', id: 'admin' });
    // Seeded as `forget` and its tests left them. Replica mode skips foreign
    // keys and triggers, so each row needs only what this upgrade reads.
    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`insert into routine_runs (id, workspace_id, mode, trigger_kind, status, code)
        values (${erasedRun}, ${ws}, 'dry', 'preview', 'erased', 'run_erased'),
               (${stoppedRun}, ${ws}, 'dry', 'preview', 'stopped', 'routine_paused')`;
      await tx`insert into record_changes (workspace_id, position, record_id, object_type_id, operation, field_keys)
        values (${ws}, 1, ${randomUUID()}, ${objectType}, 'forget', '[]'::jsonb),
               (${ws}, 2, ${randomUUID()}, ${objectType}, 'create', '[]'::jsonb)`;
      await tx`insert into event_records (workspace_id, record_id, occurred_at, channel, external_id)
        values (${ws}, ${event}, now(), 'zoom', 'call-1')`;
      await tx`insert into event_links (workspace_id, event_id, position, handle, unmatched_reason, link)
        values (${ws}, ${event}, 0, null, 'suppressed', 'participant'),
               (${ws}, ${event}, 1, 'kept@example.com', 'no_match', 'participant')`;
      await tx`insert into source_items (id, workspace_id, account_id, external_id, state)
        values (${erased}, ${ws}, ${account}, null, 'erased'),
               (${live}, ${ws}, ${account}, 'note-live', 'live')`;
      for (const item of [erased, live])
        await tx`insert into source_receipts (workspace_id, item_id, key, content_digest, response)
          values (${ws}, ${item}, ${randomUUID()}, 'd', '{}'::jsonb)`;
      await tx`insert into source_revisions (workspace_id, item_id, event_id, content_digest)
        values (${ws}, ${erased}, ${event}, 'd')`;
      await tx`insert into source_tasks (workspace_id, installation_id, account_id, external_id, item_id,
          record_id, source_event_id)
        values (${ws}, ${installation}, ${account}, 'task-1', ${erased}, ${randomUUID()}, ${event})`;
      await tx`insert into webhook_receipts (workspace_id, binding_id, delivery_hash, body_digest,
          source_item_id, job_id)
        values (${ws}, ${randomUUID()}, 'h', 'd', ${erased}, ${citingJob})`;
      await tx`insert into source_participants (workspace_id, item_id, email)
        values (${ws}, ${live}, 'staged@example.com')`;
      const job = (id: string, source: string | null, snapshot: object | null) =>
        tx`insert into extension_jobs
          (id, workspace_id, installation_id, generation, release_digest, function_id, input, input_hash,
            dedupe_key, source_item_id, change_snapshot)
          values (${id}, ${ws}, ${installation}, 1, ${'d'.repeat(64)}, ${randomUUID()}, '{}'::jsonb, 'h',
            ${randomUUID()}, ${source}, ${snapshot ? JSON.stringify(snapshot) : null}::jsonb)`;
      await job(citingJob, erased, null);
      await job(forgetJob, live, { operation: 'forget', record_id: randomUUID() });
      await tx`insert into files (id, workspace_id, object_key, metadata, bytes, created_by, request_key,
          request_hash, source_item_id)
        values (${file}, ${ws}, ${randomUUID()}, '{}'::jsonb, 1, ${actor}::jsonb, ${randomUUID()}, 'h', ${erased})`;
      await tx`insert into suppressions (workspace_id, kind, hmac) values (${ws}, 'email', 'x')`;
      await tx`insert into event_identity_tombstones (workspace_id, key_id, hmac) values (${ws}, 'k', 'x')`;
      await tx`insert into deletion_audit_log (workspace_id, actor_type, actor_id, counts)
        values (${ws}, 'user', 'admin', '{}'::jsonb)`;
    });

    await runMigrations(url);

    expect(await sql`select status, code from routine_runs where id=${erasedRun}`).toEqual([
      { status: 'stopped', code: 'run_erased' },
    ]);
    expect(await sql`select status from routine_runs where id=${stoppedRun}`).toEqual([
      { status: 'stopped' },
    ]);
    expect(await sql`select position, operation from record_changes order by position`).toEqual([
      { position: '1', operation: 'delete' },
      { position: '2', operation: 'create' },
    ]);
    expect(
      await sql`select id, source_item_id, change_snapshot->>'operation' as operation
        from extension_jobs order by id`,
    ).toEqual(
      [
        { id: citingJob, source_item_id: null, operation: null },
        { id: forgetJob, source_item_id: live, operation: 'delete' },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    );
    expect(await sql`select source_item_id from files where id=${file}`).toEqual([
      { source_item_id: null },
    ]);
    expect(await sql`select unmatched_reason from event_links`).toEqual([
      { unmatched_reason: 'no_match' },
    ]);
    expect(await sql`select id from source_items`).toEqual([{ id: live }]);
    expect(await sql`select item_id from source_receipts`).toEqual([{ item_id: live }]);
    for (const table of ['source_revisions', 'source_tasks', 'webhook_receipts'])
      expect(await sql`select 1 from ${sql(table)}`).toHaveLength(0);
    // The file keeps its row and its stored object: nothing is queued for deletion.
    expect(await sql`select state from files where id=${file}`).toEqual([{ state: 'pending' }]);
    expect(await sql`select 1 from file_deletions`).toHaveLength(0);

    // The schema: tables, check values and the erased identity rule are gone.
    for (const table of [
      'suppressions',
      'event_identity_tombstones',
      'deletion_audit_log',
      'source_participants',
    ])
      expect(await sql`select to_regclass(${table}) as t`).toEqual([{ t: null }]);
    await expect(
      sql`update routine_runs set status='erased' where id=${stoppedRun}`,
    ).rejects.toThrow(/routine_runs_status/);
    await expect(sql`update record_changes set operation='forget'`).rejects.toThrow(
      /record_changes_operation/,
    );
    await expect(sql`update event_links set unmatched_reason='suppressed'`).rejects.toThrow(
      /event_links_unmatched_reason/,
    );
    await expect(sql`update source_items set state='erased'`).rejects.toThrow(/source_items_state/);
    await expect(sql`update source_items set external_id=null`).rejects.toThrow(/null/);

    // The privileges: no function, no policy exception, no grants, no deletes of comments.
    expect(
      await sql`select 1 from pg_proc where proname='retainer_erase_private_derivatives'`,
    ).toHaveLength(0);
    expect(
      await sql`select tablename from pg_policies
        where qual ilike '%retainer_erasure%' or with_check ilike '%retainer_erasure%'`,
    ).toEqual([]);
    expect(
      await sql`select d.classid::regclass::text from pg_shdepend d
        join pg_roles r on r.oid = d.refobjid
        where r.rolname = 'retainer_erasure'
          and d.dbid = (select oid from pg_database where datname = current_database())`,
    ).toEqual([]);
    expect(
      await sql`select has_table_privilege('retainer_app', 'comments', 'DELETE') as allowed`,
    ).toEqual([{ allowed: false }]);
    expect(
      await sql`select has_table_privilege('retainer_app', 'comments', 'UPDATE') as allowed`,
    ).toEqual([{ allowed: true }]);

    // An event's channel and external ID can no longer be cleared.
    for (const column of ['channel', 'external_id'])
      await expect(
        sql`update event_records set ${sql(column)} = null where record_id=${event}`,
      ).rejects.toThrow(/immutable/);
  } finally {
    await sql.end();
    await rm(folder, { recursive: true, force: true });
    await admin.unsafe(`drop database if exists "${name}" with (force)`);
  }
});
