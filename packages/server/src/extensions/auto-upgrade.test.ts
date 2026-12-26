import { randomUUID } from 'node:crypto';
import { defineExtension, type ExtensionManifest } from '@retainer/extension';
import { describe, expect, it } from 'vitest';
import {
  autoUpgradeDue,
  availableUpgrade,
  type UpgradeCandidate,
  upgradeSettings,
  upgradeTargets,
} from './auto-upgrade.js';

const id = randomUUID();
const fn = {
  universalId: randomUUID(),
  name: 'sync',
  description: 'Sync',
  handlerDigest: 'b'.repeat(64),
  trigger: { kind: 'job' as const },
  inputSchema: { type: 'object' as const, additionalProperties: false as const },
  timeoutSeconds: 120,
};
const manifest = (overrides: Partial<ExtensionManifest> = {}) =>
  defineExtension({
    manifestVersion: 1,
    universalId: id,
    name: 'fixture',
    version: '1.0.0',
    description: 'Fixture',
    packageDigest: 'a'.repeat(64),
    serverRange: '>=0.1.0 <0.2.0',
    runtimeVersion: 'node24',
    protocolVersion: 1,
    execution: 'hosted',
    requestedActor: 'agent',
    scopes: ['read'],
    connection: 'workspace',
    createPeople: 'never',
    onSourceDelete: 'keep',
    settings: {},

    views: [],
    functions: [fn],
    ...overrides,
  });
describe('upgradeTargets', () => {
  const release = (version: string) => ({ manifest: manifest({ version }), digest: version });
  it('picks the newest release of each registration', () => {
    const targets = upgradeTargets(
      [release('1.0.9'), release('1.0.10'), release('1.0.2')],
      () => true,
    );
    expect(targets).toEqual([{ registrationId: id, version: '1.0.10', digest: '1.0.10' }]);
  });
  it('waits when the newest release is not runnable instead of choosing an older one', () => {
    const targets = upgradeTargets(
      [release('1.0.1'), release('1.0.2')],
      (r) => r.manifest.version !== '1.0.2',
    );
    expect(targets).toEqual([]);
  });
});

const target = { registrationId: id, version: '1.1.0', digest: 'new' };
const row: UpgradeCandidate = {
  registration_id: id,
  version: '1.0.0',
  state: 'active',
  release_digest: 'old',
  upgrade_held_digest: null,
};

it('reports only a stopped target and retries a newer digest', () => {
  for (const reason of ['downgraded', 'input_required', 'upgrade_conflict', 'ai_review_required']) {
    const held = { ...row, upgrade_held_digest: target.digest, upgrade_held_reason: reason };
    expect(availableUpgrade(held, [target])).toEqual({
      version: target.version,
      digest: target.digest,
      reason,
    });
    expect(autoUpgradeDue(held, target)).toBe(false);
    expect(autoUpgradeDue(held, { ...target, digest: 'newer' })).toBe(true);
  }
  expect(availableUpgrade(row, [target])).toBeUndefined();
});

it('recovers only installations disabled by upgrade setup', () => {
  expect(autoUpgradeDue({ ...row, state: 'disabled' }, target)).toBe(false);
  expect(autoUpgradeDue({ ...row, state: 'disabled', upgrade_setup_failed: true }, target)).toBe(
    true,
  );
});

it('drops removed settings, uses defaults, and requests replacements for invalid retained settings', () => {
  const setting = {
    type: 'string' as const,
    required: true,
    secret: false,
    reconnect: false,
    label: 'Region',
    default: 'us',
  };
  const release = manifest({ settings: { region: setting, market: setting } });
  expect(upgradeSettings(release, { region: false, retired: true }, [])).toEqual({
    settings: { market: 'us' },
    missing: ['region'],
  });
});

it('requests a replacement when the stored contact policy exceeds the new ceiling', () => {
  const release = manifest({
    createPeople: 'contacted_first',
    settings: {
      createPeople: {
        type: 'string',
        required: true,
        secret: false,
        reconnect: false,
        label: 'Create people',
      },
    },
  });
  expect(upgradeSettings(release, { createPeople: 'everyone' }, [])).toEqual({
    settings: {},
    missing: ['createPeople'],
  });
  expect(upgradeSettings(release, { createPeople: 'never' }, [])).toEqual({
    settings: { createPeople: 'never' },
    missing: [],
  });
});

it('keeps importing only known people when the former switch becomes a policy', () => {
  const release = manifest({
    createPeople: 'everyone',
    settings: {
      createPeople: {
        type: 'string',
        required: true,
        secret: false,
        reconnect: false,
        label: 'Which meetings to import',
        options: ['everyone', 'never', 'known_only'],
      },
    },
  });
  const upgraded = (onlyKnownPeople: boolean) =>
    upgradeSettings(release, { createPeople: 'everyone', onlyKnownPeople }, []);
  expect(upgraded(true)).toEqual({ settings: { createPeople: 'known_only' }, missing: [] });
  expect(upgraded(false)).toEqual({ settings: { createPeople: 'everyone' }, missing: [] });
});
