import { randomBytes, randomUUID } from 'node:crypto';
import { generateKeyPair } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Caller } from '../../src/caller.js';
import { ExtensionQueue } from '../../src/extension-runtime/queue.js';
import { SecretBroker, SecretCipher } from '../../src/extension-runtime/secrets.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { Extensions } from '../../src/extensions/service.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { extensionFixture } from '../helpers/extensions.js';

const db = useTestDatabase();
const configureId = randomUUID(),
  jobId = randomUUID();
const base = extensionFixture({
  scopes: ['read', 'write'],
  settings: {
    enabled: { type: 'boolean', label: 'Enabled', secret: false, required: true, reconnect: false },
    apiKey: { type: 'string', label: 'API key', secret: true, required: true, reconnect: true },
  },
  functions: [
    {
      universalId: configureId,
      name: 'configure',
      description: 'Suggest settings',
      handlerDigest: 'b'.repeat(64),
      trigger: { kind: 'configure' },
      timeoutSeconds: 120,
      inputSchema: { type: 'object', additionalProperties: false },
      scopes: ['read'],
      secrets: ['apiKey'],
    },
    {
      universalId: jobId,
      name: 'job',
      description: 'Ordinary writes',
      handlerDigest: 'b'.repeat(64),
      trigger: { kind: 'job' },
      timeoutSeconds: 120,
      inputSchema: { type: 'object', additionalProperties: false },
      scopes: ['read', 'write'],
      secrets: ['apiKey'],
    },
  ],
});
const next = extensionFixture({
  ...base,
  version: '2.0.0',
  settings: {
    ...base.settings,
    extraKey: { type: 'string', label: 'New key', secret: true, required: true, reconnect: true },
  },
  functions: base.functions.map((f) =>
    f.trigger.kind === 'configure' ? { ...f, secrets: ['apiKey', 'extraKey'] } : f,
  ),
});
const mapped = extensionFixture({
  ...base,
  version: '3.0.0',
  bindings: [
    {
      key: 'company',
      label: 'Companies',
      description: 'Company suggestions',
      class: 'entity',
      access: 'write',
      required: true,
      fields: [
        {
          description: 'Fixture description.',
          key: 'company_name',
          label: 'Company name',
          types: ['text'],
          required: true,
        },
      ],
    },
  ],
});
const other = extensionFixture({
  ...base,
  universalId: randomUUID(),
  settings: {
    enabled: { type: 'boolean', label: 'Enabled', secret: false, required: true, reconnect: false },
  },
  functions: base.functions.map((fn) => ({ ...fn, secrets: [] })),
});
const standalone = extensionFixture({ execution: 'standalone', scopes: ['read'] });
const catalog = new ExtensionCatalog(
  [base, next, mapped, other, standalone].map((manifest) => ({
    manifest,
    actorCeiling: 'integration' as const,
    runtimeEnabled: true,
  })),
);
let t: TestApp, tokens: RunTokens;
const queue = () => new ExtensionQueue(t.sql, catalog.runtime);
beforeAll(async () => {
  const pair = await generateKeyPair('EdDSA');
  tokens = new RunTokens({
    issuer: 'https://retainer.test',
    keyId: 'test',
    signingKey: pair.privateKey,
    verificationKey: pair.publicKey,
  });
  const broker = new SecretBroker(
    db.connect({ role: 'retainer_secret_broker' }),
    new SecretCipher('test', new Map([['test', randomBytes(32)]])),
  );
  t = startTestApp(db, {
    extensionCatalog: catalog,
    extensionSecrets: broker,
    runTokens: tokens,
    extensionActivation: new Set(catalog.list().map((r) => r.digest)),
  });
});
async function setup(target = base) {
  const { workspace, keys } = await t.setupWorkspace(
    { name: `Configure ${randomUUID()}` },
    {
      admin: { actor: { type: 'user', id: 'admin' }, scopes: ['admin'] },
      agent: { actor: { type: 'agent', id: 'agent' }, scopes: ['admin'] },
    },
  );
  const staged = await t.request('/v1/extensions/secrets', {
    key: keys.admin,
    body: {
      registrationId: base.universalId,
      version: target.version,
      name: 'apiKey',
      value: 'original',
    },
  });
  expect(staged.status).toBe(201);
  const input = {
    registrationId: base.universalId,
    version: target.version,
    settings: { enabled: true },
    bindings: {},
    secretRefs: { apiKey: staged.body.pendingSecretId },
  };
  const preview = await t.request('/v1/extensions/preview', { key: keys.admin, body: input });
  expect(preview.status).toBe(200);
  expect(preview.body.operations).toEqual([]);
  expect(preview.body.grants.scopes).toEqual(target.scopes);
  const installed = await t.request('/v1/extensions', {
    key: keys.admin,
    body: { ...input, planDigest: preview.body.planDigest },
    headers: { 'Idempotency-Key': randomUUID() },
  });
  expect(installed.status).toBe(201);
  expect(installed.body.state).toBe('installing');
  const [queued] =
    await db.owner`select id from extension_jobs where installation_id=${installed.body.id} and trigger_kind='install'`;
  const job = await queue().claim(workspace.id, queued?.id, randomUUID());
  if (!job) throw new Error('setup missing');
  await queue().complete(job, { status: 'succeeded' });
  return {
    workspace: workspace.id,
    key: keys.admin,
    agent: keys.agent,
    id: installed.body.id as string,
  };
}
async function claim(workspace: string, id: string) {
  const [row] =
    await db.owner`select id from extension_jobs where installation_id=${id} and status='queued' and trigger_kind='configure' order by id desc limit 1`;
  if (!row) throw new Error('configure job missing');
  const job = await queue().claim(workspace, row.id, randomUUID());
  expect(job).not.toBeNull();
  if (!job) throw new Error('claim failed');
  const token = await tokens.issue(t.sql, job, job.registrationId, job.scopes);
  return { job, token };
}
describe('configuration on an active installation', () => {
  it('admits reads and secret reads, refuses writes and runtime mutations, and fences on disable', async () => {
    const { workspace, key, id } = await setup();
    const { job, token } = await claim(workspace, id);
    expect(job.scopes).toEqual(['read']);
    expect((await t.request('/v1/schema', { key: token })).status).toBe(200);
    expect(
      (await t.request(`/v1/extensions/${id}/runtime/secrets/apiKey`, { key: token })).body.value,
    ).toBe('original');
    expect(
      (
        await t.request('/v1/objects/company/records', {
          key: token,
          body: { values: { name: 'forbidden' } },
        })
      ).status,
    ).toBe(403);
    for (const input of [
      { children: [{ functionId: jobId, input: {}, dedupeKey: 'child' }] },
      { children: [], kv: { key: 'x', expectedRevision: null, value: 1 } },
    ])
      expect(
        (await t.request(`/v1/extensions/${id}/runtime/checkpoint`, { key: token, body: input }))
          .status,
      ).toBe(403);
    const saved = await t.request(`/v1/extensions/${id}/runtime/suggestions`, {
      method: 'PUT',
      key: token,
      body: { settings: { enabled: false } },
    });
    expect(saved.status).toBe(200);
    const before = await t.request(`/v1/extensions/${id}/suggestions`, { key });
    expect(before.body.status).toBe('running');
    expect(before.body.settings).toBeUndefined();
    expect((await t.request(`/v1/extensions/${id}/disable`, { key, body: {} })).status).toBe(200);
    expect(
      (
        await t.request(`/v1/extensions/${id}/runtime/suggestions`, {
          method: 'PUT',
          key: token,
          body: {},
        })
      ).status,
    ).toBe(409);
    const rows =
      await db.owner`select trigger_kind,status from extension_jobs where installation_id=${id}`;
    expect(rows.some((r) => r.trigger_kind === 'install' && r.status === 'succeeded')).toBe(true);
    expect(rows.some((r) => r.trigger_kind === 'configure' && r.status === 'running')).toBe(false);
    expect(
      await db.owner`select 1 from extension_suggestions where installation_id=${id}`,
    ).toHaveLength(0);
  });

  it('queues one targeted setup when two admins approve the same waiting destination', async () => {
    const { key, id } = await setup(mapped);
    const path = `/v1/extensions/${id}`;
    const detail = (await t.request(path, { key })).body;
    const company = detail.bindingTargets.find(
      (entry: { name: string }) => entry.name === 'company',
    );
    const approve = () =>
      t.request(`${path}/bindings`, {
        key,
        body: {
          releaseDigest: detail.releaseDigest,
          revision: detail.bindingsRevision,
          changes: [{ binding: 'company', action: 'existing', id: company.id }],
        },
      });
    const responses = await Promise.all([approve(), approve()]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(
      await db.owner`select input from extension_jobs where installation_id=${id} and trigger_kind='install' and status='queued'`,
    ).toMatchObject([{ input: { newOutputs: ['company'] } }]);
  });

  it('runs configure after a release upgrade even when no outputs are waiting', async () => {
    const { workspace, id } = await setup();
    const upgrade = extensionFixture({ ...base, version: '1.0.1' });
    const releases = new ExtensionCatalog(
      [base, upgrade].map((manifest) => ({
        manifest,
        actorCeiling: 'integration' as const,
        runtimeEnabled: true,
      })),
    );
    const service = new Extensions(
      t.sql,
      releases,
      undefined,
      new Set(releases.list().map((r) => r.digest)),
    );
    expect(await service.autoUpgrade(workspace, id)).toBe('upgraded');
    const jobs = new ExtensionQueue(t.sql, releases.runtime);
    const [queued] = await db.owner`select id from extension_jobs where installation_id=${id}
      and trigger_kind='install' and status='queued'`;
    const job = await jobs.claim(workspace, queued?.id, randomUUID());
    if (!job) throw new Error('upgrade setup missing');
    await jobs.complete(job, { status: 'succeeded' });
    const [configure] = await db.owner`select input from extension_jobs where installation_id=${id}
      and trigger_kind='configure' and status='queued' and generation=${job.generation}`;
    expect(configure?.input).toMatchObject({
      reason: 'upgrade',
      previousVersion: base.version,
      newOutputs: [],
    });
  });

  it('deduplicates concurrent requests, validates suggestions, and exposes only successful results', async () => {
    const { workspace, key, id } = await setup();
    const requests = await Promise.all(
      [1, 2].map(() => t.request(`/v1/extensions/${id}/configure`, { key, body: {} })),
    );
    expect(requests.map((r) => r.status)).toEqual([202, 202]);
    expect(requests[0]?.body.id).toBe(requests[1]?.body.id);
    const { job, token } = await claim(workspace, id);
    for (const body of [
      { settings: { apiKey: 'leak' } },
      { settings: { enabled: 'wrong' } },
      { bindings: { unknown: { action: 'skip' } } },
    ])
      expect(
        (
          await t.request(`/v1/extensions/${id}/runtime/suggestions`, {
            method: 'PUT',
            key: token,
            body,
          })
        ).status,
      ).toBe(400);
    expect(
      (
        await t.request(`/v1/extensions/${id}/runtime/suggestions`, {
          method: 'PUT',
          key: token,
          body: { settings: { enabled: false } },
        })
      ).status,
    ).toBe(200);
    await queue().complete(job, { status: 'succeeded' });
    const ready = await t.request(`/v1/extensions/${id}/suggestions`, { key });
    expect(ready.body).toMatchObject({ status: 'ready', settings: { enabled: false }, issues: {} });
    await t.request(`/v1/extensions/${id}/configure`, { key, body: {} });
    expect((await t.request(`/v1/extensions/${id}/suggestions`, { key })).body.status).toBe(
      'queued',
    );
  });

  it('resolves suggestions against schema changes and preserves invalid choices with issues', async () => {
    const a = await setup(mapped);
    const { job, token } = await claim(a.workspace, a.id);
    const saved = await t.request(`/v1/extensions/${a.id}/runtime/suggestions`, {
      method: 'PUT',
      key: token,
      body: {
        bindings: {
          company: {
            action: 'existing',
            objects: ['company'],
            fields: { company_name: { action: 'existing', field: 'name' } },
          },
        },
        bindingReasons: { 'company.company_name': 'Use the existing company name.' },
      },
    });
    expect(saved.status).toBe(200);
    await queue().complete(job, { status: 'succeeded' });
    expect(
      (await t.request(`/v1/extensions/${a.id}/suggestions`, { key: a.key })).body.issues,
    ).toEqual({});
    const changed = await t.request('/v1/schema/changes', {
      key: a.key,
      body: {
        operations: [{ op: 'rename_field', object: 'company', field: 'name', name: 'companyName' }],
      },
    });
    expect(changed.status).toBe(200);
    const read = await t.request(`/v1/extensions/${a.id}/suggestions`, { key: a.key });
    expect(read.body.bindings.company.fields.company_name.field).toBe('name');
    expect(read.body.issues['company.company_name']).toContain('Company name');
  });

  it("discards a failed attempt's partial suggestions before a successful retry", async () => {
    const a = await setup();
    const first = await claim(a.workspace, a.id);
    await t.request(`/v1/extensions/${a.id}/runtime/suggestions`, {
      method: 'PUT',
      key: first.token,
      body: { settings: { enabled: false } },
    });
    await queue().complete(first.job, {
      status: 'retry',
      code: 'provider_busy',
      retryAfterSeconds: 1,
    });
    await db.owner`update extension_jobs set available_at=now() where id=${first.job.jobId}`;
    const retry = await claim(a.workspace, a.id);
    await queue().complete(retry.job, { status: 'succeeded' });
    expect(
      (await t.request(`/v1/extensions/${a.id}/suggestions`, { key: a.key })).body.settings,
    ).toBeUndefined();
  });

  it('keeps suggestion metadata private to its installation for run tokens and standalone keys', async () => {
    const a = await setup();
    const install = async (target: typeof standalone, settings: Record<string, boolean> = {}) => {
      const input = { registrationId: target.universalId, version: target.version, settings };
      const preview = await t.request('/v1/extensions/preview', { key: a.key, body: input });
      expect(preview.status).toBe(200);
      const result = await t.request('/v1/extensions', {
        key: a.key,
        body: { ...input, planDigest: preview.body.planDigest },
        headers: { 'Idempotency-Key': randomUUID() },
      });
      expect(result.status).toBe(201);
      return result.body;
    };
    const b = await install(other, { enabled: true });
    const [queued] =
      await db.owner`select id from extension_jobs where installation_id=${b.id} and trigger_kind='install'`;
    const setupJob = await queue().claim(a.workspace, queued?.id, randomUUID());
    if (!setupJob) throw new Error('setup missing');
    await queue().complete(setupJob, { status: 'succeeded' });
    const bRun = await claim(a.workspace, b.id);
    expect(
      (
        await t.request(`/v1/extensions/${b.id}/runtime/suggestions`, {
          method: 'PUT',
          key: bRun.token,
          body: { settings: { enabled: false } },
        })
      ).status,
    ).toBe(200);
    await queue().complete(bRun.job, { status: 'succeeded' });
    const aRun = await claim(a.workspace, a.id);
    expect(
      (await t.request(`/v1/extensions/${a.id}/suggestions`, { key: aRun.token })).status,
    ).toBe(200);
    expect(
      (await t.request(`/v1/extensions/${b.id}/suggestions`, { key: aRun.token })).status,
    ).toBe(404);
    expect(
      (await t.request(`/v1/extensions/${b.id}/suggestions`, { key: a.key })).body.settings,
    ).toEqual({ enabled: false });

    const app = await install(standalone);
    const credential = await t.request(`/v1/extensions/${app.id}/keys`, {
      key: a.key,
      body: { expectedGeneration: app.generation, scopes: ['read'] },
    });
    expect(credential.status).toBe(201);
    expect(
      (await t.request(`/v1/extensions/${b.id}/suggestions`, { key: credential.body.key })).status,
    ).toBe(404);
  });

  it('rechecks admission for previously authenticated run and installation callers', async () => {
    const a = await setup();
    const run = await claim(a.workspace, a.id);
    const caller = await tokens.authenticate(t.sql, run.token);
    const service = new Extensions(t.sql, catalog);
    expect((await service.suggestions(caller, a.id)).status).toBe('running');
    await queue().complete(run.job, { status: 'succeeded' });
    await expect(service.suggestions(caller, a.id)).rejects.toMatchObject({ status: 409 });

    const input = {
      registrationId: standalone.universalId,
      version: standalone.version,
      settings: {},
    };
    const preview = await t.request('/v1/extensions/preview', { key: a.key, body: input });
    const app = await t.request('/v1/extensions', {
      key: a.key,
      body: { ...input, planDigest: preview.body.planDigest },
      headers: { 'Idempotency-Key': randomUUID() },
    });
    const credential = await t.request(`/v1/extensions/${app.body.id}/keys`, {
      key: a.key,
      body: { expectedGeneration: app.body.generation, scopes: ['read'] },
    });
    const installedCaller: Caller = {
      workspaceId: a.workspace,
      actor: { type: 'integration', id: app.body.id },
      scopes: ['read'],
      installation: {
        installationId: app.body.id,
        registrationId: standalone.universalId,
        grantGeneration: app.body.grantGeneration,
        credentialId: credential.body.id,
        kind: 'key',
        scopes: ['read'],
      },
    };
    expect((await service.suggestions(installedCaller, app.body.id)).status).toBe('failed');
    await t.request(`/v1/extensions/${app.body.id}/disable`, { key: a.key, body: {} });
    await expect(service.suggestions(installedCaller, app.body.id)).rejects.toMatchObject({
      status: 409,
    });
  });

  it('keeps active installations after the former setup deadline', async () => {
    const a = await setup();
    await db.owner`update extension_installations set created_at=now()-interval '15 days' where id=${a.id}`;
    await queue().maintain(db.connect({ role: 'retainer_executor' }));
    expect((await t.request(`/v1/extensions/${a.id}`, { key: a.key })).body.state).toBe('active');
  });
});
