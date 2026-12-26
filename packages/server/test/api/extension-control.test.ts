import { randomBytes, randomUUID } from 'node:crypto';
import { generateKeyPair } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { inWorkspace, lockSchemaShared } from '../../src/db/tx.js';
import { admitRun } from '../../src/extension-runtime/admission.js';
import { ExtensionQueue } from '../../src/extension-runtime/queue.js';
import { SecretBroker, SecretCipher } from '../../src/extension-runtime/secrets.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { Extensions } from '../../src/extensions/service.js';
import { deriveUuid } from '../../src/schema-engine/apply.js';
import { runSchemaChange } from '../../src/schema-engine/engine.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { extensionFixture, ownedTestFields, ownedTestObject } from '../helpers/extensions.js';

const db = useTestDatabase();

// A hosted extension with lifecycle hooks, a managed object and a view.
const objectId = randomUUID(),
  titleId = randomUUID(),
  statusId = randomUUID(),
  extraId = randomUUID(),
  viewId = randomUUID(),
  extraViewId = randomUUID();
const title = {
  universalId: titleId,
  name: 'name',
  label: 'Name',
  type: 'text' as const,
  description: 'Fixture description.',
};
const status = {
  universalId: statusId,
  name: 'status',
  label: 'Status',
  type: 'text' as const,
  description: 'Fixture description.',
};
const object = {
  universalId: objectId,
  nameSingular: 'ticket',
  namePlural: 'tickets',
  labelSingular: 'Ticket',
  labelPlural: 'Tickets',
  description: 'Fixture description.',
  labelField: 'name',
  fields: [title, status],
};
const hooks = (
  [
    [randomUUID(), 'setup', 'install'],
    [randomUUID(), 'cleanup', 'uninstall'],
  ] as const
).map(([id, name, kind]) => ({
  universalId: id,
  name,
  description: 'Lifecycle fixture',
  handlerDigest: 'b'.repeat(64),
  timeoutSeconds: 120,
  trigger: { kind: kind as 'install' | 'uninstall' },
  inputSchema: { type: 'object' as const, additionalProperties: false as const },
}));
const managed = extensionFixture({
  scopes: ['read', 'write'],
  settings: {
    enabled: { type: 'boolean', label: 'Enabled', required: true, secret: false, reconnect: false },
  },
  bindings: [ownedTestObject(object)],
  views: [
    { universalId: viewId, binding: 'ticket', name: 'Tickets', kind: 'table', fields: ['name'] },
  ],
  functions: hooks,
});
const managedNext = extensionFixture({
  ...managed,
  version: '1.1.0',
  bindings: [
    ownedTestObject({
      ...object,
      fields: [
        ...object.fields,
        {
          description: 'Fixture description.',
          universalId: extraId,
          name: 'extra',
          label: 'Extra',
          type: 'text',
        },
      ],
    }),
  ],
  views: [
    ...managed.views,
    {
      universalId: extraViewId,
      binding: 'ticket',
      name: 'Extra',
      kind: 'table',
      fields: ['extra'],
    },
  ],
});

// An extension whose upgrade adds a required secret.
const secretSetting = {
  type: 'string' as const,
  label: 'API key',
  secret: true,
  required: true,
  reconnect: true,
};
const secretV1 = extensionFixture({ execution: 'standalone', settings: { apiKey: secretSetting } });
const secretV2 = extensionFixture({
  ...secretV1,
  version: '2.0.0',
  settings: {
    apiKey: secretSetting,
    signingKey: { ...secretSetting, label: 'Signing key', reconnect: false },
  },
});

// An extension whose installed release disappears after a server upgrade.
const reFieldId = randomUUID();
const reTier = {
  universalId: randomUUID(),
  name: 'reTier',
  label: 'Tier',
  type: 'text' as const,
  description: 'Fixture description.',
};
const reV1 = extensionFixture({ bindings: [ownedTestFields('company', 'Companies', [reTier])] });
const reV2 = extensionFixture({
  ...reV1,
  version: '2.0.0',
  bindings: [
    ownedTestFields('company', 'Companies', [
      reTier,
      {
        description: 'Fixture description.',
        universalId: reFieldId,
        name: 'reScore',
        label: 'Score',
        type: 'number',
      },
    ]),
  ],
});

// A secret declared, dropped by the next release, then declared again.
const tokenV1 = extensionFixture({ execution: 'standalone', settings: { token: secretSetting } });
const tokenV2 = extensionFixture({ ...tokenV1, version: '2.0.0', settings: {} });
const tokenV3 = extensionFixture({ ...tokenV1, version: '3.0.0' });

// An extension that adds a field to an object the workspace created.
const projectId = randomUUID(),
  budgetId = randomUUID();
const addsToProject = extensionFixture({
  bindings: [
    ownedTestFields('project', 'Projects', [
      {
        description: 'Fixture description.',
        universalId: budgetId,
        name: 'budget',
        label: 'Budget',
        type: 'number',
      },
    ]),
  ],
});

const releases = [
  managed,
  managedNext,
  secretV1,
  secretV2,
  reV1,
  reV2,
  tokenV1,
  tokenV2,
  tokenV3,
  addsToProject,
];
const catalog = new ExtensionCatalog(
  releases.map((manifest) => ({ manifest, actorCeiling: 'integration', runtimeEnabled: true })),
);
const activation = new Set(
  catalog
    .list()
    .filter((r) => r.manifest.universalId === managed.universalId)
    .map((r) => r.digest),
);
let t: TestApp, tokens: RunTokens, broker: SecretBroker;
const queue = () => new ExtensionQueue(t.sql, catalog.runtime);

beforeAll(async () => {
  const keys = await generateKeyPair('EdDSA');
  tokens = new RunTokens({
    issuer: 'https://retainer.test',
    keyId: 'test',
    signingKey: keys.privateKey,
    verificationKey: keys.publicKey,
  });
  broker = new SecretBroker(
    db.connect({ role: 'retainer_secret_broker' }),
    new SecretCipher('v1', new Map([['v1', randomBytes(32)]])),
  );
  t = startTestApp(db, {
    extensionCatalog: catalog,
    extensionActivation: activation,
    extensionSecrets: broker,
    runTokens: tokens,
  });
});

async function workspace() {
  const { workspace, keys } = await t.setupWorkspace(
    { name: `Control ${randomUUID()}` },
    {
      admin: { actor: { type: 'user', id: 'admin' }, scopes: ['admin'] },
      agent: { actor: { type: 'agent', id: 'agent' }, scopes: ['read', 'write', 'schema:write'] },
    },
  );
  return { workspace: workspace.id, keys };
}
async function commit(
  key: string,
  input: Record<string, unknown>,
  receipt: string,
  path = '/v1/extensions',
) {
  const preview = await t.request('/v1/extensions/preview', { key, body: input });
  if (preview.status !== 200) return preview;
  return t.request(path, {
    key,
    body: { ...input, planDigest: preview.body.planDigest },
    headers: { 'Idempotency-Key': receipt },
  });
}
async function installManaged() {
  const w = await workspace();
  const input = {
    registrationId: managed.universalId,
    version: managed.version,
    settings: { enabled: true },
  };
  const installed = await commit(w.keys.admin, input, 'install');
  expect(installed.status, JSON.stringify(installed.body)).toBe(201);
  return { ...w, input, id: installed.body.id as string };
}
async function claim(workspace: string, id: string, kind: string) {
  const [job] =
    await db.owner`select id from extension_jobs where installation_id=${id} and trigger_kind=${kind} and status='queued' order by id limit 1`;
  const claimed = await queue().claim(workspace, job?.id, randomUUID());
  if (!claimed) throw new Error(`no ${kind} job to claim`);
  return claimed;
}
const row = async (id: string) =>
  (
    await db.owner`select state,generation,version,settings_revision from extension_installations where id=${id}`
  )[0];
const deleteSchema = (key: string, operations: unknown[]) =>
  t.request('/v1/schema/changes', { key, body: { operations } });

describe('hosted settings update in place (grant_generation)', () => {
  const change = (h: { id: string; keys: { admin: string } }, expectedRevision: number) =>
    t.request(`/v1/extensions/${h.id}/settings`, {
      key: h.keys.admin,
      method: 'PATCH',
      body: { expectedRevision, settings: { enabled: false } },
    });
  it('re-runs setup at a new generation like an upgrade instead of disabling', async () => {
    const h = await installManaged();
    await queue().complete(await claim(h.workspace, h.id, 'install'), { status: 'succeeded' });
    const before = await t.request(`/v1/extensions/${h.id}`, { key: h.keys.admin });
    expect(before.body.state).toBe('active');
    const changed = await change(h, before.body.settingsRevision);
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({
      state: 'upgrading',
      connectionHealth: 'needs_reconnect',
      generation: before.body.generation + 1,
      grantGeneration: before.body.grantGeneration,
    });
    await queue().complete(await claim(h.workspace, h.id, 'install'), { status: 'succeeded' });
    expect((await row(h.id))?.state).toBe('active');
  });
  it('says whether an update or a settings change stopped a run', async () => {
    const h = await installManaged();
    await queue().complete(await claim(h.workspace, h.id, 'install'), { status: 'succeeded' });
    const [run] = await db.owner`select id from extension_jobs where installation_id=${h.id}`;
    const requeue = () =>
      db.owner`update extension_jobs set status='queued',code=null,available_at=now() where id=${run?.id}`;
    const outcome = async () =>
      (await db.owner`select status,code from extension_jobs where id=${run?.id}`)[0];
    await requeue();
    const { body } = await t.request(`/v1/extensions/${h.id}`, { key: h.keys.admin });
    expect((await change(h, body.settingsRevision)).status).toBe(200);
    expect(await outcome()).toEqual({ status: 'cancelled', code: 'installation_changed' });
    await queue().complete(await claim(h.workspace, h.id, 'install'), { status: 'succeeded' });

    await requeue();
    const registry = new ExtensionCatalog(
      [managed, managedNext].map((manifest) => ({
        manifest,
        actorCeiling: 'integration',
        runtimeEnabled: true,
      })),
    );
    const service = new Extensions(
      t.sql,
      registry,
      broker,
      new Set(registry.list().map((r) => r.digest)),
    );
    const target = {
      registrationId: managed.universalId,
      version: managedNext.version,
      digest: registry.get(managed.universalId, managedNext.version).digest,
    };
    expect(await service.autoUpgrade(h.workspace, h.id, [target])).toBe('upgraded');
    expect(await outcome()).toEqual({ status: 'cancelled', code: 'extension_upgraded' });

    // A run left behind on the old release is stopped when claimed, for the same reason.
    await requeue();
    const upgraded = new ExtensionQueue(t.sql, registry.runtime);
    expect(await upgraded.claim(h.workspace, run?.id, randomUUID())).toBeNull();
    expect(await outcome()).toEqual({ status: 'cancelled', code: 'extension_upgraded' });
  });
  it.each([false, true])(
    'recovers a failed upgrade unless disabled after discovery (disable=%s)',
    async (disable) => {
      const h = await installManaged();
      const fixed = extensionFixture({ ...managedNext, version: '1.2.0' });
      const registry = new ExtensionCatalog(
        [managed, managedNext, fixed].map((manifest) => ({
          manifest,
          actorCeiling: 'integration',
          runtimeEnabled: true,
        })),
      );
      const service = new Extensions(
        t.sql,
        registry,
        broker,
        new Set(registry.list().map((r) => r.digest)),
      );
      const finish = async (status: 'succeeded' | 'failed') => {
        const [pending] =
          await db.owner`select id from extension_jobs where installation_id=${h.id} and status='queued' and trigger_kind='install'`;
        const q = new ExtensionQueue(t.sql, registry.runtime);
        const job = await q.claim(h.workspace, pending?.id, 'recovery');
        if (!job) throw new Error('setup missing');
        await q.complete(job, {
          status,
          ...(status === 'failed' ? { code: 'handler_failed' } : {}),
        });
      };
      await finish('succeeded');
      const target = (version: string) => ({
        registrationId: managed.universalId,
        version,
        digest: registry.get(managed.universalId, version).digest,
      });
      expect(await service.autoUpgrade(h.workspace, h.id, [target(managedNext.version)])).toBe(
        'upgraded',
      );
      await finish('failed');
      expect((await row(h.id))?.state).toBe('disabled');
      const next = target(fixed.version);
      const due =
        await db.owner`select installation_id from retainer_extension_upgrades_due(100,${[next.registrationId]}::uuid[],${[next.digest]}::text[]) where installation_id=${h.id}`;
      expect(due).toHaveLength(1);
      if (disable)
        expect(
          (await t.request(`/v1/extensions/${h.id}/disable`, { key: h.keys.admin, method: 'POST' }))
            .status,
        ).toBe(200);
      expect(await service.autoUpgrade(h.workspace, h.id, [next])).toBe(
        disable ? 'skipped' : 'upgraded',
      );
      if (!disable) await finish('succeeded');
      expect(await row(h.id)).toMatchObject(
        disable
          ? { state: 'disabled', version: managedNext.version }
          : { state: 'active', version: fixed.version },
      );
    },
  );
  it('disables a running installation when no reviewed executable is deployed', async () => {
    const h = await installManaged();
    await queue().complete(await claim(h.workspace, h.id, 'install'), { status: 'succeeded' });
    const before = await t.request(`/v1/extensions/${h.id}`, { key: h.keys.admin });
    const digest = before.body.releaseDigest as string;
    activation.delete(digest);
    try {
      const changed = await change(h, before.body.settingsRevision);
      expect(changed.status).toBe(200);
      expect(changed.body).toMatchObject({
        state: 'disabled',
        settings: { enabled: false },
        generation: before.body.generation + 1,
        grantGeneration: before.body.grantGeneration + 1,
      });
      expect(
        await db.owner`select 1 from extension_jobs where installation_id=${h.id} and status in ('queued','running')`,
      ).toHaveLength(0);
    } finally {
      activation.add(digest);
    }
  });
});

describe('settings while uninstalling (R5)', () => {
  it('refuses a settings change during uninstall and never reverses it under concurrency', async () => {
    const h = await installManaged();
    await queue().complete(await claim(h.workspace, h.id, 'install'), { status: 'succeeded' });
    const settings = (expectedRevision: number) =>
      t.request(`/v1/extensions/${h.id}/settings`, {
        key: h.keys.admin,
        method: 'PATCH',
        body: { expectedRevision, settings: { enabled: false } },
      });
    const [uninstall, change] = await Promise.all([
      t.request(`/v1/extensions/${h.id}/uninstall`, { key: h.keys.admin, method: 'POST' }),
      settings(1),
    ]);
    expect(uninstall?.status).toBe(200);
    expect([200, 409]).toContain(change?.status);
    if (change?.status === 409) expect(change.body.error.code).toBe('installation_disabled');
    const current = await row(h.id);
    expect(current?.state).toBe('uninstalling');
    const refused = await settings(current?.settings_revision as number);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('installation_disabled');
    expect(await row(h.id)).toEqual(current);
    // Cleanup is still queued and completes the uninstall.
    await queue().complete(await claim(h.workspace, h.id, 'uninstall'), { status: 'succeeded' });
    expect((await row(h.id))?.state).toBe('uninstalled');
  });
});

describe('contributed schema (R6a)', () => {
  it('refuses deleting a contributed field or object until the extension is uninstalled', async () => {
    const h = await installManaged();
    await t.request(`/v1/extensions/${h.id}/disable`, { key: h.keys.admin, method: 'POST' });
    for (const operation of [
      { op: 'delete_field', object: 'ticket', field: 'status' },
      { op: 'delete_object', object: 'ticket' },
    ]) {
      const refused = await deleteSchema(h.keys.admin, [operation]);
      expect(refused.status).toBe(422);
      expect(refused.body.error.details.issues[0].message).toContain(`Installation ${h.id}`);
    }
    // Renaming stays workspace-local.
    expect(
      (
        await deleteSchema(h.keys.admin, [
          { op: 'rename_field', object: 'ticket', field: 'status', name: 'stage' },
        ])
      ).status,
    ).toBe(200);
    // An agent's proposal is checked again when a person approves it.
    const proposed = await deleteSchema(h.keys.agent, [
      { op: 'delete_field', object: 'ticket', field: 'stage' },
    ]);
    expect(proposed.status).toBe(422);
    await t.request(`/v1/extensions/${h.id}/uninstall`, { key: h.keys.admin, method: 'POST' });
    expect((await row(h.id))?.state).toBe('uninstalling');
    expect(
      (await deleteSchema(h.keys.admin, [{ op: 'delete_field', object: 'ticket', field: 'stage' }]))
        .status,
    ).toBe(422);
    await queue().complete(await claim(h.workspace, h.id, 'uninstall'), { status: 'succeeded' });
    expect((await row(h.id))?.state).toBe('uninstalled');
    expect(
      (await deleteSchema(h.keys.admin, [{ op: 'delete_field', object: 'ticket', field: 'stage' }]))
        .status,
    ).toBe(200);
  });
  it('serializes deleting a workspace object against an install that adds a field to it', async () => {
    for (let round = 0; round < 3; round++) {
      const w = await workspace();
      // Through the engine directly: the API strips client-chosen universal IDs.
      const created = await inWorkspace(t.sql, w.workspace, (tx) =>
        runSchemaChange(tx, {
          workspaceId: w.workspace,
          actor: { type: 'user', id: 'admin' },
          scopes: ['admin'],
          operations: [
            {
              op: 'create_object',
              object: {
                universalId: projectId,
                nameSingular: 'initiative',
                namePlural: 'initiatives',
                labelSingular: 'Initiative',
                labelPlural: 'Initiatives',
                fields: [{ name: 'name', label: 'Name', type: 'text' }],
                labelField: 'name',
              },
            },
          ],
        }),
      );
      expect(created.status).toBe('applied');
      const input = {
        registrationId: addsToProject.universalId,
        version: addsToProject.version,
        settings: {},
        bindings: {
          project: {
            action: 'existing',
            objects: ['initiative'],
            fields: { budget: { action: 'create' } },
          },
        },
      };
      const preview = await t.request('/v1/extensions/preview', { key: w.keys.admin, body: input });
      expect(preview.status, JSON.stringify(preview.body)).toBe(200);
      const [install, remove] = await Promise.all([
        t.request('/v1/extensions', {
          key: w.keys.admin,
          body: { ...input, planDigest: preview.body.planDigest },
          headers: { 'Idempotency-Key': 'install' },
        }),
        deleteSchema(w.keys.admin, [{ op: 'delete_object', object: 'initiative' }]),
      ]);
      // Exactly one wins; the loser sees the winner's committed schema.
      expect([install.status, remove.status].sort()).toEqual(
        install.status === 201 ? [201, 422] : [200, 409],
      );
      const [object] =
        await db.owner`select status from object_types where universal_id=${projectId} and workspace_id=${w.workspace}`;
      const fields =
        await db.owner`select status from fields where universal_id=${deriveUuid(`${projectId}:${budgetId}`)} and workspace_id=${w.workspace}`;
      if (install.status === 201) {
        expect(remove.body.error.details.issues[0].message).toContain(
          `Installation ${install.body.id}`,
        );
        expect(object?.status).toBe('active');
        expect(fields.map((f) => f.status)).toEqual(['active']);
      } else {
        expect(object?.status).toBe('deprecated');
        expect(fields).toHaveLength(0);
      }
    }
  });
  it('rechecks a proposed delete at approval time', async () => {
    const w = await installManaged();
    const [object] =
      await db.owner`select id from object_types where universal_id=${objectId} and workspace_id=${w.workspace}`;
    expect(object).toBeDefined();
    // A proposal left before the extension was installed is decided afterward.
    const [change] = await db.owner`insert into schema_changes
      (workspace_id,status,request,operations,is_destructive,requested_by)
      values (${w.workspace},'proposed',${db.owner.json([{ op: 'delete_object', object: 'ticket' }])},
        '[]'::jsonb,true,${db.owner.json({ type: 'agent', id: 'agent' })}) returning id`;
    const decided = await t.request(`/v1/schema/changes/${change?.id}/approve`, {
      key: w.keys.admin,
      method: 'POST',
    });
    expect(decided.body.status ?? decided.body.change?.status).toBe('failed');
    expect(
      (await db.owner`select status from object_types where id=${object?.id}`)[0]?.status,
    ).toBe('active');
  });
  it('holds the upgrade if its installed object no longer resolves', async () => {
    const h = await installManaged();
    const run = await claim(h.workspace, h.id, 'install');
    if (!run) throw new Error('setup missing');
    await queue().complete(run, { status: 'succeeded' });
    await db.owner`update object_types set status='deprecated' where universal_id=${objectId} and workspace_id=${h.workspace}`;
    const service = new Extensions(t.sql, catalog, broker, activation);
    expect(await service.autoUpgrade(h.workspace, h.id)).toBe('held');
    const [row] =
      await db.owner`select version,upgrade_held_reason from extension_installations where id=${h.id}`;
    expect(row).toEqual({ version: managed.version, upgrade_held_reason: 'upgrade_conflict' });
  });
});

describe('secrets added by an upgrade (R6b)', () => {
  async function stage(
    key: string,
    name: string,
    version: string,
    installationId?: string,
    registrationId = secretV1.universalId,
  ) {
    const staged = await t.request('/v1/extensions/secrets', {
      key,
      body: {
        registrationId,
        version,
        name,
        value: `${name}-value`,
        ...(installationId ? { installationId } : {}),
      },
    });
    expect(staged.status).toBe(201);
    return staged.body.pendingSecretId as string;
  }
  it('accepts a new required secret on upgrade, but existing secrets still need reconnect', async () => {
    const w = await workspace();
    const base = { registrationId: secretV1.universalId, settings: {} };
    const installed = await commit(
      w.keys.admin,
      {
        ...base,
        version: '1.0.0',
        secretRefs: { apiKey: await stage(w.keys.admin, 'apiKey', '1.0.0') },
      },
      'install',
    );
    expect(installed.status, JSON.stringify(installed.body)).toBe(201);
    const id = installed.body.id as string;
    const service = new Extensions(t.sql, catalog, broker);
    expect(await service.autoUpgrade(w.workspace, id)).toBe('held');
    const detail = await t.request(`/v1/extensions/${id}`, { key: w.keys.admin });
    expect(detail.body.availableUpgrade).toMatchObject({
      reason: 'input_required',
      inputKeys: ['signingKey'],
    });
    const releaseDigest = detail.body.availableUpgrade.digest;
    const submit = (secretRefs: Record<string, string>) =>
      t.request(`/v1/extensions/${id}/upgrade`, {
        key: w.keys.admin,
        body: { releaseDigest, secretRefs },
      });
    const signingKey = await stage(w.keys.admin, 'signingKey', '2.0.0', id);
    const replace = await submit({
      signingKey,
      apiKey: await stage(w.keys.admin, 'apiKey', '2.0.0', id),
    });
    expect(replace.body.error.code).toBe('connection_required');
    const upgraded = await submit({ signingKey });
    expect(upgraded.status).toBe(200);
    expect(upgraded.body).toMatchObject({
      version: '2.0.0',
      secrets: { apiKey: true, signingKey: true },
    });
    const identity = {
      workspaceId: w.workspace,
      installationId: id,
      registrationId: secretV1.universalId,
    };
    expect((await broker.read({ ...identity, name: 'signingKey' })).value).toBe('signingKey-value');
    expect((await broker.read({ ...identity, name: 'apiKey' })).value).toBe('apiKey-value');
  });
  it('never treats a stored secret as new after a release dropped and re-declared it', async () => {
    const w = await workspace();
    const registrationId = tokenV1.universalId,
      base = { registrationId, settings: {} };
    const installed = await commit(
      w.keys.admin,
      {
        ...base,
        version: '1.0.0',
        secretRefs: {
          token: await stage(w.keys.admin, 'token', '1.0.0', undefined, registrationId),
        },
      },
      'install',
    );
    expect(installed.status, JSON.stringify(installed.body)).toBe(201);
    const id = installed.body.id as string;
    const service = new Extensions(t.sql, catalog, broker);
    for (const version of ['2.0.0', '3.0.0']) {
      const digest = catalog.get(registrationId, version).digest;
      expect(
        await service.autoUpgrade(w.workspace, id, [{ registrationId, version, digest }]),
      ).toBe('upgraded');
    }
    const identity = {
      workspaceId: w.workspace,
      installationId: id,
      registrationId,
      name: 'token',
    };
    expect((await broker.read(identity)).value).toBe('token-value');
    // Without a reference the stored secret satisfies the required setting.
    const upgraded = await t.request(`/v1/extensions/${id}`, { key: w.keys.admin });
    expect(upgraded.status).toBe(200);
    expect(upgraded.body).toMatchObject({ version: '3.0.0', secrets: { token: true } });
  });
});

describe('reinstall after the installed release is gone (R6c)', () => {
  it('reinstalls to another compatible release through the additive plan', async () => {
    const w = await workspace();
    const base = { registrationId: reV1.universalId, settings: {} };
    const installed = await commit(w.keys.admin, { ...base, version: '1.0.0' }, 'install');
    expect(installed.status, JSON.stringify(installed.body)).toBe(201);
    const id = installed.body.id as string;
    const bindings = async () =>
      db.owner`select kind,universal_id,element_id from extension_contributions where installation_id=${id} order by universal_id`;
    const before = await bindings();
    await t.request(`/v1/extensions/${id}/uninstall`, { key: w.keys.admin, method: 'POST' });
    expect((await row(id))?.state).toBe('uninstalled');
    // After a server upgrade the catalog no longer carries 1.0.0.
    const bumped = startTestApp(db, {
      extensionCatalog: new ExtensionCatalog([
        { manifest: reV2, actorCeiling: 'integration', runtimeEnabled: true },
      ]),
    });
    const input = { ...base, version: '2.0.0' };
    expect(
      (
        await bumped.request('/v1/extensions/preview', {
          key: w.keys.admin,
          body: { ...input, version: '1.0.0' },
        })
      ).status,
    ).toBe(404);
    const preview = await bumped.request('/v1/extensions/preview', {
      key: w.keys.admin,
      body: input,
    });
    expect(preview.status).toBe(200);
    expect(preview.body.operations).toHaveLength(1);
    const reinstalled = await bumped.request('/v1/extensions', {
      key: w.keys.admin,
      body: { ...input, planDigest: preview.body.planDigest },
      headers: { 'Idempotency-Key': 'reinstall' },
    });
    expect(reinstalled.status).toBe(201);
    expect(reinstalled.body).toMatchObject({ id, version: '2.0.0' });
    const after = await bindings();
    for (const binding of before) expect(after).toContainEqual(binding);
    const [score] = await db.owner`select universal_id from fields where name='reScore'
      and workspace_id=(select workspace_id from extension_installations where id=${id})`;
    expect(after.map((b) => b.universal_id)).toContain(score?.universal_id);
    // Upgrading an uninstalled installation is still refused.
    await bumped.request(`/v1/extensions/${id}/uninstall`, { key: w.keys.admin, method: 'POST' });
    const upgrade = await bumped.request('/v1/extensions/preview', {
      key: w.keys.admin,
      body: { ...input, installationId: id },
    });
    expect(upgrade.body.error.code).toBe('upgrade_conflict');
  });
});

describe('run admission (R12)', () => {
  it('requires write scope for writes and refuses a workspace scheduled for deletion', async () => {
    const h = await installManaged();
    const run = await claim(h.workspace, h.id, 'install');
    const token = await tokens.issue(t.sql, run, managed.universalId, ['read']);
    const caller = await tokens.authenticate(t.sql, token);
    const admit = (write: boolean) =>
      inWorkspace(t.sql, h.workspace, async (tx) => {
        await lockSchemaShared(tx, h.workspace);
        if (!caller.run) throw new Error('missing run');
        return admitRun(tx, h.workspace, caller.run, write, 'runtime');
      });
    await expect(admit(false)).resolves.toMatchObject({ scopes: ['read'] });
    await expect(admit(true)).rejects.toMatchObject({ status: 403, code: 'forbidden' });
    await db.owner`update workspaces set deletion_scheduled_at=now() where id=${h.workspace}`;
    await expect(admit(false)).rejects.toMatchObject({ code: 'installation_disabled' });
    await expect(tokens.authenticate(t.sql, token)).rejects.toMatchObject({
      code: 'installation_disabled',
    });
  });
});
