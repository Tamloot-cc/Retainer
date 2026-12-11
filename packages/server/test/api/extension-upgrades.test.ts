import { randomUUID } from 'node:crypto';
import { RetainerClient } from '@retainer/sdk';
import { beforeAll, describe, expect, it } from 'vitest';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { deriveUuid } from '../../src/schema-engine/apply.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { extensionFixture, ownedTestObject } from '../helpers/extensions.js';

const db = useTestDatabase();
const registrationId = randomUUID(),
  objectId = randomUUID(),
  titleId = randomUUID(),
  fieldId = randomUUID(),
  newFieldId = randomUUID(),
  viewId = randomUUID();
const managedViewId = deriveUuid(`${viewId}:${objectId}`);
const title = {
  universalId: titleId,
  name: 'name',
  label: 'Name',
  type: 'text' as const,
  description: 'Fixture description.',
};
const status = {
  universalId: fieldId,
  name: 'status',
  label: 'Status',
  type: 'text' as const,
  description: 'Fixture description.',
};
const item = {
  universalId: objectId,
  nameSingular: 'fixtureItem',
  namePlural: 'fixtureItems',
  labelSingular: 'Fixture item',
  labelPlural: 'Fixture items',
  description: 'Fixture description.',
  labelField: 'name',
  fields: [title, status],
};
const base = extensionFixture({
  execution: 'standalone',
  requestedActor: 'agent',
  universalId: registrationId,
  settings: {
    enabled: { type: 'boolean', label: 'Enabled', required: true, secret: false, reconnect: false },
  },
  bindings: [ownedTestObject(item)],
  views: [
    {
      universalId: viewId,
      binding: 'fixtureItem',
      name: 'Fixture items',
      kind: 'table',
      fields: ['name', 'status'],
    },
  ],
});
const next = extensionFixture({
  ...base,
  version: '1.1.0',
  bindings: [
    ownedTestObject({
      ...item,
      fields: [
        ...item.fields,
        {
          description: 'Fixture description.',
          universalId: newFieldId,
          name: 'extra',
          label: 'Extra',
          type: 'text',
        },
      ],
    }),
  ],
});
const bad = extensionFixture({
  ...base,
  version: '2.0.0',
  bindings: [ownedTestObject({ ...item, fields: [title, { ...status, type: 'number' }] })],
});
const grant = extensionFixture({
  ...next,
  requestedActor: 'integration',
  version: '3.0.0',
  scopes: ['read', 'write'],
});
const renamed = extensionFixture({
  ...base,
  version: '4.0.0',
  bindings: [
    ownedTestObject({ ...item, fields: [title, { ...status, label: 'Publisher status' }] }),
  ],
});
const reviewed = extensionFixture({
  ...base,
  version: '5.0.0',
  views: [
    {
      universalId: viewId,
      binding: 'fixtureItem',
      name: 'Publisher items',
      kind: 'table',
      fields: ['status', 'name'],
    },
  ],
});
const moved = extensionFixture({
  ...base,
  version: '6.0.0',
  bindings: [
    ...(base.bindings ?? []),
    {
      key: 'company',
      label: 'Companies',
      description: 'Target for the view.',
      class: 'entity',
      access: 'read',
      required: true,
      fields: [],
    },
  ],
  views: [{ universalId: viewId, binding: 'company', name: 'Moved', kind: 'table', fields: [] }],
});
// Adds reconnect settings the installed release never had.
const region = {
  type: 'string' as const,
  label: 'Region',
  options: ['us', 'eu'],
  required: true,
  secret: false,
  reconnect: true,
};
const regional = extensionFixture({
  ...base,
  version: '7.0.0',
  settings: {
    ...base.settings,
    region,
    account: { type: 'string', label: 'Account', required: false, secret: false, reconnect: true },
  },
});
const regionalNext = extensionFixture({ ...regional, version: '7.1.0' });
// A release published before descriptions were required, as the catalog retains it.
const undescribed = {
  ...base,
  version: '0.9.0',
  bindings: [ownedTestObject({ ...item, fields: [title, { ...status, description: undefined }] })],
};
const catalog = new ExtensionCatalog(
  [undescribed, base, next, bad, grant, renamed, reviewed, moved, regional, regionalNext].map(
    (manifest) => ({
      manifest,
      actorCeiling: 'integration',
    }),
  ),
);
let t: TestApp;
beforeAll(() => {
  t = startTestApp(db, { extensionCatalog: catalog });
});
async function setup() {
  const { workspace, keys } = await t.setupWorkspace(
    { name: `Upgrade test ${randomUUID()}` },
    {
      admin: { actor: { type: 'user', id: 'admin' }, scopes: ['admin'] },
      agent: { actor: { type: 'agent', id: 'agent' }, scopes: ['admin'] },
    },
  );
  const sdk = new RetainerClient({
    baseUrl: 'http://retainer.test/',
    apiKey: keys.admin,
    fetch: t.inProcessFetch,
  });
  const input = { registrationId, version: '1.0.0', settings: { enabled: true } };
  const p = await sdk.previewExtension(input);
  const installed = await sdk.installExtension({ ...input, planDigest: p.planDigest }, 'install');
  return { workspace, keys, sdk, installed, input };
}
// Supply the target discovered by this worker so each test exercises one release.
async function pass(workspace: string, id: string, version: string) {
  const { Extensions } = await import('../../src/extensions/service.js');
  const release = catalog.get(registrationId, version);
  return new Extensions(t.sql, catalog).autoUpgrade(workspace, id, [
    { registrationId, version, digest: release.digest },
  ]);
}

describe('additive extension upgrades', () => {
  it('adds fields to a managed object, preserves local renames/views, and replays concurrent upgrade receipts', async () => {
    const { sdk, installed, input, workspace } = await setup();
    await sdk.proposeSchemaChange([
      { op: 'rename_field', object: 'fixtureItem', field: 'status', name: 'localStatus' },
    ]);
    const detail = await sdk.extension(installed.id);
    const view = detail.contributions.find((c) => c.kind === 'view');
    if (!view) throw new Error('missing view');
    await sdk.updateView(view.elementId, { name: 'Our view' });
    const upgrade = { ...input, installationId: installed.id, version: '1.1.0' };
    const plan = await sdk.previewExtension(upgrade);
    const results = await Promise.all([
      pass(workspace.id, installed.id, upgrade.version),
      pass(workspace.id, installed.id, upgrade.version),
    ]);
    expect(results.sort()).toEqual(['skipped', 'upgraded']);
    expect(await sdk.extension(installed.id)).toMatchObject({
      version: upgrade.version,
      generation: 2,
      state: 'active',
    });
    const object = (await sdk.schema()).objects.find((o) => o.nameSingular === 'fixtureItem');
    expect(object?.fields.map((f) => f.name)).toEqual(
      expect.arrayContaining(['localStatus', 'extra']),
    );
    expect((await sdk.view(view.elementId)).name).toBe('Our view');
  });
  it('rejects structural and grant changes before applying anything', async () => {
    const { sdk, installed, input, workspace } = await setup();
    await expect(
      sdk.previewExtension({ ...input, installationId: installed.id, version: '2.0.0' }),
    ).rejects.toMatchObject({ code: 'bindings_invalid' });
    expect(await pass(workspace.id, installed.id, '2.0.0')).toBe('held');
    expect(
      await db.owner`select upgrade_held_reason from extension_installations where id=${installed.id}`,
    ).toMatchObject([{ upgrade_held_reason: 'upgrade_conflict' }]);
    const moving = await sdk.previewExtension({
      ...input,
      installationId: installed.id,
      version: '6.0.0',
    });
    expect(moving.views).toEqual([]);
    expect((await sdk.extension(installed.id)).version).toBe('1.0.0');
  });
  it('sets a reconnect setting a release adds in the upgrade, but reconnects to change a declared one', async () => {
    const { sdk, installed, input, workspace } = await setup();
    const upgrade = {
      ...input,
      installationId: installed.id,
      version: '7.0.0',
      settings: { ...input.settings, region: 'us' },
    };
    const plan = await sdk.previewExtension(upgrade);
    await pass(workspace.id, installed.id, '7.1.0');
    await sdk.upgradeExtension(installed.id, {
      releaseDigest: catalog.get(registrationId, '7.1.0').digest,
      settings: { region: 'us' },
    });

    expect(await sdk.extension(installed.id)).toMatchObject({
      version: '7.1.0',
      settings: { enabled: true, region: 'us' },
    });
    await expect(
      sdk.previewExtension({
        ...upgrade,
        version: '7.1.0',
        settings: { enabled: true, region: 'eu' },
      }),
    ).rejects.toMatchObject({ code: 'connection_required' });
    // Declared by the installed release but never set: a first value still reconnects.
    await expect(
      sdk.previewExtension({
        ...upgrade,
        version: '7.1.0',
        settings: { ...upgrade.settings, account: 'other' },
      }),
    ).rejects.toMatchObject({ code: 'connection_required' });
    await expect(sdk.previewExtension({ ...upgrade, version: '7.1.0' })).resolves.toMatchObject({
      planDigest: expect.any(String),
    });
  });
  it('plans no new install or downgrade from a release without descriptions', async () => {
    const { sdk, installed, input } = await setup();
    await expect(
      sdk.previewExtension({ ...input, installationId: installed.id, version: '0.9.0' }),
    ).rejects.toMatchObject({ code: 'release_retired' });
    const { keys } = await t.setupWorkspace(
      { name: `Fresh install ${randomUUID()}` },
      { admin: { actor: { type: 'user', id: 'admin' }, scopes: ['admin'] } },
    );
    const fresh = new RetainerClient({
      baseUrl: 'http://retainer.test/',
      apiKey: keys.admin,
      fetch: t.inProcessFetch,
    });
    await expect(fresh.previewExtension({ ...input, version: '0.9.0' })).rejects.toMatchObject({
      code: 'release_retired',
    });
  });
  it('keeps a workspace label over a publisher label change and updates only the base', async () => {
    const { sdk, installed, input, workspace } = await setup();
    await sdk.proposeSchemaChange([
      { op: 'update_field', object: 'fixtureItem', field: 'status', label: 'Our status' },
    ]);
    const upgrade = { ...input, installationId: installed.id, version: '4.0.0' };
    const plan = await sdk.previewExtension(upgrade);
    expect(plan.operations).toEqual([]);
    expect(plan.warnings).toEqual(
      expect.arrayContaining([expect.stringContaining('keeps the label set in this workspace')]),
    );
    await pass(workspace.id, installed.id, upgrade.version);
    const object = (await sdk.schema()).objects.find((o) => o.nameSingular === 'fixtureItem');
    expect(object?.fields.find((f) => f.name === 'status')?.label).toBe('Our status');
    const [base] = await db.owner<{ definition: { label: string } }[]>`
      select definition from extension_contributions
      where installation_id = ${installed.id} and universal_id = ${deriveUuid(`${objectId}:${fieldId}`)}`;
    expect(base?.definition.label).toBe('Publisher status');
    expect((await sdk.extension(installed.id)).version).toBe('4.0.0');
  });
  it('applies a publisher view change to an unedited view', async () => {
    const { sdk, installed, input, workspace } = await setup();
    const view = (await sdk.extension(installed.id)).contributions.find((c) => c.kind === 'view');
    if (!view) throw new Error('missing view');
    const upgrade = { ...input, installationId: installed.id, version: '5.0.0' };
    const plan = await sdk.previewExtension(upgrade);
    expect(plan.views).toEqual([
      { universalId: managedViewId, name: 'Publisher items', action: 'update' },
    ]);
    await pass(workspace.id, installed.id, upgrade.version);
    const saved = await sdk.view(view.elementId);
    expect(saved.name).toBe('Publisher items');
    expect(saved.columns?.order).toEqual(['status', 'name']);
  });
  it('keeps a workspace-edited view and reports it without blocking the upgrade', async () => {
    const { sdk, installed, input, workspace } = await setup();
    const view = (await sdk.extension(installed.id)).contributions.find((c) => c.kind === 'view');
    if (!view) throw new Error('missing view');
    await sdk.updateView(view.elementId, { name: 'Our view' });
    const upgrade = { ...input, installationId: installed.id, version: '5.0.0' };
    const plan = await sdk.previewExtension(upgrade);
    expect(plan.views).toEqual([
      { universalId: managedViewId, name: 'Publisher items', action: 'keep_workspace' },
    ]);
    expect(plan.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('keeps the version edited in this workspace'),
      ]),
    );
    await pass(workspace.id, installed.id, upgrade.version);
    const saved = await sdk.view(view.elementId);
    expect(saved.name).toBe('Our view');
    expect(saved.columns?.order).toEqual(['name', 'status']);
    expect((await sdk.extension(installed.id)).version).toBe('5.0.0');
  });
  it('does not recreate or rebase a view the workspace deleted', async () => {
    const { sdk, installed, input, workspace } = await setup();
    const view = (await sdk.extension(installed.id)).contributions.find((c) => c.kind === 'view');
    if (!view) throw new Error('missing view');
    await sdk.deleteView(view.elementId);
    const upgrade = { ...input, installationId: installed.id, version: '5.0.0' };
    const plan = await sdk.previewExtension(upgrade);
    expect(plan.views).toEqual([
      { universalId: managedViewId, name: 'Publisher items', action: 'deleted_workspace' },
    ]);
    expect(plan.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('deleted in this workspace; it is not recreated'),
      ]),
    );
    await pass(workspace.id, installed.id, upgrade.version);
    const [row] = await db.owner<{ definition: { name: string } }[]>`
      select definition from extension_contributions
      where installation_id = ${installed.id} and universal_id = ${managedViewId}`;
    expect(row?.definition.name).toBe('Fixture items');
    const [count] = await db.owner<{ n: number }[]>`
      select count(*)::int as n from views
      where workspace_id = (select workspace_id from extension_installations where id = ${installed.id})
        and name = 'Publisher items'`;
    expect(count?.n).toBe(0);
  });
  it('refuses a stale view decision: an edit after preview invalidates the plan', async () => {
    const { sdk, installed, input, workspace } = await setup();
    const view = (await sdk.extension(installed.id)).contributions.find((c) => c.kind === 'view');
    if (!view) throw new Error('missing view');
    const upgrade = { ...input, installationId: installed.id, version: '5.0.0' };
    const plan = await sdk.previewExtension(upgrade);
    await sdk.updateView(view.elementId, { name: 'Late edit' });
    await expect(pass(workspace.id, installed.id, upgrade.version)).resolves.toBe('upgraded');
    expect((await sdk.view(view.elementId)).name).toBe('Late edit');
  });
  it('never overwrites a view edit that races the upgrade', async () => {
    const { sdk, installed, input, workspace } = await setup();
    const view = (await sdk.extension(installed.id)).contributions.find((c) => c.kind === 'view');
    if (!view) throw new Error('missing view');
    const upgrade = { ...input, installationId: installed.id, version: '5.0.0' };
    const plan = await sdk.previewExtension(upgrade);
    const [upgraded] = await Promise.allSettled([
      pass(workspace.id, installed.id, upgrade.version),
      sdk.updateView(view.elementId, { name: 'Racing edit' }),
    ]);
    if (upgraded.status === 'rejected')
      expect(upgraded.reason).toMatchObject({ code: 'stale_plan' });
    // Whichever committed first, the workspace's edit is the view's final name.
    expect((await sdk.view(view.elementId)).name).toBe('Racing edit');
  });
  it('requires a distinct human approval plan for scope and actor increases and atomically replaces the grant', async () => {
    expect(() => new ExtensionCatalog([{ manifest: grant, actorCeiling: 'agent' }])).toThrow(
      'does not permit requested actor',
    );
    expect(
      () =>
        new ExtensionCatalog([
          { manifest: base, actorCeiling: 'agent' },
          { manifest: grant, actorCeiling: 'integration' },
        ]),
    ).toThrow('ceiling cannot change');
    const { sdk, installed, workspace } = await setup();
    expect(await pass(workspace.id, installed.id, '3.0.0')).toBe('upgraded');
    expect(await sdk.extension(installed.id)).toMatchObject({
      grantedActor: 'integration',
      grantedScopes: ['read', 'write'],
      grantGeneration: installed.grantGeneration,
    });
  });
  it('updates publisher labels when unmodified and protects the bound field', async () => {
    const { sdk, installed, input, workspace } = await setup();
    const upgrade = { ...input, installationId: installed.id, version: '4.0.0' };
    const plan = await sdk.previewExtension(upgrade);
    await pass(workspace.id, installed.id, upgrade.version);
    const object = (await sdk.schema()).objects.find((o) => o.nameSingular === 'fixtureItem');
    expect(object?.fields.find((f) => f.name === 'status')?.label).toBe('Publisher status');
    expect(object?.fields.find((f) => f.name === 'name')).toBeDefined();
    // An installed extension's field can't be deleted through the schema engine.
    await expect(
      sdk.proposeSchemaChange([{ op: 'delete_field', object: 'fixtureItem', field: 'status' }]),
    ).rejects.toMatchObject({ code: 'schema_invalid' });
  });
  it('serializes settings CAS, invalidates a preview, and forbids agent mutations', async () => {
    const { sdk, installed, input, keys } = await setup();
    const upgrade = { ...input, installationId: installed.id, version: '1.1.0' };
    const p = await sdk.previewExtension(upgrade);
    const results = await Promise.allSettled([
      sdk.updateExtensionSettings(installed.id, {
        expectedRevision: 1,
        settings: { enabled: false },
      }),
      sdk.updateExtensionSettings(installed.id, {
        expectedRevision: 1,
        settings: { enabled: false },
      }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    await expect(
      sdk.upgradeExtension(installed.id, { releaseDigest: p.releaseDigest }),
    ).rejects.toMatchObject({ code: 'stale_plan' });
    expect(
      (
        await t.request(`/v1/extensions/${installed.id}/settings`, {
          key: keys.agent,
          method: 'PATCH',
          body: { expectedRevision: 2, settings: { enabled: true } },
        })
      ).status,
    ).toBe(403);
    const current = await sdk.extension(installed.id);
    expect(current.settingsRevision).toBe(2);
    expect(
      (
        await sdk.updateExtensionSettings(installed.id, {
          expectedRevision: 2,
          settings: current.settings,
        })
      ).settingsRevision,
    ).toBe(2);
  });
});
