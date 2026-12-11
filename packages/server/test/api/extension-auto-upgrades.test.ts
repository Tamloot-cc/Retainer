import { randomUUID } from 'node:crypto';
import { RetainerClient } from '@retainer/sdk';
import { beforeAll, describe, expect, it } from 'vitest';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { Extensions } from '../../src/extensions/service.js';
import { ChangeMaintenance } from '../../src/worker/changes.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { extensionFixture } from '../helpers/extensions.js';

const db = useTestDatabase();
const enabled = {
  type: 'boolean' as const,
  label: 'Enabled',
  required: true,
  secret: false,
  reconnect: false,
};
/** A standalone release is active as soon as it is approved and always runnable. */
const release = (universalId: string, version: string, overrides = {}) =>
  extensionFixture({
    universalId,
    version,
    execution: 'standalone',
    requestedActor: 'agent',
    settings: { enabled },
    ...overrides,
  });

// One registration per scenario, so each test reads its own newest release.
const same = randomUUID(),
  wider = randomUUID(),
  setting = randomUUID(),
  disabled = randomUUID(),
  racing = randomUUID(),
  downgrade = randomUUID(),
  standalone = randomUUID(),
  stuck = randomUUID(),
  ahead = randomUUID(),
  later = randomUUID(),
  behind = randomUUID(),
  hosted = randomUUID(),
  reportSame = randomUUID(),
  reportWider = randomUUID(),
  reportBack = randomUUID();
const releases = [
  release(same, '1.0.0'),
  // Only the version differs: the build bumps it on every commit to main.
  release(same, '1.0.10'),
  release(wider, '1.0.0'),
  release(wider, '1.0.1', { scopes: ['read', 'write'] }),
  release(setting, '1.0.0'),
  release(setting, '1.0.1', {
    settings: {
      enabled,
      region: { type: 'string', label: 'Region', required: true, secret: false, reconnect: false },
    },
  }),
  release(disabled, '1.0.0'),
  release(disabled, '1.0.1'),
  release(racing, '1.0.0'),
  release(racing, '1.0.1'),
  release(downgrade, '1.0.0'),
  release(downgrade, '1.0.1'),
  release(ahead, '1.0.0'),
  release(ahead, '1.0.1'),
  release(later, '1.0.0'),
  release(later, '1.0.1'),
  release(stuck, '1.0.0'),
  release(stuck, '1.0.1'),
  release(behind, '1.0.0'),
  release(behind, '1.0.1'),
  release(standalone, '1.0.0'),
  release(standalone, '1.0.1'),
  release(hosted, '1.0.0', { execution: 'hosted' }),
  release(hosted, '1.0.1', { execution: 'hosted' }),
  release(reportSame, '1.0.0'),
  release(reportSame, '1.0.1'),
  release(reportWider, '1.0.0'),
  release(reportWider, '1.0.1', { scopes: ['read', 'write'] }),
  release(reportBack, '1.0.0'),
  release(reportBack, '1.0.1'),
];
const catalog = new ExtensionCatalog(
  releases.map((manifest) => ({ manifest, actorCeiling: 'agent', runtimeEnabled: true })),
);

let t: TestApp;
let extensions: Extensions;
let executorSql: ReturnType<typeof db.connect>;
const discovery = () => executorSql;
beforeAll(() => {
  t = startTestApp(db, { extensionCatalog: catalog });
  executorSql = db.connect({ role: 'retainer_executor', max: 1 });
  // No hosted executable is deployed: hosted releases are never a target.
  extensions = new Extensions(
    db.connect({ role: RUNTIME_ROLE, max: 4 }),
    catalog,
    undefined,
    new Set(),
  );
});

async function install(registrationId: string) {
  const { workspace, keys } = await t.setupWorkspace(
    { name: `Auto upgrade ${randomUUID()}` },
    { admin: { actor: { type: 'user', id: 'admin' }, scopes: ['admin'] } },
  );
  const sdk = new RetainerClient({
    baseUrl: 'http://retainer.test/',
    apiKey: keys.admin,
    fetch: t.inProcessFetch,
  });
  const input = { registrationId, version: '1.0.0', settings: { enabled: true } };
  const plan = await sdk.previewExtension(input);
  const installed = await sdk.installExtension(
    { ...input, planDigest: plan.planDigest },
    'install',
  );
  return { sdk, installed, workspaceId: workspace.id };
}
const row = async (id: string) => {
  const [found] = await db.owner<
    {
      version: string;
      state: string;
      generation: number;
      upgrade_held_digest: string | null;
      upgrade_held_reason: string | null;
    }[]
  >`select version, state, generation, upgrade_held_digest, upgrade_held_reason
    from extension_installations where id = ${id}`;
  if (!found) throw new Error('installation missing');
  return found;
};

describe('automatic extension upgrades', () => {
  it('upgrades on its own when only the version changes, once', async () => {
    const { installed } = await install(same);
    expect(installed).toMatchObject({ version: '1.0.0', state: 'active' });
    const before = await row(installed.id);
    const first = await extensions.upgradeDue(discovery());
    expect(first.upgraded).toBeGreaterThanOrEqual(1);
    const after = await row(installed.id);
    expect(after).toMatchObject({ version: '1.0.10', state: 'active', upgrade_held_digest: null });
    expect(after.generation).toBe(before.generation + 1);
    // Recorded as the server's own work, not a person's approval.
    const [receipt] = await db.owner<{ key: string }[]>`
      select key from extension_receipts where installation_id = ${installed.id} and key like 'auto-upgrade:%'`;
    expect(receipt).toBeDefined();
    // Already on the newest release: the next pass does not touch it.
    await extensions.upgradeDue(discovery());
    expect((await row(installed.id)).generation).toBe(after.generation);
  });

  it('adopts wider scopes and does not repeat the upgrade', async () => {
    const { installed, workspaceId } = await install(wider);
    await extensions.upgradeDue(discovery());
    const held = await row(installed.id);
    expect(held).toMatchObject({ version: '1.0.1', state: 'active', upgrade_held_digest: null });
    expect(await extensions.autoUpgrade(workspaceId, installed.id)).toBe('skipped');
  });

  it('holds an upgrade that adds a setting and leaves the installed release running', async () => {
    const { installed } = await install(setting);
    await extensions.upgradeDue(discovery());
    const held = await row(installed.id);
    expect(held).toMatchObject({ version: '1.0.0', state: 'active' });
    expect(held.upgrade_held_digest).toBe(catalog.get(setting, '1.0.1').digest);
    const [due] = await discovery()<{ count: number }[]>`
      select count(*)::int as count from retainer_extension_upgrades_due(1000,
        ${[setting]}::uuid[], ${[catalog.get(setting, '1.0.1').digest]}::text[])
      where installation_id = ${installed.id}`;
    expect(due?.count).toBe(0);
  });

  it('adopts a release after its predecessor leaves the catalog and ends its standalone credentials', async () => {
    const h = await install(standalone);
    const issued = await h.sdk.createExtensionKey(h.installed.id, {
      expectedGeneration: h.installed.generation,
      scopes: ['read'],
    });
    const latest = catalog.get(standalone, '1.0.1');
    const onlyLatest = new ExtensionCatalog([
      { manifest: latest.manifest, actorCeiling: 'agent', runtimeEnabled: true },
    ]);
    expect(await new Extensions(t.sql, onlyLatest).autoUpgrade(h.workspaceId, h.installed.id)).toBe(
      'upgraded',
    );
    expect((await row(h.installed.id)).version).toBe('1.0.1');
    expect((await t.request('/v1/me', { key: issued.key })).status).toBe(401);
  });

  it('leaves a disabled installation alone', async () => {
    const { sdk, installed } = await install(disabled);
    await sdk.disableExtension(installed.id);
    await extensions.upgradeDue(discovery());
    expect(await row(installed.id)).toMatchObject({ version: '1.0.0', state: 'disabled' });
  });

  it('upgrades exactly once when two passes race', async () => {
    const { installed, workspaceId } = await install(racing);
    const before = await row(installed.id);
    const outcomes = await Promise.all([
      extensions.autoUpgrade(workspaceId, installed.id),
      extensions.autoUpgrade(workspaceId, installed.id),
    ]);
    expect(outcomes.sort()).toEqual(['skipped', 'upgraded']);
    const after = await row(installed.id);
    expect(after).toMatchObject({ version: '1.0.1', state: 'active' });
    expect(after.generation).toBe(before.generation + 1);
  });

  it("keeps a person's move back to an older release", async () => {
    const { sdk, installed } = await install(downgrade);
    await extensions.upgradeDue(discovery());
    expect((await row(installed.id)).version).toBe('1.0.1');
    // 1.0.1 is broken: an admin moves back to 1.0.0.
    await sdk.upgradeExtension(installed.id, {
      releaseDigest: catalog.get(downgrade, '1.0.0').digest,
      rollback: true,
    });
    const moved = await row(installed.id);
    expect(moved).toMatchObject({
      version: '1.0.0',
      upgrade_held_digest: catalog.get(downgrade, '1.0.1').digest,
    });
    // The next pass neither undoes the choice nor fails on the earlier receipt.
    expect((await extensions.upgradeDue(discovery())).failed).toBe(0);
    expect(await row(installed.id)).toMatchObject({
      version: '1.0.0',
      generation: moved.generation,
    });
  });

  it('runs from change maintenance where no executor does', async () => {
    const { installed } = await install(standalone);
    const maintenance = new ChangeMaintenance(
      db.connect({ role: RUNTIME_ROLE, max: 2 }),
      discovery(),
      undefined,
      extensions,
    );
    await maintenance.tick();
    expect((await row(installed.id)).version).toBe('1.0.1');
  });

  it('moves a failing installation behind the others', async () => {
    const failing = await install(stuck);
    const waiting = await install(behind);
    // Only these two are due; the failing one is older, so it comes first.
    const only = extensions
      .upgradeTargets()
      .filter((t) => ([stuck, behind] as string[]).includes(t.registrationId));
    class Failing extends Extensions {
      override upgradeTargets() {
        return only;
      }
      override async autoUpgrade(workspaceId: string, installationId: string) {
        if (installationId === failing.installed.id) throw new Error('provider exploded');
        return super.autoUpgrade(workspaceId, installationId, only);
      }
    }
    const flaky = new Failing(
      db.connect({ role: RUNTIME_ROLE, max: 2 }),
      catalog,
      undefined,
      new Set(),
    );
    expect(await flaky.upgradeDue(discovery(), 1)).toMatchObject({ failed: 1, upgraded: 0 });
    expect(await flaky.upgradeDue(discovery(), 1)).toMatchObject({ failed: 0, upgraded: 1 });
    expect((await row(waiting.installed.id)).version).toBe('1.0.1');
    expect((await row(failing.installed.id)).version).toBe('1.0.0');
  });

  it('moves a skipped installation behind the others', async () => {
    const newer = await install(ahead);
    const waiting = await install(later);
    // A rolled-back catalog: the target is older than what is installed.
    await db.owner`update extension_installations set version = '9.0.0' where id = ${newer.installed.id}`;
    const only = extensions
      .upgradeTargets()
      .filter((t) => ([ahead, later] as string[]).includes(t.registrationId));
    class Narrow extends Extensions {
      override upgradeTargets() {
        return only;
      }
    }
    const narrow = new Narrow(
      db.connect({ role: RUNTIME_ROLE, max: 2 }),
      catalog,
      undefined,
      new Set(),
    );
    expect(await narrow.upgradeDue(discovery(), 1)).toMatchObject({ upgraded: 0, failed: 0 });
    expect(await narrow.upgradeDue(discovery(), 1)).toMatchObject({ upgraded: 1 });
    expect((await row(waiting.installed.id)).version).toBe('1.0.1');
  });

  it('reenables the installed release while a newer release needs input', async () => {
    const { sdk, installed } = await install(setting);
    await sdk.disableExtension(installed.id);
    await sdk.enableExtension(installed.id);
    expect(await sdk.extension(installed.id)).toMatchObject({
      state: 'active',
      version: '1.0.0',
      availableUpgrade: { reason: 'input_required' },
    });
  });

  it('applies a reconnect setting default after the installed release leaves the catalog', async () => {
    const { workspaceId, sdk, installed } = await install(same);
    const newest = release(same, '2.0.0', {
      settings: {
        enabled,
        region: {
          type: 'string',
          label: 'Region',
          required: false,
          secret: false,
          reconnect: true,
          default: 'us',
        },
      },
    });
    const onlyNewest = new ExtensionCatalog([{ manifest: newest, actorCeiling: 'agent' }]);
    expect(await new Extensions(t.sql, onlyNewest).autoUpgrade(workspaceId, installed.id)).toBe(
      'upgraded',
    );
    expect(await sdk.extension(installed.id)).toMatchObject({
      version: '2.0.0',
      settings: { region: 'us' },
    });
  });

  it('never targets a release that is not deployed', () => {
    expect(extensions.upgradeTargets().map((target) => target.registrationId)).not.toContain(
      hosted,
    );
  });
});

describe('the upgrade an installation reports', () => {
  const reported = async (sdk: RetainerClient, id: string) => {
    const listed = (await sdk.extensions()).installations.find((i) => i.id === id);
    const read = await sdk.extension(id);
    // The list and the single read say the same.
    expect(read.availableUpgrade).toEqual(listed?.availableUpgrade);
    return read.availableUpgrade;
  };

  it('never reports a release that is not deployed', async () => {
    const { sdk, installed } = await install(hosted);
    // Not deployed either, so it stays off; the catalog still lists 1.0.1.
    expect(installed.state).toBe('disabled');
    expect(await reported(sdk, installed.id)).toBeUndefined();
  });

  it('omits code-only releases from the list of held upgrades', async () => {
    const { sdk, installed } = await install(reportSame);
    expect(await reported(sdk, installed.id)).toBeUndefined();
    await extensions.upgradeDue(discovery());
    expect((await row(installed.id)).version).toBe('1.0.1');
    expect(await reported(sdk, installed.id)).toBeUndefined();
  });

  it('omits a wider release before and after automatic adoption', async () => {
    const { sdk, installed } = await install(reportWider);
    expect(await reported(sdk, installed.id)).toBeUndefined();
    await extensions.upgradeDue(discovery());
    expect(await row(installed.id)).toMatchObject({ version: '1.0.1', upgrade_held_digest: null });
    expect(await reported(sdk, installed.id)).toBeUndefined();
  });

  it('reports the newer release as needing approval after an admin moves back', async () => {
    const { sdk, installed } = await install(reportBack);
    await extensions.upgradeDue(discovery());
    expect((await row(installed.id)).version).toBe('1.0.1');
    await sdk.upgradeExtension(installed.id, {
      releaseDigest: catalog.get(reportBack, '1.0.0').digest,
      rollback: true,
    });
    expect(await row(installed.id)).toMatchObject({
      version: '1.0.0',
      upgrade_held_reason: 'downgraded',
    });
    // Code-only, but an admin chose the older release: not automatic.
    expect(await reported(sdk, installed.id)).toEqual({
      version: '1.0.1',
      digest: catalog.get(reportBack, '1.0.1').digest,
      reason: 'downgraded',
    });
    // Moving forward again by hand clears the hold and its reason.
    await sdk.upgradeExtension(installed.id, {
      releaseDigest: catalog.get(reportBack, '1.0.1').digest,
    });
    expect(await row(installed.id)).toMatchObject({
      version: '1.0.1',
      upgrade_held_digest: null,
      upgrade_held_reason: null,
    });
    expect(await reported(sdk, installed.id)).toBeUndefined();
  });
});
