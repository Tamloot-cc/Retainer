import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { expect, inject, it } from 'vitest';
import { AssignmentEngine } from '../../src/assignment-runtime/engine.js';
import { createSql } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { databaseUrl, migrationsFolderBefore, retryingDeadlocks } from '../helpers/db.js';

it('keeps agent work and removes standalone plans across the maintenance stop', async () => {
  const adminUrl = inject('adminDatabaseUrl');
  const name = `retainer_test_remove_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: false });
  const folder = await migrationsFolderBefore('0347_agent_updates');
  const url = databaseUrl(adminUrl, name);
  const sql = postgres(url, { max: 1, onnotice: false });
  const runtime = createSql(url, { max: 1 });
  try {
    await admin.unsafe(`create database "${name}"`);
    for (const extension of ['pg_trgm', 'btree_gin', 'unaccent'])
      await sql.unsafe(`create extension if not exists ${extension}`);
    await retryingDeadlocks(() => migrate(drizzle(sql), { migrationsFolder: folder }));
    await sql.unsafe(await readFile(new URL('./assignments-upgrade.sql', import.meta.url), 'utf8'));
    expect(await sql`select status from job_plans where kind <> 'agent' order by status`).toEqual([
      { status: 'active' },
      { status: 'paused' },
    ]);
    const [before] = await sql`select * from jobs where plan_kind='agent'`;
    const [saved] =
      await sql`select * from customer_conversations where provider_call_sid='synthetic-call'`;
    await runMigrations(url);
    const [after] = await sql`select * from assignments`;
    expect(after).toMatchObject({
      id: before?.id,
      agent_id: before?.plan_id,
      version_id: before?.version_id,
      input: before?.input,
      conversation_summary: before?.conversation_summary,
      model_finish: before?.model_finish,
      handover: before?.handover,
      takeover_needed_at: before?.takeover_needed_at,
    });
    expect(await sql`select id from agents`).toEqual([{ id: before?.plan_id }]);
    expect(await sql`select id from agent_versions`).toHaveLength(2);
    expect(await sql`select agent_ids from agent_sessions where kind='chat'`).toEqual([
      { agent_ids: [before?.plan_id] },
    ]);
    expect(await sql`select id from customer_conversations`).toHaveLength(2);
    expect(
      await sql`select id,provider_call_sid from customer_conversations where id=${saved?.id}`,
    ).toEqual([{ id: saved?.id, provider_call_sid: saved?.provider_call_sid }]);
    expect(
      await sql`select id from customer_conversations where assignment_id is null and status='missed'`,
    ).toHaveLength(1);
    expect(
      await sql`select kind,input_tokens::integer from ai_usage order by input_tokens`,
    ).toEqual([
      { kind: 'conversation', input_tokens: 21 },
      { kind: 'assignment', input_tokens: 42 },
    ]);
    expect(await sql`select owner_kind from model_calls`).toEqual([{ owner_kind: 'assignment' }]);
    expect(
      await sql`select session_id from agent_tasks where extension_job_id is not null`,
    ).toHaveLength(1);
    expect(await sql`select id from feature_build_drafts`).toHaveLength(0);
    expect(await sql`select id from assignment_actions where status='unknown'`).toHaveLength(1);
    expect(await sql`select id from assignment_questions where closed_at is null`).toHaveLength(1);
    expect(await sql`select id from assignment_inbox where handled_at is null`).toHaveLength(1);
    expect(await sql`select id from assignment_watches`).toHaveLength(1);
    expect(await sql`select id from assignment_wakeups`).toHaveLength(1);
    expect(await sql`select assignment_id from assignment_threads`).toEqual([
      { assignment_id: before?.id },
    ]);
    expect(await sql`select result_assignment_id from assignment_delivery_receipts`).toEqual([
      { result_assignment_id: before?.id },
    ]);
    await sql.begin(async (tx) => {
      await tx`set local role retainer_executor`;
      expect(await tx`select * from retainer_agent_tasks_due(10)`).toHaveLength(1);

      expect(await tx`select * from retainer_assignments_due(null,10)`).toEqual([
        { workspace_id: before?.workspace_id },
      ]);
    });
    await sql.begin(async (tx) => {
      await tx`set local role retainer_app`;
      expect(await tx`select * from retainer_agent_calls_due(10)`).toHaveLength(0);
      expect(await tx`select retainer_customer_message_workspace('','') as ws`).toEqual([
        { ws: null },
      ]);
    });
    if (!before) throw new Error('Missing live assignment in upgrade fixture');
    const engine = new AssignmentEngine(runtime);
    const claimed = await engine.claim(before.workspace_id, before.id);
    if (!claimed) throw new Error('Upgraded assignment did not wake');
    expect(claimed.job.input).toEqual(before.input);
    expect(claimed.deliveries).toHaveLength(1);
    expect(
      await engine.settle(claimed.lease, {
        ending: { kind: 'wait' },
        notes: {},
        log: 'Resumed',
        changed: false,
      }),
    ).toMatchObject({ state: 'needs_you' });
    expect(await sql`select id from assignment_actions where status='unknown'`).toHaveLength(1);
  } finally {
    await runtime.end();
    await sql.end();
    await admin.unsafe(`drop database if exists "${name}"`);
    await admin.end();
    await rm(folder, { recursive: true, force: true });
  }
}, 90000);
