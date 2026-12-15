import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { expect, inject, it } from 'vitest';
import { runMigrations } from '../../src/db/migrate.js';
import { databaseUrl, migrationsFolderBefore, retryingDeadlocks } from '../helpers/db.js';

it('removes old extension AI decisions and keeps other workspace settings', async () => {
  const adminUrl = inject('adminDatabaseUrl');
  const name = `retainer_test_upgrade_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: false });
  const url = databaseUrl(adminUrl, name);
  const sql = postgres(url, { max: 1, onnotice: false });
  const folder = await migrationsFolderBefore('0279_automation_publishing');
  try {
    await admin.unsafe(`create database "${name}"`);
    for (const extension of ['pg_trgm', 'btree_gin', 'unaccent']) {
      await sql.unsafe(`create extension if not exists ${extension}`);
    }
    await retryingDeadlocks(() => migrate(drizzle(sql), { migrationsFolder: folder }));

    const [org] = await sql`insert into organizations (name) values ('Default') returning id`;
    await sql`insert into workspaces (slug, name, organization_id, settings) values
      ('off', 'Off', ${org?.id}, '{"aiConsent":{"enabled":false},"timeZone":"Asia/Jerusalem"}'),
      ('on', 'On', ${org?.id}, '{"aiConsent":{"enabled":true},"confidenceThreshold":0.8}'),
      ('unset', 'Unset', ${org?.id}, '{}')`;

    await retryingDeadlocks(() => runMigrations(url));
    expect(await sql`select slug, settings from workspaces order by slug`).toEqual([
      { slug: 'off', settings: { timeZone: 'Asia/Jerusalem' } },
      { slug: 'on', settings: { confidenceThreshold: 0.8 } },
      { slug: 'unset', settings: {} },
    ]);
    const [row] = await sql`
      select to_regprocedure('public.retainer_set_extension_ai_consent(boolean,jsonb,boolean)') as setter`;
    expect(row?.setter).toBeNull();
  } finally {
    await sql.end();
    try {
      await admin.unsafe(`drop database if exists "${name}" with (force)`);
    } finally {
      await admin.end();
      await rm(folder, { recursive: true, force: true });
    }
  }
});
