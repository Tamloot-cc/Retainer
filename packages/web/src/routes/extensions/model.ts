import type { MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import { useLingui } from '@lingui/react';
import { type ExtensionManifest, newestReleases, POLICY_OPTION_LABELS } from '@retainer/extension';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import type { BadgeTone } from '../../ui/index.js';
import { englishI18n } from '../records/words.js';
import { localizedManifest } from './manifest-copy.js';

export type Release = Awaited<ReturnType<typeof api.extensionCatalog>>['releases'][number];
export type Installation = Awaited<ReturnType<typeof api.extensions>>['installations'][number];

export const queryKey = ['extensions'];
/**
 * The workspace's sidebar app links, under the extensions key so the refresh
 * after installing, disabling or uninstalling an app updates the sidebar.
 */
export const appLinksKey = (workspaceId: string) => [...queryKey, 'links', workspaceId];
const stateLabels: Record<string, MessageDescriptor> = {
  active: msg`Active`,
  installing: msg`Installing`,
  upgrading: msg`Upgrading`,
  uninstalling: msg`Uninstalling…`,
  uninstalled: msg`Uninstalled`,
  disabled: msg`Disabled`,
  queued: msg`Queued`,
  running: msg`Running`,
  succeeded: msg`Succeeded`,
  failed: msg`Failed`,
  cancelled: msg`Cancelled`,
  setup_failed: msg`Setup failed`,
  needs_attention: msg`Needs attention`,
  connected: msg`Connected`,
  disconnected: msg`Disconnected`,
  pending: msg`Pending`,
};
export const stateLabel = (state: string, i18n = englishI18n()) => {
  const label = stateLabels[state];
  return label ? i18n._(label) : state.replaceAll('_', ' ').replace(/^./, (c) => c.toUpperCase());
};

/** Plain words for a setting's option: the platform's for its own policies. */
export const optionLabel = (setting: string, value: string, i18n = englishI18n()) => {
  const label = POLICY_OPTION_LABELS[setting]?.[value];
  if (label) {
    switch (value) {
      case 'known_only':
        return t(i18n)`Only events with people you already have`;
      case 'never':
        return t(i18n)`Never`;
      case 'contacted_first':
        return t(i18n)`Only people you contacted first`;
      case 'everyone':
        return t(i18n)`Everyone`;
      case 'retract':
        return t(i18n)`Remove what was imported`;
      case 'keep':
        return t(i18n)`Keep what was imported`;
    }
  }
  return stateLabel(value, i18n);
};

/**
 * Said before setup: what a source extension imports is visible to the whole
 * workspace. Undefined for a release that imports nothing.
 */
export const sharingNote = (
  manifest: Pick<ExtensionManifest, 'source' | 'connection'>,
  name: string,
  i18n = englishI18n(),
) =>
  manifest.source
    ? manifest.connection === 'member'
      ? t(
          i18n,
        )`Each member connects their own ${name} account. What it imports from them is visible to everyone in this workspace.`
      : t(i18n)`What it imports from ${name} is visible to everyone in this workspace.`
    : undefined;

const BUSY = ['installing', 'upgrading', 'uninstalling'];
const GONE = ['uninstalled', 'uninstalling'];
export const isGone = (installation: Installation) => GONE.includes(installation.state);

/** The catalog and the installations, polled while one is changing state. */
export function useExtensions() {
  const { i18n } = useLingui();
  const { session } = useWorkspace();
  const scope = [
    session.workspace.id,
    session.actor.type,
    session.actor.id,
    session.person,
    [...session.scopes].sort(),
  ];
  const catalogKey = [...queryKey, 'catalog', ...scope];
  const installationsKey = [...queryKey, 'installations', ...scope];
  const catalog = useQuery({
    queryKey: catalogKey,
    queryFn: (context) => readWithStaleData(context, () => api.extensionCatalog(context.signal)),
    refetchOnMount: 'always',
  });
  const installations = useQuery({
    queryKey: installationsKey,
    queryFn: (context) => readWithStaleData(context, () => api.extensions(context.signal)),
    refetchOnMount: 'always',
    // Fast while one is changing state; while the server will upgrade one on
    // its own, about twice per pass (once a minute), so the card settles.
    refetchInterval: (q) =>
      q.state.data?.installations.some((i) => BUSY.includes(i.state)) ? 3000 : 30_000,
  });
  const errors = [catalog.error, installations.error];
  const definitiveError = errors.find((error) => error && !isTransientReadError(error));
  const error = definitiveError ?? catalog.error ?? installations.error;
  const { locale } = i18n;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `i18n` keeps its identity when the language changes.
  const releases = useMemo(
    () =>
      catalog.data?.releases.map((release) => ({
        ...release,
        manifest: localizedManifest(release.manifest, i18n),
      })),
    [catalog.data, i18n, locale],
  );
  const data = useMemo(
    () =>
      !definitiveError && releases && installations.data
        ? {
            releases,
            installed: installations.data.installations,
            newest: newestReleases(releases),
          }
        : undefined,
    [releases, installations.data, definitiveError],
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

/** An installation's current detail, and a save of its destinations against the revision shown. */
export function useBindingUpdate(installation: Installation) {
  const refresh = useRefreshExtensions();
  const detail = useQuery({
    queryKey: detailKey(installation.id),
    queryFn: ({ signal }) => api.extension(installation.id, signal),
    // The list can finish polling before this detail query sees setup complete.
    refetchInterval: (query) =>
      installation.state === 'active' && query.state.data?.state === 'active' ? false : 2000,
  });
  const apply = useMutation({
    mutationFn: (update: Pick<Parameters<typeof api.updateExtensionBindings>[1], 'changes'>) => {
      if (!detail.data || detail.data.bindingsRevision === undefined)
        throw new Error('Refresh the destinations.');
      return api.updateExtensionBindings(installation.id, {
        releaseDigest: detail.data.releaseDigest,
        revision: detail.data.bindingsRevision,
        ...update,
      });
    },
    onSettled: async () => {
      await detail.refetch();
      await refresh();
    },
  });
  return { detail, apply };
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

const HOLD_TEXT: Record<string, MessageDescriptor> = {
  input_required: msg`Supply the required settings to finish this update.`,
  ai_review_required: msg`Review the new AI access before applying this update.`,
  upgrade_conflict: msg`This update conflicts with your workspace’s fields.`,
  downgraded: msg`An admin chose an earlier release.`,
};
/** Plain words for why an upgrade waits for an admin; other reasons are error codes. */
export const holdText = (reason: string | undefined, i18n = englishI18n()) => {
  const label = reason && HOLD_TEXT[reason];
  return reason
    ? label
      ? i18n._(label)
      : t(i18n)`Update paused. Check extension settings.`
    : undefined;
};

/** Whether the runtime that runs this extension is missing while it should be running. */
export const runtimeMissing = (installation: Installation) =>
  installation.runtimeAvailability?.state === 'unavailable' &&
  ['active', ...BUSY].includes(installation.state);

/** The one status people see first: the state, or what needs them. */
export function status(
  installation: Installation,
  i18n = englishI18n(),
): { label: string; tone: BadgeTone } {
  if (installation.state === 'setup_failed') return { label: t(i18n)`Setup failed`, tone: 'error' };
  if (installation.state === 'active' && (installation.lastError || runtimeMissing(installation)))
    return { label: t(i18n)`Needs attention`, tone: 'error' };
  if (installation.state === 'active') return { label: t(i18n)`Active`, tone: 'quiet' };
  if (BUSY.includes(installation.state))
    return { label: stateLabel(installation.state, i18n), tone: 'pending' };
  return { label: stateLabel(installation.state, i18n), tone: 'neutral' };
}

/** Plain words for an installation's last error. */
export const errorText = (code: string, i18n = englishI18n()) =>
  code === 'cursor_expired'
    ? t(
        i18n,
      )`Change history expired. This extension needs a catch-up scan before triggers can resume.`
    : code === 'address_taken'
      ? t(i18n)`The email address is already in use at the email provider. Choose another name.`
      : t(i18n)`Needs attention: check the extension’s runs and settings.`;

/** One installation's detail read, which carries its approved mapping. */
export const detailKey = (id: string) => [...queryKey, 'detail', id];

/** Whether the release has settings a person fills in for the whole workspace. */
export const hasInstallationSettings = (release: Release, omitSettings: readonly string[] = []) =>
  Object.entries(release.manifest.settings).some(
    ([key, d]) =>
      !omitSettings.includes(key) && !d.generated && (d.level ?? 'installation') === 'installation',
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

/** Said wherever an extension gains, or has, access to a model. */
export const modelNotice = (i18n = englishI18n()) =>
  t(i18n)`This extension can send workspace data to Anthropic for AI processing.`;

/** What the extension may do, in plain words. */
export const accessText = (
  scopes: readonly string[],
  uses: readonly string[] = [],
  i18n = englishI18n(),
) =>
  [
    scopes.includes('write')
      ? t(i18n)`This extension can read and change this workspace’s data.`
      : t(i18n)`This extension can read this workspace’s data.`,
    uses.includes('agent') ? t(i18n)`It can hand tasks to the workspace agent.` : '',
    uses.includes('agent') || uses.includes('model') ? modelNotice(i18n) : '',
  ]
    .filter(Boolean)
    .join(' ');

/** What waits for a destination, in the extension's own words. */
export const waitingLabels = (installation: Installation, release: Release | undefined) =>
  installation.waiting?.map((item) => {
    const binding = release?.manifest.bindings?.find((entry) => entry.key === item.binding);
    return (
      (item.kind === 'field'
        ? binding?.fields.find((field) => field.key === item.key)?.label
        : binding?.label) ?? item.label
    );
  }) ?? [];
