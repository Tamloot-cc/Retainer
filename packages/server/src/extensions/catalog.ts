import { createHash } from 'node:crypto';
import {
  compareVersions,
  defineExtension,
  type ExtensionManifest,
  runsHostedCode,
} from '@retainer/extension';
import { z } from 'zod';
import { AppError } from '../errors.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import { extensionAdmission } from '../extension-runtime/compatibility.js';
import { stableJson } from '../stable-json.js';
import {
  EXTENSION_COMPATIBILITY,
  EXTENSION_SERVER_COMPATIBILITY,
  type ExtensionCompatibility,
} from '../version.js';

/** The removed Last Contact extension. Its installations were uninstalled by migration. */
export const LAST_CONTACT_REGISTRATION_ID = 'c1e8ba8a-69bb-4b2e-8db3-6ddc6c7b1606';

export type ReviewedRelease = {
  manifest: ExtensionManifest;
  actorCeiling: 'integration' | 'agent';
  runtimeEnabled?: boolean;
};
export const hash = (value: unknown) =>
  createHash('sha256').update(stableJson(value)).digest('hex');

/** Constructed from release-bundled code only. Never populated from a workspace request. */
export class ExtensionCatalog {
  readonly runtime: RuntimeCatalog;
  private readonly releases = new Map<string, ReviewedRelease & { digest: string }>();
  /** The same releases by digest, which identifies a release across registrations. */
  private readonly digests = new Map<string, ReviewedRelease & { digest: string }>();
  /** Releases that predate required descriptions: they run only where installed. */
  private readonly undescribed = new Set<string>();
  private readonly compatibility: ExtensionCompatibility;
  constructor(
    releases: readonly ReviewedRelease[] = [],
    reviewedVersions: Readonly<Record<string, readonly string[]>> = EXTENSION_SERVER_COMPATIBILITY,
    host: ExtensionCompatibility = EXTENSION_COMPATIBILITY,
  ) {
    this.compatibility = {
      ...structuredClone(host),
      extensionServerCompatibility: Object.fromEntries(
        Object.entries(reviewedVersions).map(([digest, versions]) => [digest, [...versions]]),
      ),
    };
    const actors = new Map<string, string>();
    const connections = new Map<string, string>();
    const locators = new Map<string, string>();
    const clientOwners = new Map<string, string>();
    const loaded = releases.map((release) => ({
      release,
      manifest: defineExtension(release.manifest, { retained: true }),
    }));
    const newest = new Map<string, string>();
    for (const { manifest } of loaded) {
      // A release this server can't run is never offered, so it isn't the newest.
      if (extensionAdmission(manifest, hash(manifest), this.compatibility) !== 'selectable')
        continue;
      const prior = newest.get(manifest.universalId);
      if (!prior || compareVersions(manifest.version, prior) > 0)
        newest.set(manifest.universalId, manifest.version);
    }
    for (const { release, manifest: retained } of loaded) {
      let manifest = retained,
        described = true;
      try {
        manifest = defineExtension(release.manifest);
      } catch (error) {
        // New installs and upgrades get a registration's newest release this
        // server runs, so it meets every rule. Older releases that
        // installations still run may predate required descriptions.
        if (newest.get(retained.universalId) === retained.version) throw error;
        described = false;
      }
      const connection = connections.get(manifest.universalId);
      if (connection && connection !== manifest.connection)
        throw new Error('registration connection mode cannot change across releases');
      connections.set(manifest.universalId, manifest.connection);
      if (release.actorCeiling === 'agent' && manifest.requestedActor === 'integration')
        throw new Error('registration does not permit requested actor');
      for (const hook of manifest.webhooks ?? []) {
        const key = `${manifest.universalId}:${hook.route}`,
          locator = hook.accountHeader ?? '';
        if (locators.has(key) && locators.get(key) !== locator)
          throw new Error(
            'registration webhook locator cannot change across releases; use a new route',
          );
        locators.set(key, locator);
      }
      if (manifest.oauthClientId) {
        // One registration per client: a workspace has one installation per
        // registration, so a client names at most one installation in it,
        // which app sign-in's token exchange relies on (extensions spec 8).
        const owner = clientOwners.get(manifest.oauthClientId);
        if (owner && owner !== manifest.universalId)
          throw new Error('an OAuth client belongs to one registration');
        clientOwners.set(manifest.oauthClientId, manifest.universalId);
      }
      const priorActor = actors.get(manifest.universalId);
      if (priorActor && priorActor !== release.actorCeiling)
        throw new Error('registration actor ceiling cannot change across releases');
      actors.set(manifest.universalId, release.actorCeiling);
      const key = `${manifest.universalId}:${manifest.version}`;
      if (this.releases.has(key)) throw new Error('duplicate or mutable extension release');
      const entry = structuredClone({ ...release, manifest, digest: hash(manifest) });
      if (!described) this.undescribed.add(entry.digest);
      this.releases.set(key, entry);
      this.digests.set(entry.digest, entry);
    }
    this.runtime = Object.freeze({
      releases: Object.freeze(
        [...this.releases.values()].map((r) => ({
          registration_id: r.manifest.universalId,
          version: r.manifest.version,
          release_digest: r.digest,
        })),
      ),
      resolve: (id: string, version: string) => {
        const release = this.get(id, version);
        if (runsHostedCode(release.manifest) && release.runtimeEnabled !== true)
          throw new AppError(
            409,
            'incompatible_runtime',
            'hosted execution is disabled in this catalog',
          );
        return release.manifest;
      },
    });
  }
  private canRun(release: ReviewedRelease & { digest: string }) {
    return (
      extensionAdmission(release.manifest, release.digest, this.compatibility) !== 'unsupported'
    );
  }
  list() {
    return [...this.releases.values()]
      .filter((r) => extensionAdmission(r.manifest, r.digest, this.compatibility) === 'selectable')
      .map((r) => structuredClone(r));
  }
  isRetainedOnly(digest: string) {
    const release = this.digests.get(digest);
    return (
      !!release && extensionAdmission(release.manifest, digest, this.compatibility) === 'retained'
    );
  }
  /** Includes verified retained releases for activation and runtime checks. */
  runnable() {
    return [...this.releases.values()]
      .filter((release) => this.canRun(release))
      .map((release) => structuredClone(release));
  }
  /**
   * Whether a release was published before descriptions were required. It
   * keeps running for installations already on it, but schema can't be newly
   * planned from it.
   */
  isUndescribed(digest: string) {
    return this.undescribed.has(digest);
  }
  /** The release if this catalog still holds it, for reads that must survive its removal. */
  find(id: string, version: string) {
    return this.releases.get(`${id}:${version}`);
  }
  /** The registration's release with this digest, if this process can run it. */
  byDigest(registrationId: string, digest: string) {
    const release = this.digests.get(digest);
    if (release?.manifest.universalId !== registrationId || !this.canRun(release)) return undefined;
    return structuredClone(release);
  }
  /**
   * The release a live run was started on, or `503 release_not_loaded` when this
   * process lacks it: a deploy has not reached it yet (docs/extensions-execution.md,
   * "Unavailable releases and server upgrades").
   */
  forRun(run: { registrationId: string; releaseDigest: string }) {
    const release = this.byDigest(run.registrationId, run.releaseDigest);
    if (!release)
      throw new AppError(
        503,
        'release_not_loaded',
        "this server does not have the run's extension release yet; retry shortly",
      );
    return release;
  }
  get(id: string, version: string) {
    const release = this.releases.get(`${id}:${version}`);
    if (!release) throw new AppError(404, 'not_found', 'extension release not found');
    if (!this.canRun(release))
      throw new AppError(
        409,
        'incompatible_runtime',
        'extension release does not support this server',
      );
    return structuredClone(release);
  }
}

/** Operator-owned catalog data, shared by API and consent control without evaluating package code. */
export function parseExtensionCatalog(raw?: string): ExtensionCatalog {
  const entries = z
    .array(
      z.strictObject({
        manifest: z.unknown(),
        actorCeiling: z.enum(['integration', 'agent']),
        runtimeEnabled: z.boolean().optional(),
      }),
    )
    .parse(raw ? JSON.parse(raw) : []);
  return new ExtensionCatalog(
    entries.flatMap((entry) => {
      // Published snapshots can retain releases retired by the binding migration.
      const manifest = entry.manifest;
      if (manifest && typeof manifest === 'object') {
        if ('schema' in manifest || 'mapping' in manifest) return [];
        if (
          'functions' in manifest &&
          Array.isArray(manifest.functions) &&
          manifest.functions.some(
            (fn) => fn?.trigger?.kind === 'change' && 'objectId' in fn.trigger,
          )
        )
          return [];
        if (
          'source' in manifest &&
          manifest.source &&
          typeof manifest.source === 'object' &&
          'eventTypeIds' in manifest.source
        )
          return [];
        // Last Contact was removed; a published snapshot may still list its releases.
        if (
          'lastContact' in manifest ||
          ('universalId' in manifest && manifest.universalId === LAST_CONTACT_REGISTRATION_ID)
        )
          return [];
      }
      // The catalog holds each registration's newest release to every rule.
      return [{ ...entry, manifest: defineExtension(manifest, { retained: true }) }];
    }),
  );
}
