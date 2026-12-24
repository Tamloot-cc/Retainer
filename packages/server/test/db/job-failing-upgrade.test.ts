import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { expect, inject, it } from 'vitest';
import { runMigrations } from '../../src/db/migrate.js';
import { databaseUrl, migrationsFolderBefore, retryingDeadlocks } from '../helpers/db.js';

// An error became a flag on a live job: a database with stuck jobs upgrades
// with each of them waiting, keeping its error, and due to try again.

const LAST_BEFORE_FLAG = '0306_agent_pause_discovery';

it('puts stuck jobs back to waiting with their error, and leaves the others as they were', async () => {
  const adminUrl = inject('adminDatabaseUrl');
  const name = `retainer_test_upgrade_${Math.random().toString(16).slice(2, 10)}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: false });
  await admin.unsafe(`create database "${name}"`);
  const folder = await migrationsFolderBefore(LAST_BEFORE_FLAG);
  const url = databaseUrl(adminUrl, name);
  const sql = postgres(url, { max: 1, onnotice: false });
  try {
    for (const extension of ['pg_trgm', 'btree_gin', 'unaccent'])
      await sql.unsafe(`create extension if not exists ${extension}`);
    await retryingDeadlocks(() => migrate(drizzle(sql), { migrationsFolder: folder }));

    const org = randomUUID(),
      ws = randomUUID(),
      plan = randomUUID(),
      version = randomUUID();
    await sql`insert into organizations(id,name) values(${org},'Clinic')`;
    await sql`insert into workspaces(id,organization_id,slug,name) values(${ws},${org},'clinic','Clinic')`;
    await sql`insert into job_plans(id,workspace_id,kind,created_by) values(${plan},${ws},'shared','{}')`;
    await sql`insert into job_plan_versions(id,workspace_id,plan_id,number,name,goal,completion_criteria,source,
        source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,created_by,approved_by,approved_at)
      values(${version},${ws},${plan},1,'Follow up','Follow up','Done','source','digest','2','{}','{}','{}','{}','{}','{}',now())`;
    await sql`update job_plans set status='active',active_version_id=${version} where id=${plan}`;
    const failedAt = '2026-12-24T05:00:00Z';
    async function job(state: string, reason: string | null, failed = false) {
      const id = randomUUID();
      await sql`insert into jobs(id,workspace_id,plan_id,plan_kind,version_id,key_mode,input,state,state_reason,
          authority,started_by,expires_at,limits,ended_at,timer_at,timer_reason,failure_streak,retry_after)
        values(${id},${ws},${plan},'shared',${version},'occurrence','{}',${state},${reason},'{}','{}',
          now()+interval '5 days','{"runSeconds":60}',${state === 'done' ? failedAt : null},
          ${state === 'done' ? null : '2027-01-02T09:00:00Z'},${state === 'done' ? null : 'next reminder'},
          ${failed ? 2 : 0},${failed ? '2027-01-01T00:00:00Z' : null})`;
      if (failed)
        await sql`insert into job_runs(workspace_id,job_id,number,version_id,state,retry_until,available_at,claimed_at,finished_at,
            failure_code,notes_at_claim,cause,cause_depth)
          values(${ws},${id},1,${version},'failed',now(),now(),now(),${failedAt},'run_failed','{}','[]',0)`;
      return id;
    }
    const stuck = await job('stuck', 'runner_crashed', true);
    const lost = await job('stuck', 'job_authority_lost');
    const unnamed = await job('stuck', null);
    const retrying = await job('waiting', 'run_failed', true);
    const healthy = await job('waiting', null);
    const done = await job('done', null);

    await retryingDeadlocks(() => runMigrations(url));

    const rows = await sql<
      { id: string }[]
    >`select id,state,state_reason,failing_since is not null as failing,
      coalesce(failing_since=${failedAt}::timestamptz,false) as since_failure,timer_reason,
      retry_after is not null as held,next_run_at<=now() as due from jobs`;
    const after = (id: string) => {
      const { id: _, ...values } = rows.find((row) => row.id === id) ?? { id };
      return values;
    };
    const tried = { state: 'waiting', timer_reason: 'next reminder', held: false, due: true };
    expect(after(stuck)).toEqual({
      ...tried,
      state_reason: 'runner_crashed',
      failing: true,
      since_failure: true,
    });
    expect(after(lost)).toEqual({
      ...tried,
      state_reason: 'job_authority_lost',
      failing: true,
      since_failure: false,
    });
    expect(after(unnamed)).toMatchObject({ ...tried, state_reason: 'run_failed' });
    expect(after(retrying)).toEqual({
      state: 'waiting',
      state_reason: 'run_failed',
      failing: true,
      since_failure: true,
      timer_reason: 'next reminder',
      held: true,
      due: null,
    });
    expect(after(healthy)).toMatchObject({ state: 'waiting', failing: false, due: null });
    expect(after(done)).toMatchObject({ state: 'done', failing: false, due: null });

    // The worker finds them, and nothing in the schema names the old state.
    expect(await sql`select workspace_id from retainer_jobs_due(null,10)`).toEqual([
      { workspace_id: ws },
    ]);
    await expect(sql`update jobs set state='stuck' where id=${healthy}`).rejects.toThrow(
      /job_state/,
    );
    await expect(sql`update jobs set failing_since=now() where id=${healthy}`).rejects.toThrow(
      /job_failing/,
    );
    expect(
      await sql`select proname as name from pg_proc where prosrc like '%stuck%'
          and pronamespace='public'::regnamespace
        union all select conname from pg_constraint where pg_get_constraintdef(oid) like '%stuck%'
        union all select indexname from pg_indexes where indexdef like '%stuck%'`,
    ).toEqual([]);
  } finally {
    await sql.end();
    await rm(folder, { recursive: true, force: true });
    await admin.unsafe(`drop database if exists "${name}" with (force)`);
    await admin.end();
  }
});
