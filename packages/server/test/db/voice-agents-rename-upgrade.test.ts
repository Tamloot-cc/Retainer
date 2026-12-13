import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { expect, inject, it } from 'vitest';
import { runMigrations } from '../../src/db/migrate.js';
import { databaseUrl, migrationsFolderBefore, retryingDeadlocks } from '../helpers/db.js';

// Customer agents became voice agents: a database with a published agent, its
// web link, a finished conversation and what that conversation left behind
// upgrades with every row, link and grant in place.

const LAST_BEFORE_RENAME = '0259_outbound_call_budget';

it('moves customer agents, their links and their stored names to voice agents', async () => {
  const adminUrl = inject('adminDatabaseUrl');
  const name = `retainer_test_upgrade_${Math.random().toString(16).slice(2, 10)}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: false });
  await admin.unsafe(`create database "${name}"`);
  const folder = await migrationsFolderBefore(LAST_BEFORE_RENAME);
  const url = databaseUrl(adminUrl, name);
  const sql = postgres(url, { max: 1, onnotice: false });
  try {
    for (const extension of ['pg_trgm', 'btree_gin', 'unaccent']) {
      await sql.unsafe(`create extension if not exists ${extension}`);
    }
    await retryingDeadlocks(() => migrate(drizzle(sql), { migrationsFolder: folder }));

    const org = randomUUID(),
      ws = randomUUID(),
      agent = randomUUID(),
      version = randomUUID(),
      proposal = randomUUID(),
      line = randomUUID(),
      conversation = randomUUID(),
      event = randomUUID(),
      otherEvent = randomUUID(),
      plan = randomUUID(),
      draft = randomUUID();
    const actor = JSON.stringify({ type: 'user', id: 'admin' });
    await sql`insert into organizations (id, name) values (${org}, 'Clinic')`;
    await sql`insert into workspaces (id, organization_id, slug, name) values (${ws}, ${org}, 'clinic', 'Clinic')`;
    await sql`insert into customer_agents (id, workspace_id, name) values (${agent}, ${ws}, 'Front desk')`;
    await sql`insert into customer_agent_versions (id, workspace_id, agent_id, definition, published_by)
      values (${version}, ${ws}, ${agent}, '{}', ${actor}::jsonb)`;
    await sql`update customer_agents set active_version_id = ${version}`;
    await sql`insert into customer_agent_proposals (id, workspace_id, agent_id, definition, proposed_by)
      values (${proposal}, ${ws}, ${agent}, '{}', ${actor}::jsonb)`;
    await sql`insert into customer_agent_lines (id, workspace_id, agent_id, slug)
      values (${line}, ${ws}, ${agent}, 'front-desk')`;
    await sql`insert into customer_conversations (id, workspace_id, agent_id, version_id, line_id, channel,
        status, admission_expires_at, deadline, model)
      values (${conversation}, ${ws}, ${agent}, ${version}, ${line}, 'voice', 'ended', now(), now(), '{}')`;
    // Replica mode skips foreign keys and triggers, so these rows need only
    // what the upgrade reads.
    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`insert into event_records (workspace_id, record_id, occurred_at, channel, external_id)
        values (${ws}, ${event}, now(), 'customer_agent', ${conversation}),
               (${ws}, ${otherEvent}, now(), 'zoom', 'call-1')`;
      await tx`insert into ai_usage (workspace_id, kind, customer_conversation_id, attempt, model, input_tokens,
          output_tokens, cache_read_tokens, cache_write_tokens, usage, partial)
        values (${ws}, 'customer_agent', ${conversation}, 1, 'm', 1, 1, 0, 0, '{}', false)`;
      await tx`insert into job_delivery_receipts (workspace_id, plan_id, source_kind, source_scope, source_id,
          request_hash, disposition)
        values (${ws}, ${plan}, 'customer_call', 'customer_agent', ${conversation}, 'h', 'delivered')`;
      await tx`insert into feature_build_drafts (id, workspace_id, series_id, feature, review_scope,
          preparing_actor, title, expires_at)
        values (${draft}, ${ws}, ${draft}, 'customer_agent', 'person', ${actor}::jsonb, 'Front desk', now())`;
      await tx`insert into feature_activity (workspace_id, feature, event, event_key)
        values (${ws}, 'customer_agent', 'kept', 'k')`;
    });
    const review = (agents: object) =>
      JSON.stringify({ from: null, existingTargets: [], diff: { from: null, to: {}, ...agents } });
    const affected = [{ id: agent, name: 'Front desk' }];
    for (const stored of [
      review({ affectedCustomerAgents: affected }),
      review({ affectedCustomerAgents: [] }),
      null,
    ])
      await sql`insert into schema_changes (workspace_id, status, request, workspace_bindings_review,
          operations, is_destructive, requested_by)
        values (${ws}, 'applied', '[]', ${stored}::jsonb, '[]', false, ${actor}::jsonb)`;

    const chat = (tools: object[], block: string) =>
      sql`insert into agent_sessions (workspace_id, kind, client, owner, tools, system_blocks, limits)
        values (${ws}, 'chat', 'whatsapp', 'user:1', ${JSON.stringify(tools)}::jsonb,
          ${JSON.stringify([block])}::jsonb, '{}')`;
    const search = { kind: 'retainer', name: 'search' };
    const extensionTool = { kind: 'extension', name: 'ext_customer_agent_lookup' };
    await chat(
      [extensionTool, { kind: 'retainer', name: 'get_customer_agent' }, search],
      'Read get_guide("customer_agents").',
    );
    await chat([search], 'Our customer agents work on Sundays.');

    await retryingDeadlocks(() => runMigrations(url));

    // Every row and link survived.
    expect(await sql`select id, name, active_version_id from voice_agents`).toEqual([
      { id: agent, name: 'Front desk', active_version_id: version },
    ]);
    expect(await sql`select id, agent_id from voice_agent_versions`).toEqual([
      { id: version, agent_id: agent },
    ]);
    expect(await sql`select id, agent_id from voice_agent_proposals`).toEqual([
      { id: proposal, agent_id: agent },
    ]);
    expect(await sql`select id, agent_id, slug from voice_agent_lines`).toEqual([
      { id: line, agent_id: agent, slug: 'front-desk' },
    ]);
    expect(await sql`select agent_id, version_id, line_id from customer_conversations`).toEqual([
      { agent_id: agent, version_id: version, line_id: line },
    ]);

    // Stored values moved, and other sources kept theirs.
    expect(await sql`select record_id, channel from event_records order by channel`).toEqual([
      { record_id: event, channel: 'voice_agent' },
      { record_id: otherEvent, channel: 'zoom' },
    ]);
    expect(await sql`select kind from ai_usage`).toEqual([{ kind: 'voice_agent' }]);
    expect(await sql`select source_scope from job_delivery_receipts`).toEqual([
      { source_scope: 'voice_agent' },
    ]);
    for (const table of ['feature_build_drafts', 'feature_activity'])
      expect(await sql`select feature from ${sql(table)}`).toEqual([{ feature: 'voice_agent' }]);

    expect(
      await sql`select workspace_bindings_review as review from schema_changes order by id`,
    ).toEqual([
      { review: JSON.parse(review({ affectedVoiceAgents: affected })) },
      { review: JSON.parse(review({ affectedVoiceAgents: [] })) },
      { review: null },
    ]);

    expect(await sql`select tools, system_blocks from agent_sessions order by id`).toEqual([
      {
        tools: [extensionTool, { kind: 'retainer', name: 'get_voice_agent' }, search],
        system_blocks: ['Read get_guide("voice_agents").'],
      },
      { tools: [search], system_blocks: ['Our customer agents work on Sundays.'] },
    ]);

    // The rules are back: links, the usage kind, and an event's fixed channel.
    await expect(sql`update customer_conversations set agent_id = ${randomUUID()}`).rejects.toThrow(
      /customer_conversations_(agent|version)_fk/,
    );
    await expect(sql`update voice_agents set active_version_id = ${randomUUID()}`).rejects.toThrow(
      /voice_agents_active_version_fk/,
    );
    await expect(sql`update ai_usage set kind = 'customer_agent'`).rejects.toThrow(/ai_usage_/);
    await expect(
      sql`update event_records set channel = 'phone' where record_id = ${event}`,
    ).rejects.toThrow(/immutable/);

    // The application role still reaches its functions, and its tables in its
    // own workspace only. The last step takes the web link down, so the owning
    // workspace goes second.
    const asAppRole = (workspace: string) =>
      sql.begin(async (tx) => {
        const ids = (rows: readonly postgres.Row[]) => rows.map((row) => row.id);
        await tx`set local role retainer_app`;
        expect(await tx`select retainer_customer_link_workspace('front-desk') as ws`).toEqual([
          { ws },
        ]);
        await tx`select * from retainer_voice_agents_due(10)`;
        await tx`select set_config('app.workspace_id', ${workspace}, true)`;
        return {
          agents: ids(await tx`select id from voice_agents`),
          versions: ids(await tx`select id from voice_agent_versions`),
          proposals: ids(await tx`select id from voice_agent_proposals`),
          lines: ids(await tx`select id from voice_agent_lines`),
          detached: ids(await tx`update voice_agent_lines set detached_at = now() returning id`),
        };
      });
    expect(await asAppRole(randomUUID())).toEqual({
      agents: [],
      versions: [],
      proposals: [],
      lines: [],
      detached: [],
    });
    expect(await asAppRole(ws)).toEqual({
      agents: [agent],
      versions: [version],
      proposals: [proposal],
      lines: [line],
      detached: [line],
    });

    // Nothing in the schema keeps the old name, apart from Postgres's own names
    // for NOT NULL constraints ('n'), which nothing refers to.
    expect(
      await sql`
        select relname as name from pg_class where relname like '%customer_agent%'
        union all select conname from pg_constraint
          where conname like '%customer_agent%' and contype <> 'n'
        union all select polname from pg_policy where polname like '%customer_agent%'
        union all select proname from pg_proc
          where proname like '%customer_agent%' or prosrc like '%customer_agent%'`,
    ).toEqual([]);
  } finally {
    await sql.end();
    await rm(folder, { recursive: true, force: true });
    await admin.unsafe(`drop database if exists "${name}" with (force)`);
    await admin.end();
  }
});
