import {
  compareVersions,
  type ExtensionAvailableUpgrade,
  type ExtensionInstallation,
  type ExtensionManifest,
  newestReleases,
} from '@retainer/extension';
import { hash } from './catalog.js';

/**
 * Automatic extension upgrades. An installed extension moves to the newest
 * release on its own only when that release differs from the installed one
 * in its code alone: the same access, settings, schema, views, bindings,
 * triggers and source. Anything else is held, and the extension's card offers
 * the upgrade for an admin to review.
 */

type Release = { manifest: ExtensionManifest; digest: string };
export type UpgradeTarget = { registrationId: string; version: string; digest: string };

/**
 * The newest release of each registration, when this process can run it. A
 * newest release that is not deployed yet is no target: older ones are never
 * chosen instead, so an installation does not move twice in one deploy.
 */
export function upgradeTargets(
  releases: readonly Release[],
  runnable: (release: Release) => boolean,
): UpgradeTarget[] {
  return [...newestReleases(releases).values()].filter(runnable).map((release) => ({
    registrationId: release.manifest.universalId,
    version: release.manifest.version,
    digest: release.digest,
  }));
}

/** What the rules below read from an installation row. */
export type UpgradeCandidate = {
  registration_id: string;
  version: string;
  state: ExtensionInstallation['state'];
  release_digest: string;
  upgrade_held_digest: string | null;
  upgrade_held_reason?: string | null;
};

/**
 * The target an installation is behind, if any: a release other than the
 * installed one and newer than it. Only forward: a newer installed release is
 * a person's choice (or a rolled-back catalog), never undone.
 */
export function pendingTarget(
  row: UpgradeCandidate,
  targets: readonly UpgradeTarget[],
): UpgradeTarget | undefined {
  const target = targets.find((t) => t.registrationId === row.registration_id);
  return target &&
    row.release_digest !== target.digest &&
    compareVersions(target.version, row.version) > 0
    ? target
    : undefined;
}

/** Whether the automatic pass would try this installation (before planning). */
export const autoUpgradeDue = (row: UpgradeCandidate, target: UpgradeTarget) =>
  row.state === 'active' && row.upgrade_held_digest !== target.digest;

/** States in which an installation reports no upgrade: being set up, changing or gone. */
const NO_UPGRADE = new Set<ExtensionInstallation['state']>([
  'configuring',
  'installing',
  'upgrading',
  'uninstalling',
  'uninstalled',
]);

/**
 * What a read of an installation says about its upgrade, by the same rules as
 * the automatic pass, without planning it (a list stays cheap). `automatic`
 * means the pass will try it: it can still hold it when the workspace drifted
 * (a deleted contributed field, an edited binding target), and the read then
 * says `needs_approval` from the stored hold.
 */
export function availableUpgrade(input: {
  row: UpgradeCandidate;
  targets: readonly UpgradeTarget[];
  /** The installed release's manifest, or undefined when this server no longer has it. */
  previous: ExtensionManifest | undefined;
  /** The target's manifest. */
  next: (target: UpgradeTarget) => ExtensionManifest;
  /** `hash(releaseContract(manifest))`, which a caller may cache by digest. */
  contract?: (manifest: ExtensionManifest) => string;
}): ExtensionAvailableUpgrade | undefined {
  const { row } = input;
  if (NO_UPGRADE.has(row.state)) return undefined;
  const target = pendingTarget(row, input.targets);
  if (!target) return undefined;
  const offer = { version: target.version, digest: target.digest };
  const held = (reason?: string | null) => ({
    ...offer,
    mode: 'needs_approval' as const,
    ...(reason ? { reason } : {}),
  });
  if (row.upgrade_held_digest === target.digest) return held(row.upgrade_held_reason);
  if (!autoUpgradeDue(row, target)) return held('not_active');
  if (!input.previous) return held('previous_release_unavailable');
  const contract = input.contract ?? ((manifest) => hash(releaseContract(manifest)));
  if (contract(input.previous) !== contract(input.next(target))) return held('release_changes');
  return { ...offer, mode: 'automatic' };
}

/**
 * A manifest without what identifies its build: the version (it counts
 * commits on main) and the package and handler digests (they change with the
 * code). Two releases with the same contract differ in nothing an admin approves.
 */
export function releaseContract(manifest: ExtensionManifest): unknown {
  const { version: _version, packageDigest: _package, functions, ...rest } = manifest;
  return {
    ...rest,
    functions: functions.map(({ handlerDigest: _handler, ...fn }) => fn),
  };
}

/** Why an upgrade waits for an admin, or null when it can apply on its own. */
export type HoldReason =
  | 'previous_release_unavailable'
  | 'release_changes'
  | 'schema_changes'
  | 'view_changes'
  | 'binding_changes';

export function holdReason(input: {
  /** The installed release's manifest, or undefined when the catalog no longer has it. */
  previous: ExtensionManifest | undefined;
  next: ExtensionManifest;
  schemaOperations: number;
  viewActions: readonly string[];
  storedPlan: unknown;
  plannedPlan: unknown;
}): HoldReason | null {
  // Without the installed manifest nothing can be compared; an admin decides.
  if (!input.previous) return 'previous_release_unavailable';
  if (hash(releaseContract(input.previous)) !== hash(releaseContract(input.next)))
    return 'release_changes';
  // The same contract can still plan work when the workspace drifted (a
  // deleted contributed field, an edited binding target): an admin reviews it.
  if (input.schemaOperations > 0) return 'schema_changes';
  if (input.viewActions.some((action) => action === 'create' || action === 'update'))
    return 'view_changes';
  if (hash(input.storedPlan ?? null) !== hash(input.plannedPlan ?? null)) return 'binding_changes';
  return null;
}
