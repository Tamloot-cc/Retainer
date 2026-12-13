import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { expect, inject, it } from 'vitest';
import { runMigrations } from '../../src/db/migrate.js';
import { databaseUrl, migrationsFolderBefore, retryingDeadlocks } from '../helpers/db.js';

const LAST_BEFORE_REMOVAL = '0263_voice_agents_link';

it('retires legacy runs and keeps Job plans and daily model consumption', async () => {
  const adminUrl = inject('adminDatabaseUrl');
  const name = `retainer_test_upgrade_${Math.random().toString(16).slice(2, 10)}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: false });
  await admin.unsafe(`create database "${name}"`);
  const folder = await migrationsFolderBefore(LAST_BEFORE_REMOVAL);
  const url = databaseUrl(adminUrl, name);
  const sql = postgres(url, { max: 1, onnotice: false });
  try {
    for (const extension of ['pg_trgm', 'btree_gin', 'unaccent']) {
      await sql.unsafe(`create extension if not exists ${extension}`);
    }
    await retryingDeadlocks(() => migrate(drizzle(sql), { migrationsFolder: folder }));

    const ws = randomUUID(),
      plan = randomUUID();
    await sql`insert into organizations (name) values ('Default')`;
    await sql`insert into workspaces (id,slug,name,organization_id)
      values (${ws},'upgrade','Upgrade',(select id from organizations limit 1))`;
    await sql`insert into routine_runs (id, workspace_id, mode, trigger_kind, status)
      values (${randomUUID()}, ${ws}, 'dry', 'preview', 'queued')`;
    await sql`insert into routine_model_days (workspace_id, day, count) values (${ws},current_date,7)`;
    await sql`insert into job_plans (id,workspace_id,kind,created_by)
      values (${plan},${ws},'shared','{"type":"system","id":"test"}')`;
    await retryingDeadlocks(() => runMigrations(url));
    expect(await sql`select id from job_plans where workspace_id=${ws}`).toEqual([{ id: plan }]);
    expect(await sql`select count from job_model_days where workspace_id=${ws}`).toEqual([
      { count: 7 },
    ]);
    expect(
      await sql`select tablename from pg_tables where schemaname='public' and tablename like 'routine%'`,
    ).toEqual([]);
    expect(await sql`select * from retainer_agent_maintenance_due(1)`).toEqual([]);
  } finally {
    await sql.end();
    await rm(folder, { recursive: true, force: true });
    await admin.unsafe(`drop database if exists "${name}" with (force)`);
  }
});
