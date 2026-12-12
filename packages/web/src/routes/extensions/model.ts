import {
  type ExtensionManifest,
  MODEL_USE_NOTICE,
  newestReleases,
  POLICY_OPTION_LABELS,
  usesAi,
} from '@retainer/extension';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { isTransientReadError } from '../../api/read-errors.js';
import type { Tone } from '../../ui/index.js';

export type Release = Awaited<ReturnType<typeof api.extensionCatalog>>['releases'][number];
export type Installation = Awaited<ReturnType<typeof api.extensions>>['installations'][number];

export const usesExtensionAi = (installation: Installation) => usesAi(installation.grantedUses);

/** The cache key of the workspace's extension AI consent. */
export const extensionAiKey = (workspaceId: string) => [workspaceId, 'extension-ai'];

export function useExtensionAi(enabled: boolean) {
  const { session } = useWorkspace();
  return useQuery({
    queryKey: extensionAiKey(session.workspace.id),
    queryFn: ({ signal }) => api.extensionAiConsent(signal),
    enabled,
  });
}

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
  const { session } = useWorkspace();
  const client = useQueryClient();
  const scope = [
    session.workspace.id,
    session.actor.type,
    session.actor.id,
    session.person,
    [...session.scopes].sort(),
  ];
  const catalogKey = [...queryKey, 'catalog', ...scope];
  const installationsKey = [...queryKey, 'installations', ...scope];
  async function read<T>(
    key: readonly unknown[],
    load: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T | null> {
    try {
      return await load(signal);
    } catch (error) {
      // Forget a snapshot on a definitive failure, even if the next read
      // also fails, this time due to loss of connectivity.
      if (!signal.aborted && !isTransientReadError(error)) client.setQueryData(key, null);
      throw error;
    }
  }
  const catalog = useQuery({
    queryKey: catalogKey,
    queryFn: ({ signal }) => read(catalogKey, (signal) => api.extensionCatalog(signal), signal),
    refetchOnMount: 'always',
  });
  const installations = useQuery({
    queryKey: installationsKey,
    queryFn: ({ signal }) => read(installationsKey, (signal) => api.extensions(signal), signal),
    refetchOnMount: 'always',
    // Fast while one is changing state; while the server will upgrade one on
    // its own, about twice per pass (once a minute), so the card settles.
    refetchInterval: (q) =>
      q.state.data?.installations.some((i) => BUSY.includes(i.state)) ? 3000 : 30_000,
  });
  const errors = [catalog.error, installations.error];
  const definitiveError = errors.find((error) => error && !isTransientReadError(error));
  const error = definitiveError ?? catalog.error ?? installations.error;
  const data = useMemo(
    () =>
      !definitiveError && catalog.data && installations.data
        ? {
            releases: catalog.data.releases,
            installed: installations.data.installations,
            newest: newestReleases(catalog.data.releases),
          }
        : undefined,
    [catalog.data, installations.data, definitiveError],
  );
  return {
    data,
    error,
    fetching: catalog.isFetching || installations.isFetching,
    verified: catalog.isFetchedAfterMount && installations.isFetchedAfterMount && !error,
    scope: JSON.stringify(scope),
    retry: () => {
      if (catalog.error) void catalog.refetch();
      if (installations.error) void installations.refetch();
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

/**
 * The release the server offers as an installation's upgrade
 * (`availableUpgrade`). The server decides, by the rules of its automatic
 * pass: only a release it can run, and whether it waits for an admin.
 */
export const upgradeRelease = (releases: Release[], installation: Installation) =>
  releases.find(
    (r) =>
      r.manifest.universalId === installation.registrationId &&
      r.digest === installation.availableUpgrade?.digest,
  );

const HOLD_TEXT: Record<string, string> = {
  input_required: 'Supply the required settings to finish this update.',
  upgrade_conflict: 'The release conflicts with the workspace schema.',
  downgraded: 'An admin chose an earlier release.',
};
/** Plain words for why an upgrade waits for an admin; other reasons are error codes. */
export const holdText = (reason: string | undefined) =>
  reason ? (HOLD_TEXT[reason] ?? `It stopped with ${reason.replaceAll('_', ' ')}.`) : undefined;

/** Whether the runtime that runs this extension is missing while it should be running. */
export const runtimeMissing = (installation: Installation) =>
  installation.runtimeAvailability?.state === 'unavailable' &&
  ['active', ...BUSY].includes(installation.state);

/** The one status people see first: the state, or what needs them. */
export function status(installation: Installation): { label: string; tone: Tone } {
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

/** Whether the release can suggest settings and a mapping for this installation now. */
export const canSuggest = (release: Release, installation: Installation | undefined) =>
  installation?.state === 'active' &&
  release.manifest.functions.some((fn) => fn.trigger.kind === 'configure');

/** Whether a workspace-level reconnect can change anything for this release. */
export const canReconnect = (release: Release, installation: Installation) =>
  release.manifest.connection === 'workspace' &&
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
