import { randomUUID } from 'node:crypto';
import { generateKeyPair } from 'jose';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ExtensionQueue } from '../../src/extension-runtime/queue.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { extensionFixture } from '../helpers/extensions.js';
import { addMember } from '../helpers/members.js';

const db = useTestDatabase();
const manifest = extensionFixture({
  requestedActor: 'agent',
  scopes: ['read', 'write'],
  bindings: [
    {
      key: 'company',
      label: 'Companies',
      description: 'Company enrichment',
      class: 'entity',
      access: 'write',
      required: true,
      fields: [
        {
          description: 'Fixture description.',
          key: 'domain',
          label: 'Domain',
          types: ['links'],
          required: true,
          lookup: true,
        },
        {
          key: 'employee_count',
          label: 'Employee count',
          description: 'Employees the provider finds',
          types: ['number'],
          required: false,
          create: {
            description: 'Fixture description.',
            universalId: randomUUID(),
            name: 'employeeCount',
            label: 'Employee Count',
            type: 'number',
          },
        },
        {
          key: 'linkedin_url',
          label: 'LinkedIn URL',
          description: 'Company LinkedIn profile',
          types: ['links'],
          required: false,
          create: {
            description: 'Fixture description.',
            universalId: randomUUID(),
            name: 'linkedinUrl',
            label: 'LinkedIn URL',
            type: 'links',
          },
        },
        {
          description: 'Fixture description.',
          key: 'website',
          label: 'Website',
          types: ['links'],
          required: false,
        },
        {
          key: 'headquarters',
          label: 'Headquarters',
          description: 'Headquarters city and country',
          types: ['address'],
          required: false,
        },
      ],
    },
  ],
  functions: [
    {
      universalId: randomUUID(),
      name: 'enrich',
      description: 'Enrich a company',
      handlerDigest: 'b'.repeat(64),
      timeoutSeconds: 60,
      trigger: {
        kind: 'change',
        binding: 'company',
        fields: ['domain'],
        related: false,
        operations: ['create', 'update'],
      },
      inputSchema: {
        type: 'object',
        properties: { changePosition: { type: 'string', maxLength: 19 } },
        required: ['changePosition'],
        additionalProperties: false,
      },
      mappedWrite: 'company',
    },
  ],
});
const catalog = new ExtensionCatalog([{ manifest, actorCeiling: 'agent', runtimeEnabled: true }]);
let tokens: RunTokens;
beforeAll(async () => {
  const pair = await generateKeyPair('EdDSA');
  tokens = new RunTokens({
    issuer: 'https://retainer.test',
    keyId: 'mapped',
    signingKey: pair.privateKey,
    verificationKey: pair.publicKey,
  });
});
const workspaceIds: string[] = [];
afterEach(async () => {
  if (workspaceIds.length)
    await db.owner`delete from workspaces where id=any(${workspaceIds.splice(0)}::uuid[])`;
});

async function setup() {
  const app = startTestApp(db, {
    extensionCatalog: catalog,
    extensionActivation: new Set(catalog.list().map((r) => r.digest)),
    runTokens: tokens,
  });
  const { workspace, keys } = await app.setupWorkspace(
    { name: `Mapped ${randomUUID()}` },
    {
      admin: { actor: { type: 'user', id: 'admin' }, scopes: ['admin'] },
      agent: { actor: { type: 'agent', id: 'other-agent' }, scopes: ['read', 'write'] },
    },
  );
  workspaceIds.push(workspace.id);
  const queue = new ExtensionQueue(app.sql, catalog.runtime);
  const fields = {
    domain: { action: 'existing', field: 'domain' },
    employee_count: { action: 'create' },
    linkedin_url: { action: 'create' },
    headquarters: { action: 'existing', field: 'address' },
  };
  const body = {
    registrationId: manifest.universalId,
    version: '1.0.0',
    settings: {},
    bindings: { company: { action: 'existing', objects: ['company'], fields } },
  };
  const plan = await app.request('/v1/extensions/preview', { key: keys.admin, body });
  const installed = await app.request('/v1/extensions', {
    key: keys.admin,
    body: { ...body, planDigest: plan.body.planDigest },
    headers: { 'Idempotency-Key': randomUUID() },
  });
  expect(installed.status).toBe(201);
  const id = installed.body.id as string;
  const [setupJob] =
    await db.owner`select id from extension_jobs where installation_id=${id} and trigger_kind='install'`;
  const setupRun = await queue.claim(workspace.id, setupJob?.id, 'setup');
  if (!setupRun) throw new Error('setup missing');
  await queue.complete(setupRun, { status: 'succeeded' });

  async function company(values: Record<string, unknown>) {
    const res = await app.request('/v1/objects/company/records', {
      key: keys.admin,
      body: { values },
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }
  /** Claims the newest queued change job for a record and returns its run token. */
  async function run(record: string) {
    await queue.dispatchChanges(workspace.id, id);
    const [job] = await db.owner<{ id: string }[]>`
      select id from extension_jobs where installation_id=${id} and trigger_kind='change'
        and status='queued' and change_snapshot->>'record_id'=${record}
      order by created_at desc limit 1`;
    if (!job) throw new Error('change job missing');
    const claimed = await queue.claim(workspace.id, job.id, 'worker');
    if (!claimed) throw new Error('claim failed');
    return {
      claimed,
      token: await tokens.issue(app.sql, claimed, manifest.universalId, claimed.scopes),
    };
  }
  const write = (token: string, input: Record<string, unknown>) =>
    app.request(`/v1/extensions/${id}/runtime/mapped-writes`, {
      key: token,
      body: { binding: 'company', ...input },
    });
  const patch = (key: string, record: string, values: Record<string, unknown>) =>
    app.request(`/v1/records/${record}`, { key, method: 'PATCH', body: { values } });
  const read = async (record: string) =>
    (await app.request(`/v1/records/${record}`, { key: keys.admin })).body;
  const assertions = async (record: string) =>
    (
      await db.owner<
        { count: number }[]
      >`select count(*)::int as count from field_assertions where record_id=${record}`
    )[0]?.count ?? 0;
  const review = (fields: Record<string, unknown>) => {
    const input = {
      ...body,
      installationId: id,
      bindings: { company: { action: 'existing', objects: ['company'], fields } },
    };
    return {
      input,
      preview: () => app.request('/v1/extensions/preview', { key: keys.admin, body: input }),
    };
  };
  return { app, workspace, keys, queue, id, company, run, write, patch, read, assertions, review };
}

const values = {
  employee_count: 52,
  linkedin_url: { primary: { url: 'https://www.linkedin.com/company/acme' }, additional: [] },
  headquarters: { city: 'Tel Aviv', country: 'Israel' },
};

describe('fill-only mapped writes', () => {
  it('fills unset targets as the agent actor, and a replay adds nothing', async () => {
    const h = await setup();
    const acme = await h.company({ name: 'Acme', domain: 'https://www.acme.com/' });
    const { token } = await h.run(acme);
    const res = await h.write(token, { recordId: acme, lookup: 'acme.com', values });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      outcome: 'applied',
      fields: { employee_count: 'applied', linkedin_url: 'applied', headquarters: 'applied' },
    });
    const record = await h.read(acme);
    expect(record.fields.employeeCount).toBe(52);
    expect(record.fields.address).toMatchObject({ city: 'Tel Aviv', country: 'Israel' });
    const [assertion] = await db.owner<
      { actor: { type: string; id: string }; confidence: number }[]
    >`select a.actor, a.confidence from field_assertions a join fields f on f.id=a.field_id
      where a.record_id=${acme} and f.name='employeeCount'`;
    expect(assertion).toEqual({
      actor: { type: 'agent', id: h.id, name: 'Fixture' },
      confidence: 1,
    });
    const count = await h.assertions(acme);
    const replay = await h.write(token, { recordId: acme, lookup: 'acme.com', values });
    expect(replay.body).toEqual({
      outcome: 'skipped',
      reason: 'nothing_to_fill',
      fields: { employee_count: 'populated', linkedin_url: 'populated', headquarters: 'populated' },
    });
    expect(await h.assertions(acme)).toBe(count);
    // The mapped fields are not watched and the write carries this installation's cause.
    expect((await h.queue.dispatchChanges(h.workspace.id, h.id)).queued).toBe(0);
  });

  it('skips populated values, explicit clears, and zero as a value', async () => {
    const h = await setup();
    const acme = await h.company({ name: 'Acme', domain: 'acme.com' });
    expect(
      (await h.patch(h.keys.admin, acme, { employeeCount: 0, linkedinUrl: null })).status,
    ).toBe(200);
    const { token } = await h.run(acme);
    const res = await h.write(token, { recordId: acme, lookup: 'acme.com', values });
    expect(res.body).toEqual({
      outcome: 'applied',
      fields: { employee_count: 'populated', linkedin_url: 'cleared', headquarters: 'applied' },
    });
    const record = await h.read(acme);
    expect(record.fields.employeeCount).toBe(0);
    expect(record.fields.linkedinUrl ?? null).toBeNull();
  });

  it('reports each skip reason for its own run', async () => {
    const h = await setup();
    for (const [change, reason] of [
      ['domain', 'lookup_changed'],
      ['delete', 'record_deleted'],
      ['merge', 'record_merged'],
    ] as const) {
      const record = await h.company({ name: `Co ${change}`, domain: `${change}.example.com` });
      const { token, claimed } = await h.run(record);
      if (change === 'domain')
        expect((await h.patch(h.keys.admin, record, { domain: 'other.example.com' })).status).toBe(
          200,
        );
      if (change === 'delete')
        await h.app.request(`/v1/records/${record}`, { key: h.keys.admin, method: 'DELETE' });
      if (change === 'merge') {
        const survivor = await h.company({ name: 'Survivor' });
        await h.app.request(`/v1/records/${survivor}/merge`, {
          key: h.keys.admin,
          body: { recordId: record },
          headers: { 'Idempotency-Key': randomUUID() },
        });
      }
      const res = await h.write(token, {
        recordId: record,
        lookup: `${change}.example.com`,
        values,
      });
      expect(res.body).toEqual({ outcome: 'skipped', reason, fields: {} });
      await h.queue.complete(claimed, { status: 'succeeded' });
    }
  });

  it('drops waiting values while storing mapped outputs from the same run', async () => {
    const h = await setup();
    const recordId = await h.company({ name: 'Partial', domain: 'partial.example' });
    const { token } = await h.run(recordId);
    const mixed = await h.write(token, {
      recordId,
      values: { website: 'https://partial.example', employee_count: 23 },
    });
    expect(mixed.body).toEqual({ outcome: 'applied', fields: { employee_count: 'applied' } });
    expect((await h.read(recordId)).fields.employeeCount).toBe(23);
    expect(
      (await h.write(token, { recordId, values: { website: 'https://partial.example' } })).body,
    ).toEqual({ outcome: 'skipped', reason: 'nothing_to_fill', fields: {} });
  });

  it('rejects a stale stamped delete from a workspace run', async () => {
    const h = await setup();
    const record = await h.company({ name: 'Retained company', domain: 'keep.example' });
    const { token } = await h.run(record);
    const result = await h.app.request(`/v1/records/${record}`, {
      key: token,
      method: 'DELETE',
      body: { bindings: { bindings_revision: 999, objectId: randomUUID(), fieldIds: {} } },
    });
    expect(result.status).toBe(409);
    expect(result.body.error.code).toBe('binding_unavailable');
    expect((await h.read(record)).fields.name).toBe('Retained company');
  });

  it('refuses unmapped outputs, null and invalid values, and non-run credentials', async () => {
    const h = await setup();
    const acme = await h.company({ name: 'Acme', domain: 'acme.com' });
    const { token } = await h.run(acme);
    const unknown = await h.write(token, { recordId: acme, values: { revenue: 1 } });
    expect(unknown.status).toBe(422);
    expect(unknown.body.error.code).toBe('bindings_invalid');
    expect(
      (await h.write(token, { recordId: acme, values: { employee_count: null } })).status,
    ).toBe(422);
    expect(
      (await h.write(token, { recordId: acme, values: { employee_count: 'many' } })).status,
    ).toBe(422);
    const admin = await h.app.request(`/v1/extensions/${h.id}/runtime/mapped-writes`, {
      key: h.keys.admin,
      body: { binding: 'company', recordId: acme, values },
    });
    expect(admin.status).toBe(403);
    expect((await h.read(acme)).fields.employeeCount ?? null).toBeNull();
  });

  it('refuses outputs that share a destination or write the lookup field', async () => {
    const h = await setup();
    for (const fields of [
      { linkedin_url: { action: 'existing', field: 'domain' } },
      {
        linkedin_url: { action: 'existing', field: 'linkedinUrl' },
        website: { action: 'existing', field: 'linkedinUrl' },
      },
    ]) {
      const invalid = await h.review(fields).preview();
      expect(invalid.status).toBe(422);
      expect(invalid.body.error.code).toBe('bindings_invalid');
      expect(
        invalid.body.error.details.bindings.some((issue: { message: string }) =>
          issue.message.includes('already used'),
        ),
      ).toBe(true);
    }
  });

  it('replays unfinished and undispatched changes for an unchanged trigger', async () => {
    const h = await setup();
    const first = await h.company({ name: 'Acme', domain: 'acme.com' });
    const { token, claimed } = await h.run(first);
    const second = await h.company({ name: 'Other', domain: 'other.com' });
    const base = `/v1/extensions/${h.id}`;
    const detail = (await h.app.request(base, { key: h.keys.admin })).body;
    const schema = await h.app.request('/v1/schema/changes', {
      key: h.keys.admin,
      body: {
        reason: 'Second address',
        operations: [
          {
            op: 'create_field',
            object: 'company',
            field: { name: 'registeredAddress', label: 'Registered address', type: 'address' },
          },
        ],
      },
    });
    expect(schema.body.status).toBe('applied');
    const fresh = (await h.app.request(base, { key: h.keys.admin })).body;
    const target = fresh.bindingTargets
      .find((obj: { name: string }) => obj.name === 'company')
      .fields.find((field: { name: string }) => field.name === 'registeredAddress');
    const applied = await h.app.request(`${base}/bindings`, {
      key: h.keys.admin,
      body: {
        releaseDigest: detail.releaseDigest,
        revision: detail.bindingsRevision,
        changes: [{ binding: 'company', field: 'headquarters', action: 'existing', id: target.id }],
      },
    });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect((await h.write(token, { recordId: first, values: { employee_count: 52 } })).status).toBe(
      409,
    );
    const [pendingSetup] =
      await db.owner`select id from extension_jobs where installation_id=${h.id}
      and trigger_kind in ('install','upgrade') and status='queued'`;
    const setupRun = await h.queue.claim(h.workspace.id, pendingSetup?.id, 're-plan setup');
    if (!setupRun) throw new Error('re-plan setup did not run');
    await h.queue.complete(setupRun, { status: 'succeeded' });
    const next = await h.run(first);
    expect(next.claimed.jobId).toBe(claimed.jobId);
    expect(
      (await h.write(next.token, { recordId: first, values: { employee_count: 52 } })).status,
    ).toBe(200);
    await h.queue.complete(next.claimed, { status: 'succeeded' });
    const secondRun = await h.run(second);
    expect(
      (await h.write(secondRun.token, { recordId: second, values: { employee_count: 25 } })).status,
    ).toBe(200);
  });

  it('refuses deletion of a bound target and keeps the approved write available', async () => {
    const h = await setup();
    const acme = await h.company({ name: 'Acme', domain: 'acme.com' });
    const { token } = await h.run(acme);
    expect(
      (
        await h.app.request('/v1/schema/changes', {
          key: h.keys.admin,
          body: { operations: [{ op: 'delete_field', object: 'company', field: 'address' }] },
        })
      ).status,
    ).toBe(422);
    const res = await h.write(token, { recordId: acme, lookup: 'acme.com', values });
    expect(res.status).toBe(200);
    expect((await h.read(acme)).fields.employeeCount).toBe(52);
  });

  it('never overwrites a value another writer sets concurrently', async () => {
    const h = await setup();
    for (let i = 0; i < 8; i++) {
      const record = await h.company({ name: `Race ${i}`, domain: `race${i}.example.com` });
      const { token, claimed } = await h.run(record);
      const [mapped, competing] = await Promise.all([
        h.write(token, {
          recordId: record,
          lookup: `race${i}.example.com`,
          values: { employee_count: 52 },
        }),
        h.patch(h.keys.agent, record, { employeeCount: 40 }),
      ]);
      expect(mapped.status).toBe(200);
      expect(competing.status).toBe(200);
      // Whichever committed first, the other agent's value is the one that stays.
      expect((await h.read(record)).fields.employeeCount).toBe(40);
      await h.queue.complete(claimed, { status: 'succeeded' });
    }
  });

  it('never writes data looked up for a domain the record no longer has', async () => {
    const h = await setup();
    for (let i = 0; i < 8; i++) {
      const record = await h.company({ name: `Move ${i}`, domain: `old${i}.example.com` });
      const { token, claimed } = await h.run(record);
      const [mapped] = await Promise.all([
        h.write(token, {
          recordId: record,
          lookup: `old${i}.example.com`,
          values: { employee_count: 52 },
        }),
        h.patch(h.keys.admin, record, { domain: `new${i}.example.com` }),
      ]);
      const filled = (await h.read(record)).fields.employeeCount === 52;
      // Applied only if it committed before the domain changed; otherwise skipped.
      expect(mapped.body.outcome === 'applied').toBe(filled);
      if (!filled) expect(mapped.body.reason).toBe('lookup_changed');
      await h.queue.complete(claimed, { status: 'succeeded' });
    }
  });
});

describe('confidence (model calls spec 5)', () => {
  const held = async (record: string) =>
    db.owner<{ status: string; confidence: number; review_reason: string }[]>`
      select status, confidence, review_reason from field_assertions where record_id=${record}
        and status='pending_review'`;

  it('holds values below the threshold for review, and a later write adds no second pending value, even concurrently', async () => {
    const h = await setup();
    const acme = await h.company({ name: 'Acme', domain: 'https://www.acme.com/' });
    const { token } = await h.run(acme);
    const low = {
      recordId: acme,
      lookup: 'acme.com',
      values: { employee_count: 52 },
      confidence: 0.3,
    };
    const res = await h.write(token, low);
    expect(res.status).toBe(200);
    expect(res.body.fields).toEqual({ employee_count: 'pending_review' });
    expect(await held(acme)).toEqual([
      { status: 'pending_review', confidence: 0.3, review_reason: 'low_confidence' },
    ]);
    // Held values aren't in the record, so fill-only alone would see the field empty.
    expect((await h.read(acme)).fields.employeeCount).toBeUndefined();
    const count = await h.assertions(acme);
    const again = await Promise.all([
      h.write(token, low),
      h.write(token, { ...low, confidence: 0.4 }),
    ]);
    for (const response of again) {
      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        outcome: 'skipped',
        reason: 'nothing_to_fill',
        fields: { employee_count: 'pending_review' },
      });
    }
    expect(await h.assertions(acme)).toBe(count);
    expect(await held(acme)).toHaveLength(1);
  });

  it('applies a value at or above the threshold, with its confidence', async () => {
    const h = await setup();
    const acme = await h.company({ name: 'Acme', domain: 'https://www.acme.com/' });
    const { token } = await h.run(acme);
    const res = await h.write(token, {
      recordId: acme,
      lookup: 'acme.com',
      values: { employee_count: 52 },
      confidence: 0.7,
    });
    expect(res.body.fields).toEqual({ employee_count: 'applied' });
    expect((await h.read(acme)).fields.employeeCount).toBe(52);
    const [row] = await db.owner<{ confidence: number }[]>`
      select confidence from field_assertions a join fields f on f.id=a.field_id
      where a.record_id=${acme} and f.name='employeeCount'`;
    expect(row?.confidence).toBeCloseTo(0.7);
  });

  it('holds a medium pick when the workspace raised its threshold', async () => {
    const h = await setup();
    await db.owner`update workspaces set settings = settings || '{"confidenceThreshold":0.8}'::jsonb
      where id=${h.workspace.id}`;
    const acme = await h.company({ name: 'Acme', domain: 'https://www.acme.com/' });
    const { token } = await h.run(acme);
    const res = await h.write(token, {
      recordId: acme,
      lookup: 'acme.com',
      values: { employee_count: 52 },
      confidence: 0.7,
    });
    expect(res.body.fields).toEqual({ employee_count: 'pending_review' });
  });

  it('refuses a confidence below 1 from an installation granted the integration actor', async () => {
    const h = await setup();
    await db.owner`update extension_installations set granted_actor='integration' where id=${h.id}`;
    const acme = await h.company({ name: 'Acme', domain: 'https://www.acme.com/' });
    const { token } = await h.run(acme);
    const input = { recordId: acme, lookup: 'acme.com', values: { employee_count: 52 } };
    const before = await h.assertions(acme);
    const refused = await h.write(token, { ...input, confidence: 0.9 });
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe('validation_failed');
    expect(await h.assertions(acme)).toBe(before);
    // A confidence of 1 is what an integration writes anyway.
    expect((await h.write(token, { ...input, confidence: 1 })).body.fields).toEqual({
      employee_count: 'applied',
    });
  });
});

describe('member fields (member-field spec 11)', () => {
  it('reads and writes an existing one by ID, without emails, and has no me', async () => {
    const h = await setup();
    const dana = await addMember(db.owner, h.workspace.id, 'Dana Levi');
    const omer = await addMember(db.owner, h.workspace.id, 'Omer Katz');
    const change = await h.app.request('/v1/schema/changes', {
      key: h.keys.admin,
      body: {
        reason: 'Owners',
        operations: [
          {
            op: 'create_field',
            object: 'company',
            field: { name: 'accountOwner', label: 'Account owner', type: 'member' },
          },
        ],
      },
    });
    expect(change.body).toMatchObject({ status: 'applied' });
    const acme = await h.company({
      name: 'Acme',
      domain: 'https://acme.com',
      accountOwner: dana.id,
    });
    const { token } = await h.run(acme);

    // The mapped write leaves it alone, and record access changes it at once.
    expect((await h.write(token, { recordId: acme, lookup: 'acme.com', values })).status).toBe(200);
    expect((await h.read(acme)).fields.accountOwner).toBe(dana.id);
    const moved = await h.patch(token, acme, { accountOwner: omer.id });
    expect(moved.body.fields).toEqual({ accountOwner: 'applied' });

    const query = (filter: Record<string, unknown>) =>
      h.app.request('/v1/objects/company/query', {
        key: token,
        body: { filter, include: ['memberReferences'] },
      });
    const found = await query({ accountOwner: omer.id });
    expect(found.body.records.map((record: { id: string }) => record.id)).toEqual([acme]);
    expect(found.body.members).toEqual({
      [omer.id]: { id: omer.id, name: 'Omer Katz', status: 'active' },
    });

    const mine = await query({ accountOwner: 'me' });
    expect([mine.status, mine.body.error.code]).toEqual([422, 'no_person']);
    const me = await h.patch(token, acme, { accountOwner: 'me' });
    expect(me.body.error.details.errors[0].message).toContain('does not work for a person');
    const outsider = await h.patch(token, acme, { accountOwner: 'Dana' });
    expect(outsider.body.error.details.errors[0].allowed).toContainEqual({
      id: dana.id,
      name: 'Dana Levi',
    });
    const wrong = await query({ accountOwner: 'Dana' });
    expect(wrong.status).toBe(422);
    const people = await h.app.request('/v1/members', { key: token });
    expect(people.body.members).toContainEqual({
      id: dana.id,
      name: 'Dana Levi',
      status: 'active',
    });
    const schema = await h.app.request('/v1/schema', { key: token });
    expect(schema.body.members).toHaveLength(people.body.members.length);
    for (const body of [found.body, outsider.body, wrong.body, people.body, schema.body])
      expect(JSON.stringify(body)).not.toContain('@example.com');
  });
});
