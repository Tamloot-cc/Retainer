import {
  type ExtensionManifest,
  MODEL_USE_NOTICE,
  newestReleases,
  POLICY_OPTION_LABELS,
} from '@retainer/extension';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import type { Tone } from '../../ui/index.js';

export type Release = Awaited<ReturnType<typeof api.extensionCatalog>>['releases'][number];
export type Installation = Awaited<ReturnType<typeof api.extensions>>['installations'][number];

export const queryKey = ['extensions'];
/**
 * The workspace's sidebar app links, under the extensions key so the refresh
 * after installing, disabling or uninstalling an app updates the sidebar.
 */
export const appLinksKey = (workspaceId: string) => [...queryKey, 'links', workspaceId];
export const stateLabel = (state: string) =>
  state.replaceAll('_', ' ').replace(/^./, (c) => c.toUpperCase());

/** Plain words for a setting's option: the platform's for its own policies. */
export const optionLabel = (setting: string, value: string) =>
  POLICY_OPTION_LABELS[setting]?.[value] ?? stateLabel(value);

/**
 * Said before setup: what a source extension imports is visible to the whole
 * workspace. Undefined for a release that imports nothing.
 */
export const sharingNote = (
  manifest: Pick<ExtensionManifest, 'source' | 'connection'>,
  name: string,
) =>
  manifest.source
    ? manifest.connection === 'member'
      ? `Each member connects their own ${name} account. What it imports from them is visible to everyone in this workspace.`
      : `What it imports from ${name} is visible to everyone in this workspace.`
    : undefined;

const BUSY = ['installing', 'upgrading', 'uninstalling'];
const GONE = ['uninstalled', 'uninstalling'];
export const isGone = (installation: Installation) => GONE.includes(installation.state);

/** The catalog and the installations, polled while one is changing state. */
export function useExtensions() {
  const catalog = useQuery({
    queryKey: [...queryKey, 'catalog'],
    queryFn: ({ signal }) => api.extensionCatalog(signal),
  });
  const installations = useQuery({
    queryKey: [...queryKey, 'installations'],
    queryFn: ({ signal }) => api.extensions(signal),
    // Fast while one is changing state; slower while the server will upgrade
    // one on its own (its pass runs about once a minute), so the card settles.
    refetchInterval: (q) =>
      q.state.data?.installations.some((i) => BUSY.includes(i.state))
        ? 3000
        : q.state.data?.installations.some((i) => i.availableUpgrade?.mode === 'automatic')
          ? 10_000
          : false,
  });
  const error = catalog.error ?? installations.error;
  const data = useMemo(
    () =>
      catalog.data && installations.data
        ? {
            releases: catalog.data.releases,
            installed: installations.data.installations,
            newest: newestReleases(catalog.data.releases),
          }
        : undefined,
    [catalog.data, installations.data],
  );
  return {
    data,
    error,
    retry: () => {
      void catalog.refetch();
      void installations.refetch();
    },
  };
}

/** Refreshes extensions and the schema, which an install or mapping can change. */
export function useRefreshExtensions() {
  const client = useQueryClient(),
    { session } = useWorkspace();
  return () =>
    Promise.all([
      client.invalidateQueries({ queryKey }),
      client.invalidateQueries({ queryKey: [session.workspace.id, 'schema'] }),
    ]);
}

/** The release an installation runs, if this server still offers it. */
export const installedRelease = (releases: Release[], installation: Installation) =>
  releases.find(
    (r) =>
      r.manifest.universalId === installation.registrationId &&
      r.manifest.version === installation.version,
  );

export type AvailableUpgrade = NonNullable<Installation['availableUpgrade']>;
export type Upgrade = AvailableUpgrade & { release: Release };

/**
 * The upgrade the server reports for an installation, with its release. The
 * server decides, by the rules of its automatic pass: only a release it can
 * run, and whether it applies on its own or waits for an admin.
 */
export function upgradeFor(releases: Release[], installation: Installation): Upgrade | undefined {
  const offer = installation.availableUpgrade;
  const release =
    offer &&
    releases.find(
      (r) => r.manifest.universalId === installation.registrationId && r.digest === offer.digest,
    );
  return offer && release ? { ...offer, release } : undefined;
}

/** Plain words for why an upgrade waits for an admin, when the reason is known. */
export function holdText(reason: string | undefined) {
  switch (reason) {
    case 'release_changes':
      return 'It asks for different access, settings or data than the installed version.';
    case 'schema_changes':
      return 'It would change fields in this workspace.';
    case 'view_changes':
      return 'It would change the views it added.';
    case 'binding_changes':
      return 'It would change where it writes data.';
    case 'downgraded':
      return 'An admin moved this extension back to an earlier version, so newer ones wait for review.';
    case 'not_active':
      return 'The extension is not running, so it does not upgrade on its own.';
    case 'previous_release_unavailable':
      return 'This server no longer has the installed version to compare it with.';
    default:
      return undefined;
  }
}

/** Whether the runtime that runs this extension is missing while it should be running. */
export const runtimeMissing = (installation: Installation) =>
  installation.runtimeAvailability?.state === 'unavailable' &&
  ['active', ...BUSY].includes(installation.state);

/** The one status people see first: the state, or what needs them. */
export function status(installation: Installation): { label: string; tone: Tone } {
  if (installation.state === 'configuring')
    return { label: 'Waiting for your review', tone: 'pending' };
  if (installation.state === 'setup_failed') return { label: 'Setup failed', tone: 'error' };
  if (installation.state === 'active' && (installation.lastError || runtimeMissing(installation)))
    return { label: 'Needs attention', tone: 'error' };
  if (installation.state === 'active') return { label: 'Active', tone: 'success' };
  if (BUSY.includes(installation.state))
    return { label: stateLabel(installation.state), tone: 'pending' };
  return { label: stateLabel(installation.state), tone: 'neutral' };
}

/** Plain words for an installation's last error. */
export const errorText = (code: string) =>
  code === 'cursor_expired'
    ? 'Change history expired. This extension needs a catch-up scan before triggers can resume.'
    : `Needs attention: ${code.replaceAll('_', ' ')}`;

/** One installation's detail read, which carries its approved mapping. */
export const detailKey = (id: string) => [...queryKey, 'detail', id];

/** Whether the release has settings a person fills in for the whole workspace. */
export const hasInstallationSettings = (release: Release, omitSetting?: string) =>
  Object.entries(release.manifest.settings).some(
    ([key, d]) =>
      key !== omitSetting && !d.generated && (d.level ?? 'installation') === 'installation',
  );

/**
 * Settings to start a form from: the release's defaults, then what the
 * installation has. A setting the release no longer defines is left out, so an
 * upgrade that removes one can still be approved.
 */
export const initialSettings = (
  release: Release,
  installation?: Installation,
): Installation['settings'] => ({
  ...Object.fromEntries(
    Object.entries(release.manifest.settings)
      .filter(
        ([, def]) =>
          def.level !== 'connection' &&
          !def.secret &&
          (def.default !== undefined || def.type === 'boolean'),
      )
      .map(([key, def]) => [key, def.default ?? false]),
  ),
  ...Object.fromEntries(
    Object.entries(installation?.settings ?? {}).filter(([key]) =>
      Object.hasOwn(release.manifest.settings, key),
    ),
  ),
});

/** Whether a workspace-level reconnect can change anything for this release. */
/** Whether the release can suggest settings and a mapping for this installation now. */
export const canSuggest = (release: Release, installation: Installation | undefined) =>
  installation?.state === 'active' &&
  release.manifest.functions.some((fn) => fn.trigger.kind === 'configure');

export const canReconnect = (release: Release, installation: Installation) =>
  release.manifest.connection === 'workspace' &&
  installation.state !== 'configuring' &&
  !isGone(installation) &&
  (!!release.manifest.source ||
    Object.values(release.manifest.settings).some((setting) => setting.reconnect));

/** What the extension may do, in plain words. */
export const accessText = (
  scopes: readonly string[],
  actor: string,
  uses: readonly string[] = [],
) =>
  `It can ${scopes.join(' and ')} workspace CRM data. Its changes are recorded as made by an ${actor}.${
    uses.includes('agent')
      ? ` It can hand tasks to the workspace agent. ${MODEL_USE_NOTICE}`
      : uses.includes('model')
        ? ` ${MODEL_USE_NOTICE}`
        : ''
  }`;
