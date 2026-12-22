import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { expect, inject, it } from 'vitest';
import { runMigrations } from '../../src/db/migrate.js';
import { databaseUrl, migrationsFolderBefore, retryingDeadlocks } from '../helpers/db.js';

// One saved state for each part of an automation request (src/db/automation-parts.ts):
// existing requests upgrade, and a finished one leaves the checker's queue.

it('records what each existing request still has to do', async () => {
  const adminUrl = inject('adminDatabaseUrl');
  const name = `retainer_test_upgrade_${Math.random().toString(16).slice(2, 10)}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: false });
  await admin.unsafe(`create database "${name}"`);
  const folder = await migrationsFolderBefore('0301_resend_inbox_addresses_access');
  const url = databaseUrl(adminUrl, name);
  const sql = postgres(url, { max: 1, onnotice: false });
  try {
    for (const extension of ['pg_trgm', 'btree_gin', 'unaccent'])
      await sql.unsafe(`create extension if not exists ${extension}`);
    await retryingDeadlocks(() => migrate(drizzle(sql), { migrationsFolder: folder }));

    const ws = randomUUID();
    const actor = JSON.stringify({ type: 'user', id: 'admin' });
    const json = (value: unknown) => (value ? JSON.stringify(value) : null);
    const ids: Record<string, string> = {};
    // Replica mode skips foreign keys and triggers, so each row needs only what this upgrade reads.
    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      async function request(
        label: string,
        {
          voice,
          plan,
          parts = null,
          setup = null,
          progress = null,
          line = false,
          due = true,
        }: {
          voice?: 'published' | 'proposed';
          plan?: 'approved' | 'activating' | 'started' | 'checking';
          parts?: unknown;
          setup?: unknown;
          progress?: unknown;
          line?: boolean;
          due?: boolean;
        },
      ) {
        const [id, agent, proposal, version, draft] = Array.from({ length: 5 }, () =>
          randomUUID(),
        ) as [string, string, string, string, string];
        ids[label] = id;
        if (voice)
          await tx`insert into voice_agent_proposals(id,workspace_id,agent_id,definition,proposed_by,published_version_id)
            values(${proposal},${ws},${agent},'{}',${actor},${voice === 'published' ? randomUUID() : null})`;
        if (line)
          await tx`insert into voice_agent_lines(workspace_id,agent_id,number_id,created_by,detached_at)
            values(${ws},${agent},${randomUUID()},${actor},now())`;
        if (plan) {
          const planId = randomUUID();
          await tx`insert into job_plan_versions(id,workspace_id,plan_id,number,name,goal,completion_criteria,source,source_digest,
              sdk_version,input_schema,grant_ceiling,limits,intent_steps,validation,created_by,approved_at)
            values(${version},${ws},${planId},1,'Plan','Goal','Done','x','x','1','{}','{}','{}','{}','{"status":"valid"}',
              ${actor},${plan === 'approved' || plan === 'activating' ? new Date().toISOString() : null})`;
          await tx`insert into job_drafts(id,workspace_id,plan_id,version_id,prepared_by,member_id,identity,creates_plan,start_request_id,start_input,proposed_triggers,applied_triggers,started_job_id)
            values(${draft},${ws},${planId},${version},${actor},${randomUUID()},'x',true,${plan === 'started' ? randomUUID() : null},${plan === 'started' ? '{}' : null},
              ${JSON.stringify(plan === 'activating' ? [{}] : [])},'{}',${plan === 'started' ? randomUUID() : null})`;
        }
        await tx`insert into automation_requests(id,workspace_id,owner_id,origin,title,intent,revision,journey,
            voice_draft_id,voice_receipt,job_draft_id,parts,job_setup,progress,advance_at)
          values(${id},${ws},${randomUUID()},${actor},${label},'create',${randomUUID()},true,
            ${voice ? randomUUID() : null},${voice ? json({ revision: proposal, savedId: agent }) : null},
            ${plan ? draft : null},${json(parts)},${json(setup)},
            ${json(progress)},${due ? new Date().toISOString() : null})`;
      }
      const both = { phone: {}, outbound: {} };
      await request('finished', { voice: 'published', plan: 'approved', parts: both, line: true });
      await request('combined', {
        voice: 'published',
        plan: 'approved',
        setup: { combined: true },
        line: true,
      });
      await request('one-off', { plan: 'started' });
      await request('undecided', { plan: 'checking' });
      await request('activating', { plan: 'activating' });
      await request('no number', {
        voice: 'published',
        parts: { phone: {} },
        progress: { state: 'waiting', waitingFor: 'phone_number' },
        due: false,
      });
      await request('number removed', {
        voice: 'published',
        plan: 'checking',
        parts: both,
        progress: { state: 'working' },
        line: true,
      });
      await request('stopped', {
        plan: 'checking',
        progress: { state: 'stopped', problem: { code: 'x', message: 'X' } },
        due: false,
      });
      await request('proposed', { voice: 'proposed', parts: both });
      await request('control', {});
    });

    await retryingDeadlocks(() => runMigrations(url));
    const rows = await sql<
      { id: string; progress: Record<string, { state: string }>; due: boolean }[]
    >`select id,progress,advance_at is not null as due from automation_requests`;
    const states = Object.fromEntries(
      Object.entries(ids).map(([label, id]) => {
        const row = rows.find((item) => item.id === id);
        const parts = Object.entries(row?.progress ?? {}).map(([part, { state }]) => [part, state]);
        return [label, { ...Object.fromEntries(parts), due: row?.due }];
      }),
    );
    expect(states).toEqual({
      finished: { voice: 'live', phone: 'live', plan: 'live', due: false },
      combined: { voice: 'live', phone: 'live', plan: 'live', due: false },
      'one-off': { plan: 'live', due: false },
      undecided: { plan: 'open', due: true },
      activating: { plan: 'open', due: true },
      'no number': { voice: 'live', phone: 'open', due: true },
      'number removed': { voice: 'live', phone: 'live', plan: 'open', due: true },
      stopped: { plan: 'open', due: false },
      proposed: { voice: 'open', phone: 'open', plan: 'open', due: true },
      control: { due: false },
    });
  } finally {
    await sql.end();
    await admin.unsafe(`drop database if exists "${name}" with (force)`);
    await admin.end();
    await rm(folder, { recursive: true, force: true });
  }
});
