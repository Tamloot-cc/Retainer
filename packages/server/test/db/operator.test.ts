import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { bootstrap } from '../../src/operator/bootstrap.js';
import { runCli } from '../../src/operator/commands.js';
import { startTestApp } from '../helpers/app.js';
import { createTestDatabase, useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, {
    sql: db.owner,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('retainer-ops workspace', () => {
  it('creates a workspace with a template and lists it', async () => {
    const created = await cli(
      'workspace',
      'create',
      '--name',
      'Acme Clinic',
      '--template',
      'clinic',
    );
    expect(created.code).toBe(0);
    expect(created.out).toContain('slug: acme-clinic');
    expect(created.out).toContain('template: clinic');

    const listed = await cli('workspace', 'list', '--json');
    expect(JSON.parse(listed.out)).toEqual([
      expect.objectContaining({
        slug: 'acme-clinic',
        templates: [expect.objectContaining({ name: 'clinic' })],
      }),
    ]);
  });

  it('reports bad input with a non-zero exit code', async () => {
    const unknownTemplate = await cli(
      'workspace',
      'create',
      '--name',
      'X',
      '--template',
      'dentist',
    );
    expect(unknownTemplate.code).toBe(1);
    expect(unknownTemplate.err).toContain('template "dentist" not found');
    expect(unknownTemplate.err).toContain('Templates: sales, services');

    const duplicate = await cli('workspace', 'create', '--name', 'Acme Clinic');
    expect(duplicate).toMatchObject({ code: 1, err: expect.stringContaining('already exists') });

    expect((await cli('workspace', 'create')).err).toContain('missing --name');
    expect((await cli('frobnicate')).code).toBe(2);
    expect((await cli('--help')).code).toBe(0);
  });
});

describe('retainer-ops routine retirement-readiness', () => {
  it('reports blockers for the selected workspace and leaves pending work in place', async () => {
    const busy = JSON.parse(
      (await cli('workspace', 'create', '--name', 'Legacy Active', '--json')).out,
    ) as {
      id: string;
      slug: string;
    };
    const clean = JSON.parse(
      (await cli('workspace', 'create', '--name', 'Legacy Clear', '--json')).out,
    ) as {
      id: string;
      slug: string;
    };
    const routineId = randomUUID();
    const standing =
      await db.owner`insert into routines (id,workspace_id,name,description,status,next_fire_at,created_by)
      values (${routineId},${busy.id},'Standing schedule','Still waiting for its next tick','active',
        clock_timestamp()+interval '1 day','{"type":"system","id":"operator"}')
      returning status,next_fire_at`;

    const command = ['routine', 'retirement-readiness', '--workspace'];
    const blocked = await cli(...command, busy.slug, '--json');
    expect(blocked).toMatchObject({ code: 1, err: '' });
    expect(JSON.parse(blocked.out)).toMatchObject({
      workspace: { id: busy.id, slug: busy.slug },
      ready: false,
      blockers: { activeRoutines: 1, enabledSchedules: 1 },
    });
    const readOnly = db.connect({ readOnly: true, max: 1 });
    const readOnlyOutput: string[] = [];
    const readOnlyErrors: string[] = [];
    const byId = await runCli([...command, busy.id], {
      sql: readOnly,
      out: (line) => readOnlyOutput.push(line),
      err: (line) => readOnlyErrors.push(line),
    });
    expect(byId).toBe(1);
    expect(readOnlyErrors).toEqual([]);
    expect(readOnlyOutput.join('\n')).toContain('enabled schedules: 1');
    const cleared = await cli(...command, clean.id, '--json');
    expect(cleared).toMatchObject({ code: 0, err: '' });
    expect(JSON.parse(cleared.out)).toMatchObject({
      workspace: { id: clean.id, slug: clean.slug },
      ready: true,
      blockers: { activeRoutines: 0, enabledSchedules: 0 },
    });
    expect(await db.owner`select status,next_fire_at from routines where id=${routineId}`).toEqual(
      Array.from(standing),
    );
  });

  it('advertises the command and requires an existing workspace', async () => {
    const help = await cli('routine', 'retirement-readiness', '--help');
    expect(help.code).toBe(0);
    expect(help.out).toContain('retainer-ops routine retirement-readiness --workspace <slug|id>');
    expect(await cli('routine', 'retirement-readiness')).toMatchObject({
      code: 1,
      err: expect.stringContaining('missing --workspace'),
    });
    expect(
      await cli('routine', 'retirement-readiness', '--workspace', 'missing-legacy-workspace'),
    ).toMatchObject({
      code: 1,
      err: expect.stringContaining('not found'),
    });
  });
});

describe('retainer-ops key', () => {
  it('creates a key that authenticates as its actor, then revokes it', async () => {
    const created = await cli(
      'key',
      'create',
      '--workspace',
      'acme-clinic',
      '--name',
      'Front-desk agent',
      '--actor',
      'agent:front-desk',
      '--scopes',
      'read,write,schema:write',
      '--json',
    );
    expect(created.code).toBe(0);
    const key = JSON.parse(created.out);
    expect(key).toMatchObject({
      actor: { type: 'agent', id: 'front-desk' },
      scopes: ['read', 'write', 'schema:write'],
      key: expect.stringMatching(/^rtn_/),
    });

    const { request } = startTestApp(db);
    const schema = await request('/v1/schema', { key: key.key });
    expect(schema.status).toBe(200);
    expect(schema.body.workspace.slug).toBe('acme-clinic');

    const listed = await cli('key', 'list', '--workspace', 'acme-clinic');
    expect(listed.out).toContain('Front-desk agent');
    expect(listed.out).not.toContain(key.key);

    expect((await cli('key', 'revoke', key.id)).code).toBe(0);
    expect((await request('/v1/schema', { key: key.key })).status).toBe(401);
  });

  it('prints the key once in human output', async () => {
    const created = await cli(
      'key',
      'create',
      '--workspace',
      'acme-clinic',
      '--name',
      'Human',
      '--actor',
      'user:dana',
      '--scopes',
      'admin',
    );
    expect(created.out).toMatch(/\n {2}rtn_[0-9A-Za-z]{43}\n/);
    expect(created.out).toContain('shown once');
  });

  it('validates actor, scopes and workspace', async () => {
    const base = ['key', 'create', '--name', 'k'];
    expect(
      (await cli(...base, '--workspace', 'acme-clinic', '--actor', 'bot', '--scopes', 'read')).err,
    ).toContain('type:id');
    expect(
      (await cli(...base, '--workspace', 'acme-clinic', '--actor', 'agent:x', '--scopes', 'root'))
        .err,
    ).toContain('scopes must be');
    expect(
      (await cli(...base, '--workspace', 'nope', '--actor', 'agent:x', '--scopes', 'read')).err,
    ).toContain('not found');
    expect((await cli('key', 'revoke', 'not-a-key')).code).toBe(1);
  });
});

describe('retainer-ops record release', () => {
  async function setup() {
    const t = startTestApp(db);
    const { workspace, keys } = await t.setupWorkspace(
      { name: `Release ${randomUUID()}`, template: 'sales' },
      { dana: { actor: { type: 'user', id: 'dana' }, scopes: ['read', 'write'] } },
    );
    const { slug } = workspace;
    const key = keys.dana;
    const create = (email: string) =>
      t.request('/v1/objects/people/records', {
        key,
        body: { values: { name: { first: 'Dana' }, emails: { primary: email } } },
      });
    const remove = (id: string) => t.request(`/v1/records/${id}`, { key, method: 'DELETE' });
    const release = (id: string, workspace = slug) =>
      cli('record', 'release', id, '--workspace', workspace, '--json');
    return { t, slug, key, create, remove, release };
  }

  it('frees a deleted record’s email for one new record, and only that record’s', async () => {
    const { t, key, create, remove, release } = await setup();
    const first = (await create('dana@example.com')).body;
    const other = (await create('ben@example.com')).body;
    await remove(first.id);
    await remove(other.id);
    expect((await create('dana@example.com')).body.error.code).toBe('unique_conflict');

    const released = await release(first.id);
    expect(released.code).toBe(0);
    expect(JSON.parse(released.out).released).toEqual([
      { kind: 'email', value: 'dana@example.com' },
    ]);
    expect((await t.request(`/v1/records/${first.id}`, { key })).status).toBe(404);
    expect((await create('ben@example.com')).body.error.code).toBe('unique_conflict');

    // Of two writers racing for the freed email, one gets it.
    const raced = await Promise.all([create('dana@example.com'), create('dana@example.com')]);
    const winner = raced.find((r) => r.status < 300)?.body;
    const loser = raced.find((r) => r.status === 409)?.body;
    expect(loser.error).toMatchObject({
      code: 'unique_conflict',
      details: { recordId: winner.id },
    });

    // Running it again takes nothing from the new holder.
    expect(JSON.parse((await release(first.id)).out).released).toEqual([]);
    expect((await create('dana@example.com')).body.error.code).toBe('unique_conflict');
  });

  it('releases once when run concurrently, as the operator', async () => {
    const { create, remove, release } = await setup();
    const { id } = (await create('dana@example.com')).body;
    await remove(id);
    const runs = await Promise.all([release(id), release(id)]);
    expect(runs.map((r) => JSON.parse(r.out).released.length).sort()).toEqual([0, 1]);

    const [record] = await db.owner`select deleted_at, updated_by from records where id = ${id}`;
    expect(record).toMatchObject({
      deleted_at: expect.any(Date),
      updated_by: { type: 'system', id: 'operator' },
    });
    const assertions = await db.owner`
      select a.status, a.reviewed_by ->> 'id' as reviewer from field_assertions a
      join fields f on f.id = a.field_id
      where a.record_id = ${id} and f.name = 'emails'`;
    expect(assertions).toMatchObject([{ status: 'retracted', reviewer: 'operator' }]);
  });

  it('keeps the email free when an event the deleted record cites is deleted', async () => {
    const { t, key, create, remove, release } = await setup();
    const { id } = (await create('dana@example.com')).body;
    const event = await t.request('/v1/events', {
      key,
      body: { type: 'conversation', channel: 'test', occurredAt: new Date().toISOString() },
    });
    expect(event.status).toBeLessThan(300);
    const emails = { primary: 'dana@example.com', additional: ['dana@work.example'] };
    const updated = await t.request(`/v1/records/${id}`, {
      key,
      method: 'PATCH',
      body: { values: { emails }, source: event.body.id },
    });
    expect(updated.status).toBe(200);
    await remove(id);
    expect(JSON.parse((await release(id)).out).released).toHaveLength(2);

    expect((await remove(event.body.id)).status).toBe(200);
    expect((await create('dana@example.com')).status).toBeLessThan(300);
    expect((await create('dana@work.example')).status).toBeLessThan(300);
  });

  it('refuses a live record, a merged one and one of another workspace', async () => {
    const { t, key, create, remove, release } = await setup();
    const kept = (await create('kept@example.com')).body;
    const merged = (await create('merged@example.com')).body;
    expect(await release(kept.id)).toMatchObject({
      code: 1,
      err: expect.stringContaining('not deleted'),
    });

    const merge = await t.request(`/v1/records/${kept.id}/merge`, {
      key,
      body: { recordId: merged.id },
    });
    expect(merge.status).toBe(200);
    expect(await release(merged.id)).toMatchObject({
      code: 1,
      err: expect.stringContaining('was merged into'),
    });

    const deleted = (await create('deleted@example.com')).body;
    await remove(deleted.id);
    const elsewhere = await setup();
    expect(await release(deleted.id, elsewhere.slug)).toMatchObject({
      code: 1,
      err: expect.stringContaining('not found'),
    });
    expect((await create('deleted@example.com')).body.error.code).toBe('unique_conflict');
    expect((await cli('record', 'release', deleted.id)).err).toContain('missing --workspace');
    expect((await release('dana@example.com')).err).toContain('use the record ID');
  });
});

describe('first boot', () => {
  it('creates one default workspace and an admin key, once, even concurrently', async () => {
    const fresh = await createTestDatabase();
    try {
      const pools = Array.from({ length: 4 }, () => fresh.connect({ max: 1 }));
      const results = await Promise.all(pools.map((sql) => bootstrap(sql)));
      const boots = results.filter((r) => r !== null);
      expect(boots).toHaveLength(1);
      expect(boots[0]?.workspaceSlug).toBe('default');

      const workspaces = await fresh.owner`select slug from workspaces`;
      expect(workspaces).toEqual([{ slug: 'default' }]);
      expect(await bootstrap(fresh.connect({ max: 1 }))).toBeNull();

      // The admin key is a user with every scope, so it can approve schema changes.
      const app = startTestApp(fresh);
      const key = boots[0]?.key as string;
      const schema = await app.request('/v1/schema', { key });
      expect(
        schema.body.objects.map((object: { nameSingular: string }) => object.nameSingular),
      ).toEqual(['calendarEntry']);
      const proposal = await app.request('/v1/templates/starter/apply', { key, method: 'POST' });
      expect(proposal.body.status).toBe('proposed');
      const approved = await app.request(`/v1/schema/changes/${proposal.body.change.id}/approve`, {
        key,
        method: 'POST',
      });
      expect(approved.body.status).toBe('applied');
    } finally {
      await fresh.drop();
    }
  });
});
