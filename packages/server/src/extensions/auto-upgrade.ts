import {
  compareVersions,
  type ExtensionAvailableUpgrade,
  type ExtensionInstallation,
  type ExtensionManifest,
  newestReleases,
  settingAccepts,
} from '@retainer/extension';

import { allowedCreationPolicy } from './creation-policy.js';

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
  upgrade_setup_failed?: boolean;
  upgrade_input_keys?: string[] | null;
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

export const autoUpgradeDue = (row: UpgradeCandidate, target: UpgradeTarget) =>
  (row.state === 'active' || (row.state === 'disabled' && row.upgrade_setup_failed === true)) &&
  row.upgrade_held_digest !== target.digest;

export function availableUpgrade(
  row: UpgradeCandidate,
  targets: readonly UpgradeTarget[],
): ExtensionAvailableUpgrade | undefined {
  const target = pendingTarget(row, targets);
  const reason = row.upgrade_held_reason;
  if (
    !target ||
    row.upgrade_held_digest !== target.digest ||
    (reason !== 'input_required' &&
      reason !== 'upgrade_conflict' &&
      reason !== 'downgraded' &&
      reason !== 'ai_review_required')
  )
    return;
  return {
    version: target.version,
    digest: target.digest,
    reason,
    ...(row.upgrade_input_keys?.length ? { inputKeys: row.upgrade_input_keys } : {}),
  };
}

export function upgradeSettings(
  manifest: ExtensionManifest,
  stored: ExtensionInstallation['settings'],
  secrets: readonly string[],
) {
  const settings: ExtensionInstallation['settings'] = {};
  const missing: string[] = [];
  // Tamloot's former "only known people" switch is now a people policy. Dropping
  // it would import every meeting the admin chose to leave out.
  if (
    stored.onlyKnownPeople === true &&
    !manifest.settings.onlyKnownPeople &&
    manifest.settings.createPeople?.options?.includes('known_only')
  )
    stored = { ...stored, createPeople: 'known_only' };
  for (const [key, def] of Object.entries(manifest.settings)) {
    if (def.level === 'connection' || def.generated) continue;
    if (def.secret) {
      if (def.required && !secrets.includes(key)) missing.push(key);
      continue;
    }
    const value = stored[key] ?? def.default;
    if (value === undefined) {
      if (def.required) missing.push(key);
    } else if (
      !settingAccepts(def, value) ||
      (key === 'createPeople' && !allowedCreationPolicy(manifest.createPeople, value)) ||
      (def.consent && value !== true)
    ) {
      missing.push(key);
    } else settings[key] = value;
  }
  if (Buffer.byteLength(JSON.stringify(settings)) > 65536)
    return { settings, missing: [...new Set([...missing, ...Object.keys(settings)])] };
  return { settings, missing };
}
