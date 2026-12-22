import { Trans, useLingui } from '@lingui/react/macro';
import { WHATSAPP_REGISTRATION_ID } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import {
  Activity,
  Cpu,
  Ellipsis,
  KeyRound,
  LayoutList,
  Server,
  Settings2,
  ShieldCheck,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useAccount } from '../../accounts/context.js';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { formatFor } from '../../locales/format.js';
import { ActorBadge } from '../../provenance/index.js';
import {
  Badge,
  Button,
  Checkbox,
  CopyButton,
  Dialog,
  Empty,
  Input,
  Loading,
  Menu,
  MenuAction,
  MenuSeparator,
  Muted,
  Notice,
  Page,
  Row,
  Stack,
  Tabs,
} from '../../ui/index.js';
import { SAVE_SHORTCUT, submitOnShortcut } from '../../ui/keyboard.js';
import {
  ReviewCard,
  ReviewCardBody,
  ReviewCardFooter,
  ReviewCardHeader,
  ReviewIcon,
} from '../../ui/review.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';
import { OperationFailure } from '../automations/failure.js';
import { failedToLoad, QueryError, useView } from '../state.js';
import { BindingSummary } from './bindings.js';
import { ExtensionIcon, extensionName } from './branding.js';
import { MemberConnectionPanel } from './connections.js';
import { BindingDecisions } from './decisions.js';
import { InboxAddressCard, inboxAddressSetting } from './inbox-address.js';
import {
  accessText,
  canReconnect,
  canSuggest,
  detailKey,
  errorText,
  hasInstallationSettings,
  holdText,
  type Installation,
  initialSettings,
  installedRelease,
  isGone,
  queryKey,
  type Release,
  runtimeMissing,
  stateLabel,
  status,
  useExtensions,
  useRefreshExtensions,
} from './model.js';
import { RunHistory } from './run-history.js';
import { SettingFields } from './setting-fields.js';
import { ExtensionCard, ExtensionFacts } from './surface.js';
import { WhatsAppSettings } from './whatsapp-settings.js';

type Settings = Installation['settings'];
type Tab = 'overview' | 'connections' | 'bindings' | 'settings' | 'runs' | 'credentials';

/** `/extensions/:id`: one installed extension, its state up top and the rest in tabs. */
/** Every extension page's breadcrumb leads back to the list. */
const crumbLink = { to: '/extensions' } as const;

export function ExtensionPage() {
  const { t, i18n } = useLingui();
  const { id } = useParams({ strict: false }) as { id: string };
  const { data, error, retry, fetching } = useExtensions();
  if (error)
    return (
      <Page eyebrow={t`Extensions`} eyebrowLink={crumbLink} title={t`Extension`}>
        <QueryError
          error={error}
          title={t`Couldn’t load this extension`}
          retry={retry}
          retrying={fetching}
        />
      </Page>
    );
  if (!data)
    return (
      <Page eyebrow={t`Extensions`} eyebrowLink={crumbLink} title={t`Extension`}>
        <Loading>
          <Trans>Loading extension…</Trans>
        </Loading>
      </Page>
    );
  const installation = data.installed.find((i) => i.id === id);
  if (!installation)
    return (
      <Page eyebrow={t`Extensions`} eyebrowLink={crumbLink} title={t`Extension`}>
        <Empty
          title={t`Extension not found`}
          description={t`It is not installed in this workspace, or the address is wrong.`}
        />
        <Link to="/extensions" className="text-sm underline">
          <Trans>All extensions</Trans>
        </Link>
      </Page>
    );
  return (
    <InstalledExtension
      installation={installation}
      release={installedRelease(data.releases, installation)}
    />
  );
}

function InstalledExtension({
  installation,
  release,
}: {
  installation: Installation;
  release: Release | undefined;
}) {
  const { t, i18n } = useLingui();
  const upgrade = installation.availableUpgrade;
  const { session } = useWorkspace();
  const accountState = useAccount();
  const navigate = useNavigate();
  const { search, setSearch } = useView();
  const refresh = useRefreshExtensions();
  const admin = canMutate(session, 'admin');
  const [runsConnection, setRunsConnection] = useState<string | undefined>();
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  // Kept here: the settings form starts again from each new revision, saved or not.
  const [savedRevision, setSavedRevision] = useState<number | undefined>();
  // After an OAuth return: the Connections tab keeps the notice; the address drops it.
  const [returned] = useState(search.connect);
  useEffect(() => {
    if (returned) void setSearch({ connect: undefined }, { replace: true });
  }, [returned, setSearch]);
  const action = useMutation({
    mutationFn: (kind: 'enable' | 'disable' | 'uninstall') =>
      kind === 'enable'
        ? api.enableExtension(installation.id)
        : kind === 'disable'
          ? api.disableExtension(installation.id)
          : api.uninstallExtension(installation.id),
    onSuccess: async (_, kind) => {
      await refresh();
      if (kind === 'uninstall') void navigate({ to: '/extensions' });
    },
  });
  const manifest = release?.manifest;
  const name = extensionName(
    installation.registrationId,
    manifest?.name ?? t`Unavailable extension`,
  );
  const gone = isGone(installation);
  const tabs: { value: Tab; label: string; hint?: string }[] = [
    { value: 'overview', label: t`Overview` },
    ...(manifest?.connection === 'member'
      ? [
          {
            value: 'connections' as const,
            label: t`Connections`,
            hint: t`Each person connects their own account. What it brings in is shared with the workspace.`,
          },
        ]
      : []),
    ...(manifest?.bindings?.length && !gone
      ? [
          {
            value: 'bindings' as const,
            label: t`Destinations`,
            hint: t`Which field each value this extension finds is written to.`,
          },
        ]
      : []),
    ...(admin && manifest && !gone ? [{ value: 'settings' as const, label: t`Settings` }] : []),
    {
      value: 'runs',
      label: t`Runs`,
      hint: t`Each time the extension did work for this workspace, and how it ended.`,
    },
    ...(admin && manifest?.execution === 'standalone'
      ? [
          {
            value: 'credentials' as const,
            label: t`App credentials`,
            hint: t`Keys and connections the app uses to reach this workspace.`,
          },
        ]
      : []),
  ];
  // With a connection per person, connecting your own account is what you came for.
  const opening: Tab = manifest?.connection === 'member' ? 'connections' : 'overview';
  const tab: Tab = tabs.some((t) => t.value === search.tab) ? (search.tab as Tab) : opening;
  const { label, tone } = status(installation, i18n);
  const reconnect = admin && release && canReconnect(release, installation);
  const canEnable = admin && ['disabled', 'setup_failed'].includes(installation.state);
  const canDisable =
    admin && ['active', 'installing', 'upgrading', 'setup_failed'].includes(installation.state);
  const showMenu = reconnect || canEnable || canDisable || (admin && !gone);
  return (
    <Page
      eyebrow={t`Extensions`}
      eyebrowLink={crumbLink}
      title={name}
      avatar={<ExtensionIcon registrationId={installation.registrationId} />}
      {...(manifest ? { description: manifest.description } : {})}
      actions={
        <>
          {admin &&
          (upgrade?.reason === 'input_required' ||
            upgrade?.reason === 'downgraded' ||
            upgrade?.reason === 'ai_review_required') ? (
            <Button size="small" variant="primary" asChild>
              <Link to="/extensions/$id/upgrade" params={{ id: installation.id }}>
                <Trans>Upgrade to</Trans> {upgrade.version}
              </Link>
            </Button>
          ) : null}
          {showMenu ? (
            <Menu
              label={t`Extension actions`}
              align="end"
              trigger={
                <Button
                  size="iconSmall"
                  aria-label={t`Extension actions`}
                  disabled={action.isPending}
                >
                  <Ellipsis size={16} />
                </Button>
              }
            >
              {reconnect ? (
                <MenuAction
                  onSelect={() =>
                    void navigate({
                      to: '/extensions/$id/reconnect',
                      params: { id: installation.id },
                    })
                  }
                >
                  <Trans>Reconnect</Trans>
                </MenuAction>
              ) : null}
              {canEnable ? (
                <MenuAction onSelect={() => action.mutate('enable')}>
                  <Trans>Enable</Trans>
                </MenuAction>
              ) : null}
              {canDisable ? (
                <MenuAction onSelect={() => action.mutate('disable')}>
                  <Trans>Disable</Trans>
                </MenuAction>
              ) : null}
              {admin && !gone ? (
                <>
                  <MenuSeparator />
                  <MenuAction destructive onSelect={() => setConfirmUninstall(true)}>
                    <Trans>Uninstall</Trans>
                  </MenuAction>
                </>
              ) : null}
            </Menu>
          ) : null}
        </>
      }
    >
      <Row>
        <Badge tone={tone}>{label}</Badge>
        <Muted>
          <Trans>Version</Trans> {installation.version}
        </Muted>
      </Row>
      {release?.manifest.execution === 'standalone' && installation.state === 'active' ? (
        <Muted>
          <Trans>
            To use additional scopes, issue a new installation key or reconnect the app with OAuth.
          </Trans>
        </Muted>
      ) : null}
      {action.error ? <Notice error>{<OperationFailure error={action.error} />}</Notice> : null}
      {upgrade ? (
        <Notice announce={false}>
          <Trans>Version</Trans> {upgrade.version} <Trans>is waiting.</Trans>{' '}
          {holdText(upgrade.reason, i18n)} {upgrade.inputKeys?.join(', ')}
        </Notice>
      ) : null}
      {installation.waiting?.length ? (
        <Notice announce={false}>
          <Trans>Waiting for destinations:</Trans>{' '}
          {installation.waiting.map((item) => item.label).join(', ')}.
        </Notice>
      ) : null}
      {release && admin && installation.state === 'active' && installation.waiting?.length ? (
        <BindingDecisions installation={installation} release={release} waitingOnly />
      ) : null}
      {runtimeMissing(installation) ? (
        <Notice>
          <Trans>
            Your server cannot run this extension right now. Pending work is saved. Contact your
            server operator to restore it.
          </Trans>
        </Notice>
      ) : null}
      {installation.lastError ? (
        <Notice error>{errorText(installation.lastError, i18n)}</Notice>
      ) : null}
      <Tabs
        sticky
        wrapLabels
        items={tabs}
        value={tab}
        onChange={(value) => void setSearch({ tab: value === opening ? undefined : value })}
      />
      {tab === 'overview' ? (
        <>
          {installation.registrationId === WHATSAPP_REGISTRATION_ID ? <WhatsAppSettings /> : null}
          {inboxAddressSetting(installation.registrationId) ? (
            <InboxAddressCard installation={installation} />
          ) : null}
          <Overview installation={installation} release={release} />
        </>
      ) : tab === 'connections' && release ? (
        <MemberConnectionPanel
          installation={installation}
          release={release}
          admin={admin}
          onChanged={refresh}
          returned={returned}
          onRuns={(connection) => {
            setRunsConnection(connection);
            void setSearch({ tab: 'runs' });
          }}
        />
      ) : tab === 'bindings' && release ? (
        <MappingSummary release={release} installation={installation} admin={admin} />
      ) : tab === 'settings' && release ? (
        <SettingsForm
          key={installation.settingsRevision}
          release={release}
          installation={installation}
          reconnect={!!reconnect}
          saved={savedRevision !== undefined && savedRevision === installation.settingsRevision}
          onSaved={(revision) => {
            setSavedRevision(revision);
            return refresh();
          }}
          onDismiss={() => setSavedRevision(undefined)}
        />
      ) : tab === 'runs' ? (
        <RunHistory
          key={`${installation.id}:${runsConnection ?? 'all'}`}
          installation={installation}
          admin={admin}
          {...(runsConnection ? { connection: runsConnection } : {})}
          onAll={() => setRunsConnection(undefined)}
        />
      ) : tab === 'credentials' ? (
        <InstallationCredentials installation={installation} keyMode={!accountState} />
      ) : null}
      {installation.stateChangedBy ? <ActorBadge actor={installation.stateChangedBy} /> : null}
      {confirmUninstall ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !action.isPending) setConfirmUninstall(false);
          }}
          title={t`Uninstall ${name}?`}
        >
          <Stack>
            <p className="text-sm">
              <Trans>
                It loses its access to this workspace and stops running. The data it brought in, the
                fields it added and its saved views stay.
              </Trans>
            </p>
            {manifest?.oauth && installation.connectionMethods?.includes('oauth') ? (
              <p className="text-sm">
                <Trans>Retainer will try for up to a day to give up each member's access in</Trans>{' '}
                {stateLabel(name)}
                <Trans>. Members can check</Trans> {stateLabel(name)}
                <Trans>'s Connected apps.</Trans>
              </p>
            ) : null}
            <Row>
              <Button
                variant="destructive"
                disabled={action.isPending}
                onClick={() => action.mutate('uninstall')}
              >
                {action.isPending ? t`Uninstalling…` : t`Uninstall`}
              </Button>
              <Button disabled={action.isPending} onClick={() => setConfirmUninstall(false)}>
                <Trans>Cancel</Trans>
              </Button>
            </Row>
          </Stack>
        </Dialog>
      ) : null}
    </Page>
  );
}

function Overview({
  installation,
  release,
}: {
  installation: Installation;
  release: Release | undefined;
}) {
  const { t, i18n } = useLingui();
  return (
    <div className="grid min-w-0 gap-3 lg:grid-cols-2">
      <ExtensionCard title={t`Access`} icon={ShieldCheck}>
        <p className="text-sm">
          {accessText(
            installation.grantedScopes,
            installation.grantedActor,
            installation.grantedUses,
          )}
        </p>
      </ExtensionCard>
      {installation.grantedUses.includes('model') ? (
        <ExtensionCard title={t`Model use this month`} icon={Cpu}>
          <ModelUsage installationId={installation.id} />
        </ExtensionCard>
      ) : null}
      {release?.manifest.source && release.manifest.connection === 'workspace' ? (
        <ExtensionCard title={t`Sync`} icon={Activity}>
          <SourceSyncStatus installationId={installation.id} />
        </ExtensionCard>
      ) : null}
      <ExtensionCard title={t`Where it runs`} icon={Server}>
        {release ? (
          <p className="text-sm">
            {release.manifest.execution === 'standalone'
              ? t`As its own app, which reaches this workspace with its app credentials.`
              : t`On this server.`}
          </p>
        ) : (
          <Muted>
            <Trans>This server no longer offers the installed version of this extension.</Trans>
          </Muted>
        )}
      </ExtensionCard>
    </div>
  );
}

/** Tokens the extension's model calls used this calendar month. */
function ModelUsage({ installationId }: { installationId: string }) {
  const { t, i18n } = useLingui();
  const usage = useQuery({
    queryKey: [...queryKey, 'usage', installationId],
    queryFn: ({ signal }) => api.extensionUsage(installationId, signal),
  });
  if (failedToLoad(usage))
    return (
      <QueryError
        error={usage.error}
        title={t`Couldn’t load extension usage`}
        retry={() => void usage.refetch()}
        retrying={usage.isFetching}
      />
    );
  if (!usage.data)
    return (
      <Muted>
        <Trans>Loading model use…</Trans>
      </Muted>
    );
  const model = usage.data.model;
  if (!model.requests)
    return (
      <Muted>
        <Trans>No model calls yet this month.</Trans>
      </Muted>
    );
  const number = formatFor(i18n);
  return (
    <ExtensionFacts
      items={[
        [t`Calls`, number.number(model.requests)],
        [
          t`Input tokens`,
          number.number(model.inputTokens + model.cacheReadTokens + model.cacheWriteTokens),
        ],
        [t`Output tokens`, number.number(model.outputTokens)],
      ]}
    />
  );
}

/** Settings that apply without a review: credentials and account settings need Reconnect. */
function SettingsForm({
  release,
  installation,
  reconnect,
  saved,
  onSaved,
  onDismiss,
}: {
  release: Release;
  installation: Installation;
  reconnect: boolean;
  /** Whether this revision is the one just saved here. */
  saved: boolean;
  onSaved: (revision: number) => Promise<unknown>;
  onDismiss: () => void;
}) {
  const { t, i18n } = useLingui();
  const [values, setValues] = useState<Settings>(() => initialSettings(release, installation));
  const save = useMutation({
    mutationFn: () =>
      api.updateExtensionSettings(installation.id, {
        expectedRevision: installation.settingsRevision,
        settings: values,
      }),
    onSuccess: (updated) => onSaved(updated.settingsRevision),
  });
  const address = inboxAddressSetting(installation.registrationId);
  const omitSettings = ['createPeople', ...(address ? [address] : [])];
  const hasSettings = hasInstallationSettings(release, omitSettings);
  usePageShortcuts(
    hasSettings && !save.isPending
      ? { label: t`Extension settings`, entries: [[t`Save extension settings`, SAVE_SHORTCUT]] }
      : undefined,
  );
  if (!hasSettings) return <Empty quiet title={t`This extension has no settings`} />;
  return (
    <form
      className="flex max-w-2xl flex-col gap-4"
      onKeyDown={(event) => submitOnShortcut(event, 's')}
      onSubmit={(e) => {
        e.preventDefault();
        if (!save.isPending) save.mutate();
      }}
    >
      <ExtensionCard
        title={t`Workspace settings`}
        icon={Settings2}
        actions={
          <>
            <Button
              type="submit"
              variant="primary"
              shortcut={SAVE_SHORTCUT}
              disabled={save.isPending}
            >
              {save.isPending ? t`Saving…` : t`Save settings`}
            </Button>
            {reconnect ? (
              <Button asChild>
                <Link to="/extensions/$id/reconnect" params={{ id: installation.id }}>
                  <Trans>Change credentials</Trans>
                </Link>
              </Button>
            ) : null}
          </>
        }
      >
        {save.error ? <Notice error>{<OperationFailure error={save.error} />}</Notice> : null}
        {saved ? (
          <Notice onDismiss={onDismiss}>
            <Trans>Settings saved.</Trans>
          </Notice>
        ) : null}
        <fieldset disabled={save.isPending} className="flex flex-col gap-4">
          <SettingFields
            release={release}
            omitSettings={omitSettings}
            values={values}
            secrets={{}}
            existing={installation}
            references={{}}
            onChange={(key, value) => {
              setValues((v) => ({ ...v, [key]: value }));
              onDismiss();
            }}
            onSecret={() => {}}
          />
        </fieldset>
        <Muted>
          <Trans>
            Saving stops pending runs and starts again with the new values. The connection stays on
            and its app keys keep working.
          </Trans>
        </Muted>
      </ExtensionCard>
    </form>
  );
}

/** The approved mapping of an installation, with what needs a remap. */
function MappingSummary({
  release,
  installation,
  admin,
}: {
  release: Release;
  installation: Installation;
  admin: boolean;
}) {
  const { t, i18n } = useLingui();
  const { schema } = useWorkspace();
  const navigate = useNavigate();
  const suggest = useMutation({
    mutationFn: async () => {
      await api.configureExtension(installation.id);
      void navigate({ to: '/extensions/$id/bindings', params: { id: installation.id } });
    },
  });
  const detail = useQuery({
    queryKey: detailKey(installation.id),
    queryFn: ({ signal }) => api.extension(installation.id, signal),
  });
  if (failedToLoad(detail))
    return (
      <QueryError
        error={detail.error}
        title={t`Couldn’t load extension details`}
        retry={() => void detail.refetch()}
        retrying={detail.isFetching}
      />
    );
  if (!release.manifest.bindings || !detail.data?.bindingChoices)
    return (
      <Muted>
        <Trans>Loading destinations…</Trans>
      </Muted>
    );
  const name = extensionName(release.manifest.universalId, release.manifest.name);
  return (
    <ReviewCard>
      <ReviewCardHeader
        leading={<ReviewIcon icon={LayoutList} />}
        title={t`Where ${name} saves data`}
      />
      <ReviewCardBody>
        <BindingSummary
          extension={name}
          declarations={release.manifest.bindings}
          choices={detail.data.bindingChoices}
          objects={schema.objects}
        />
        {suggest.error ? <Notice error>{<OperationFailure error={suggest.error} />}</Notice> : null}
      </ReviewCardBody>
      {admin ? (
        <ReviewCardFooter>
          {canSuggest(release, installation) ? (
            <Button disabled={suggest.isPending} onClick={() => suggest.mutate()}>
              {suggest.isPending ? t`Requesting suggestions…` : t`Get suggestions`}
            </Button>
          ) : null}
          <Button asChild>
            <Link to="/extensions/$id/bindings" params={{ id: installation.id }}>
              <Trans>Change destinations</Trans>
            </Link>
          </Button>
        </ReviewCardFooter>
      ) : null}
    </ReviewCard>
  );
}

export function SourceSyncStatus({ installationId }: { installationId: string }) {
  const { t, i18n } = useLingui();
  const status = useQuery({
    queryKey: [...queryKey, 'source-sync', installationId],
    queryFn: ({ signal }) => api.sourceSyncStatus(installationId, signal),
    refetchInterval: 15000,
  });
  if (failedToLoad(status))
    return (
      <QueryError
        error={status.error}
        title={t`Couldn’t load connection status`}
        retry={() => void status.refetch()}
        retrying={status.isFetching}
      />
    );
  if (!status.data)
    return (
      <Muted>
        <Trans>Loading source progress…</Trans>
      </Muted>
    );
  return (
    <section aria-label={t`Source sync progress`} className="flex flex-col gap-1 text-sm">
      <p>
        {status.data.lastSuccessfulScanAt
          ? t`Last successful scan: ${new Date(status.data.lastSuccessfulScanAt).toLocaleString()}`
          : t`No successful source scan yet.`}
      </p>
      {status.data.activeScan ? (
        <p>
          <Trans>Source scan in progress.</Trans>
        </p>
      ) : null}
      <p>
        {status.data.pendingItems} <Trans>pending imports ·</Trans> {status.data.failedItems}{' '}
        <Trans>failed imports</Trans>
      </p>
      <Muted small>
        <Trans>
          A completed scan can still have pending or failed imports. See Runs for details.
        </Trans>
      </Muted>
    </section>
  );
}

export function InstallationCredentials({
  installation,
  keyMode = true,
}: {
  installation: Installation;
  keyMode?: boolean;
}) {
  const { t, i18n } = useLingui();
  const client = useQueryClient();
  const [scopes, setScopes] = useState<('read' | 'write')[]>(installation.grantedScopes);
  const [issued, setIssued] = useState<Awaited<ReturnType<typeof api.createExtensionKey>> | null>(
    null,
  );
  const selected = scopes.filter((scope) => installation.grantedScopes.includes(scope));
  const credentials = useQuery({
    queryKey: [...queryKey, 'credentials', installation.id],
    queryFn: ({ signal }) => api.extensionCredentials(installation.id, signal),
  });
  const issue = useMutation({
    mutationFn: () =>
      api.createExtensionKey(installation.id, {
        expectedGeneration: installation.generation,
        scopes: selected,
      }),
    onSuccess: (key) => {
      setIssued(key);
      void client.invalidateQueries({ queryKey });
    },
    onError: () => {
      void client.invalidateQueries({ queryKey });
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api.revokeExtensionCredential(installation.id, id),
    onSuccess: () => client.invalidateQueries({ queryKey }),
  });
  return (
    <div className="flex max-w-2xl flex-col gap-5">
      <Muted>
        <Trans>
          These credentials work for this app in this workspace. They have no access to personal
          memory.
        </Trans>
      </Muted>
      {!keyMode ? (
        <Muted>
          <Trans>
            Start a connection from the app to approve access. Revoke its connection here to
            disconnect it.
          </Trans>
        </Muted>
      ) : null}
      {credentials.error ? (
        <QueryError
          error={credentials.error}
          title={t`Couldn’t load credentials`}
          retry={() => void credentials.refetch()}
          retrying={credentials.isFetching}
        />
      ) : null}
      {issue.error ? (
        <Notice error>
          <OperationFailure error={issue.error} />
        </Notice>
      ) : null}
      {revoke.error ? <Notice error>{<OperationFailure error={revoke.error} />}</Notice> : null}
      {!keyMode ? null : issued ? (
        <ExtensionCard title={t`New key`} icon={KeyRound}>
          <Stack>
            <Notice>
              <Trans>Copy this key now. It is shown only once.</Trans>
            </Notice>
            <Row nowrap>
              <Input aria-label={t`Installation key`} readOnly value={issued.key} />
              <CopyButton value={issued.key} label={t`Copy installation key`} />
            </Row>
            <Row>
              <Button
                onClick={() => {
                  // The key is gone for good; the next one starts from the full access again.
                  setIssued(null);
                  setScopes(installation.grantedScopes);
                }}
              >
                <Trans>Done</Trans>
              </Button>
            </Row>
          </Stack>
        </ExtensionCard>
      ) : (
        <ExtensionCard title={t`Create a key`} icon={KeyRound}>
          <Stack>
            {installation.grantedScopes.map((scope) => (
              <Checkbox
                key={scope}
                variant="card"
                checked={selected.includes(scope)}
                onChange={(event) =>
                  setScopes(
                    event.currentTarget.checked
                      ? [...selected, scope]
                      : selected.filter((s) => s !== scope),
                  )
                }
                label={scope === 'read' ? t`Read workspace data` : t`Write workspace data`}
              />
            ))}
            <Row>
              <Button
                disabled={installation.state !== 'active' || !selected.length || issue.isPending}
                onClick={() => issue.mutate()}
              >
                {issue.isPending ? t`Creating key…` : t`Create installation key`}
              </Button>
            </Row>
            {installation.state !== 'active' ? (
              <Muted>
                <Trans>Enable this app before creating a new key.</Trans>
              </Muted>
            ) : null}
          </Stack>
        </ExtensionCard>
      )}
      {credentials.data?.credentials.length ? (
        <ExtensionCard title={t`Keys and connections`} icon={KeyRound}>
          <ul
            aria-label={t`App credentials`}
            className="flex flex-col divide-y divide-border rounded-lg border border-border"
          >
            {credentials.data.credentials.map((credential) => (
              <li
                key={credential.id}
                className="flex flex-wrap items-center gap-3 bg-muted/30 px-3 py-2.5 text-sm"
              >
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  {credential.prefix ?? t`OAuth connection`} ·{' '}
                  {credential.active ? t`Active` : t`Inactive`}
                </span>
                {credential.active ? (
                  <Button
                    size="small"
                    disabled={revoke.isPending}
                    onClick={() => revoke.mutate(credential.id)}
                  >
                    <Trans>Revoke</Trans> {credential.prefix ?? t`connection`}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </ExtensionCard>
      ) : null}
    </div>
  );
}
