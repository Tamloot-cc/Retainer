import { randomUUID } from 'node:crypto';
import { defineExtension, type ExtensionManifest } from '@retainer/extension';
import { describe, expect, it } from 'vitest';
import {
  availableUpgrade,
  contractHash,
  holdReason,
  type UpgradeCandidate,
  upgradeEligibility,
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
const base = {
  previous: manifest(),
  next: manifest({ version: '1.0.1' }),
  schemaOperations: 0,
  viewActions: ['retain'],
  storedPlan: { outputs: {} },
  plannedPlan: { outputs: {} },
};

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

describe('holdReason', () => {
  it('holds a release that adds model use: more access for an admin to approve (model calls spec 3.1)', () => {
    expect(
      holdReason({
        ...base,
        next: manifest({ version: '1.0.1', functions: [{ ...fn, uses: ['model'] }] }),
      }),
    ).toBe('release_changes');
  });
  it('lets a version-only change through', () => {
    expect(holdReason(base)).toBeNull();
  });
  it('lets a code-only change through', () => {
    const next = manifest({
      version: '1.0.1',
      packageDigest: 'c'.repeat(64),
      functions: [{ ...fn, handlerDigest: 'd'.repeat(64) }],
    });
    expect(holdReason({ ...base, next })).toBeNull();
  });
  it('holds any change to the release contract', () => {
    const changed: Partial<ExtensionManifest>[] = [
      { scopes: ['read', 'write'] },
      { requestedActor: 'integration' },
      { createPeople: 'everyone' },
      {
        settings: {
          region: {
            type: 'string',
            label: 'Region',
            required: false,
            secret: false,
            reconnect: false,
          },
        },
      },
      { functions: [fn, { ...fn, universalId: randomUUID(), name: 'other' }] },
    ];
    for (const overrides of changed)
      expect(holdReason({ ...base, next: manifest({ version: '1.0.1', ...overrides }) })).toBe(
        'release_changes',
      );
  });
  it('holds work the plan finds even when the contract is the same', () => {
    expect(holdReason({ ...base, previous: undefined })).toBe('previous_release_unavailable');
    expect(holdReason({ ...base, schemaOperations: 1 })).toBe('schema_changes');
    expect(holdReason({ ...base, viewActions: ['retain', 'create'] })).toBe('view_changes');
    expect(holdReason({ ...base, viewActions: ['update'] })).toBe('view_changes');
    expect(holdReason({ ...base, plannedPlan: { outputs: { a: { target: 'x' } } } })).toBe(
      'binding_changes',
    );
  });
  it('keeps a view the workspace edited or deleted without holding', () => {
    expect(
      holdReason({ ...base, viewActions: ['keep_workspace', 'deleted_workspace'] }),
    ).toBeNull();
  });
});

describe('availableUpgrade', () => {
  const installed = manifest();
  const target = { registrationId: id, version: '1.0.1', digest: 'next' };
  const offer = { version: target.version, digest: target.digest };
  const approval = { ...offer, mode: 'needs_approval' };
  const row = (overrides: Partial<UpgradeCandidate> = {}): UpgradeCandidate => ({
    registration_id: id,
    version: '1.0.0',
    state: 'active',
    release_digest: 'installed',
    upgrade_held_digest: null,
    upgrade_held_reason: null,
    ...overrides,
  });
  const report = (
    overrides: Partial<UpgradeCandidate> = {},
    next = manifest({ version: '1.0.1' }),
    previous: ExtensionManifest | null = installed,
  ) =>
    availableUpgrade({
      row: row(overrides),
      targets: [target],
      previousContract: () => (previous ? contractHash(previous) : undefined),
      nextContract: () => contractHash(next),
    });

  it('reports a code-only release as automatic', () => {
    expect(report()).toEqual({ ...offer, mode: 'automatic' });
  });
  it('reports a release with a different contract as needing approval', () => {
    expect(report({}, manifest({ version: '1.0.1', scopes: ['read', 'write'] }))).toEqual({
      ...approval,
      reason: 'release_changes',
    });
  });
  it('reports a held release with its stored reason, even when the contract is the same', () => {
    expect(report({ upgrade_held_digest: 'next', upgrade_held_reason: 'downgraded' })).toEqual({
      ...approval,
      reason: 'downgraded',
    });
    // A hold from before reasons were stored has none.
    expect(report({ upgrade_held_digest: 'next' })).toEqual(approval);
  });
  it('does not keep a hold for an older target', () => {
    expect(report({ upgrade_held_digest: 'older', upgrade_held_reason: 'downgraded' })?.mode).toBe(
      'automatic',
    );
  });
  it('needs approval when the installation is not running or its release is gone', () => {
    expect(report({ state: 'disabled' })).toEqual({ ...approval, reason: 'not_active' });
    expect(report({ state: 'setup_failed' })).toEqual({ ...approval, reason: 'not_active' });
    expect(report({}, undefined, null)).toEqual({
      ...approval,
      reason: 'previous_release_unavailable',
    });
  });
  it('reports nothing without a newer target that can run', () => {
    expect(
      availableUpgrade({
        row: row(),
        targets: [],
        previousContract: () => undefined,
        nextContract: () => '',
      }),
    ).toBeUndefined();
    expect(report({ release_digest: 'next' })).toBeUndefined();
    expect(report({ version: '1.0.1' })).toBeUndefined();
    // Only forward: 1.0.10 is newer than 1.0.1, numerically.
    expect(report({ version: '1.0.10' })).toBeUndefined();
  });
  it('reports nothing while being set up, changing state or uninstalled', () => {
    for (const state of [
      'configuring',
      'installing',
      'upgrading',
      'uninstalling',
      'uninstalled',
    ] as const)
      expect(report({ state })).toBeUndefined();
  });
  it('compares no contracts for an installation with nothing to upgrade to', () => {
    const untouched = () => {
      throw new Error('resolved a release for a row with no target');
    };
    expect(
      availableUpgrade({
        row: row({ version: '1.0.1' }),
        targets: [target],
        previousContract: untouched,
        nextContract: untouched,
      }),
    ).toBeUndefined();
  });
});

describe('upgradeEligibility', () => {
  it('lets the pass try only an active installation', () => {
    expect(upgradeEligibility('active')).toBe('due');
    expect(upgradeEligibility('disabled')).toBe('not_active');
    expect(upgradeEligibility('setup_failed')).toBe('not_active');
    expect(upgradeEligibility('upgrading')).toBe('none');
  });
});
