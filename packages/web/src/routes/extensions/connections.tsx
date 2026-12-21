import type { MessageDescriptor } from '@lingui/core';
import { msg, t as translate } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type {
  ExtensionConnection,
  ExtensionInstallation,
  ExtensionManifest,
} from '@retainer/extension';
import { RetainerApiError } from '@retainer/sdk';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Cable, KeyRound, List, Unplug, UsersRound } from 'lucide-react';
import { type RefObject, useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { useAccount } from '../../accounts/context.js';
import { api, useWorkspace } from '../../api/client.js';
import { useUiFormat } from '../../locales/format.js';
import { ActionGroup, Badge, Button, Checkbox, Muted, Notice, Row, Stack } from '../../ui/index.js';
import { OperationFailure, operationFailure } from '../automations/failure.js';
import { englishI18n } from '../records/words.js';
import { QueryError } from '../state.js';
import { extensionName } from './branding.js';
import { CalendarSourcesPicker } from './calendar-sources.js';
import {
  forgetAttempt,
  loginHint,
  navigation,
  saveAttempt,
  savedAttempts,
} from './connect-return.js';
import { stateLabel as label } from './model.js';
import { SettingFields } from './setting-fields.js';
import { ExtensionCard, ExtensionFacts } from './surface.js';

type Release = {
  manifest: Pick<ExtensionManifest, 'name' | 'settings'> &
    Partial<Pick<ExtensionManifest, 'oauth' | 'gettingStarted'>>;
};
type Values = Record<string, string | boolean | number>;
/** An OAuth connection that imports nothing until the member connects again. */
const failing = (c: ExtensionConnection) =>
  c.state === 'setup_failed' || c.state === 'needs_reconnect' || c.health === 'needs_reconnect';
/** The reason for an OAuth connection's error (Tamloot connect spec 6.2), else today's text. */
function oauthError(
  code: string,
  c: ExtensionConnection,
  provider: string,
  i18n = englishI18n(),
): string | null {
  const setupFailed = c.state === 'setup_failed';
  if (code === 'calendar_scope_missing')
    return translate(
      i18n,
    )`Retainer needs access to your calendar events. Connect again and leave the calendar box ticked.`;
  if (code === 'account_mismatch')
    return translate(
      i18n,
    )`This is a different Google account. Disconnect the current account before switching.`;
  if (code === 'provider_unauthorized')
    return setupFailed
      ? translate(i18n)`${provider} didn't finish connecting. Try again.`
      : translate(
          i18n,
        )`Retainer's access to this ${provider} account ended. Connect again to resume imports.`;
  if (code === 'source_account_changed')
    return translate(
      i18n,
    )`You approved a different ${provider} account. Connect again with the first one, or disconnect to switch.`;
  if (!setupFailed) return null;
  if (code === 'release_backlog')
    return translate(
      i18n,
    )`${provider} couldn't be reached to end an earlier connection. Try again in a few minutes.`;
  if (code === 'exchange_interrupted')
    return translate(i18n)`${provider} didn't finish connecting. Try again.`;
  if (code === 'lost_backlog')
    return translate(
      i18n,
    )`Connecting to ${provider} was interrupted too many times. Disconnect, then connect again. To end any access left behind, revoke Retainer in ${provider}: Settings → Connected apps. That disconnects every Retainer workspace that uses this ${provider} account.`;
  return null;
}
/** What went wrong with a connection, for its credential: OAuth reasons when `provider` is given. */
export function connectionError(
  code: string,
  c?: ExtensionConnection,
  provider?: string,
  i18n = englishI18n(),
) {
  if (c?.credential === 'oauth' && provider) {
    const text = oauthError(code, c, provider, i18n);
    if (text) return text;
  }
  if (code === 'provider_unauthorized')
    return translate(i18n)`Your key no longer works. Reconnect with a new key.`;
  if (code === 'source_account_changed')
    return translate(
      i18n,
    )`This key belongs to a different account. Disconnect before connecting that account.`;
  if (code === 'source_account_in_use')
    return translate(i18n)`This account is already connected in this workspace.`;
  return translate(
    i18n,
  )`This connection needs attention. Review its status and reconnect if necessary.`;
}
export function MemberConnectionPanel({
  installation,
  release,
  admin,
  onChanged,
  onRuns,
  returned,
}: {
  installation: ExtensionInstallation;
  release: Release;
  admin: boolean;
  onChanged: () => Promise<unknown>;
  onRuns: (connection: string) => void;
  /** `?connect=` after an OAuth return: `declined` or `failed`. */
  returned?: string | undefined;
}) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace(),
    client = useQueryClient();
  // The manifest decides how connections and notices look; the offered
  // methods only decide which connect actions are shown (spec 4.8, 6.2).
  const gmail = release.manifest.name === 'gmail';
  const calendar = release.manifest.name === 'google-calendar';
  const oauthRelease = !!release.manifest.oauth,
    oauth = oauthRelease && !!installation.connectionMethods?.includes('oauth'),
    keyMethod =
      !gmail &&
      (installation.connectionMethods
        ? installation.connectionMethods.includes('key')
        : !oauthRelease),
    provider = extensionName(installation.registrationId, label(release.manifest.name));
  const key = [session.workspace.id, 'extension-connections', installation.id];
  const connections = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.extensionConnections(installation.id, signal),
    refetchInterval: (query) =>
      query.state.data?.connections.some((c) => c.state === 'connecting') ? 3000 : 15000,
  });
  const [form, setForm] = useState<{ connection?: ExtensionConnection } | null>(null);
  const refresh = async () => {
    await Promise.all([client.invalidateQueries({ queryKey: key }), onChanged()]);
  };
  const disconnect = useMutation({
    mutationFn: (id: string) => api.disconnectExtension(installation.id, id),
    onSuccess: refresh,
  });
  const own = connections.data?.connections.find(
    (c) => c.owner.id === session.actor.id && c.state !== 'disconnected',
  );
  const human = session.actor.type === 'user',
    enabled = installation.state === 'active';
  const [reconnecting, setReconnecting] = useState(false);
  const [returnNotice, setReturnNotice] = useState<string | null>(() =>
    !oauthRelease
      ? null
      : returned === 'declined'
        ? `${provider} isn't connected: the request was declined. You can try again.`
        : returned === 'failed'
          ? `${provider} isn't connected: connecting took too long. Try again.`
          : null,
  );
  // A saved attempt with no connection and no result never came back (spec 6.2).
  const checked = useRef(false);
  useEffect(() => {
    if (!oauthRelease || !connections.data || checked.current) return;
    checked.current = true;
    const saved = savedAttempts(session.workspace.id, installation.id);
    for (const state of saved) forgetAttempt(state);
    if (saved.length && !own && !returned)
      setReturnNotice(`${provider} isn't connected. You can try again.`);
  }, [
    oauthRelease,
    connections.data,
    own,
    returned,
    provider,
    session.workspace.id,
    installation.id,
  ]);
  const ownOAuth = oauthRelease && own?.credential === 'oauth';
  // OAuth errors and incomplete revocations can outlive an offered OAuth method.
  const showOAuthReasons =
    oauth ||
    (oauthRelease && !!connections.data?.connections.some((c) => c.credential === 'oauth'));
  const members = admin ? connections.data?.connections.filter((c) => c.id !== own?.id) : undefined;
  return (
    <Stack>
      <div className="max-w-2xl">
        <ExtensionCard
          title={t`Your ${provider} connection`}
          icon={Cable}
          actions={
            own ? (
              <div className="w-full">
                <ActionGroup label={t`Connection actions`} stack className="justify-end">
                  {human && (ownOAuth ? oauth && !failing(own) : keyMethod) ? (
                    <Button
                      disabled={!enabled}
                      aria-label={t`Reconnect account`}
                      aria-expanded={ownOAuth ? reconnecting : undefined}
                      onClick={() =>
                        ownOAuth ? setReconnecting((open) => !open) : setForm({ connection: own })
                      }
                    >
                      <Trans>Reconnect</Trans>
                    </Button>
                  ) : null}
                  <Button onClick={() => onRuns(own.id)}>
                    <List size={15} aria-hidden />
                    <Trans>View runs</Trans>
                  </Button>
                  {human ? (
                    <Button
                      variant="ghost"
                      aria-label={t`Disconnect account`}
                      disabled={disconnect.isPending}
                      onClick={() => disconnect.mutate(own.id)}
                    >
                      <Unplug size={15} aria-hidden />
                      <Trans>Disconnect</Trans>
                    </Button>
                  ) : null}
                </ActionGroup>
              </div>
            ) : undefined
          }
        >
          {returnNotice ? (
            <Notice onDismiss={() => setReturnNotice(null)}>{returnNotice}</Notice>
          ) : null}
          {oauthRelease && installation.releaseNotice ? (
            <ReleaseNotice
              key={installation.releaseNotice.at}
              installation={installation}
              notice={installation.releaseNotice}
              provider={provider}
              revokeUrl={release.manifest.oauth?.revokeUrl}
              onChanged={onChanged}
            />
          ) : null}
          {connections.error ? (
            <QueryError
              error={connections.error}
              title={t`Couldn’t load connections`}
              retry={() => void connections.refetch()}
              retrying={connections.isFetching}
            />
          ) : null}
          {disconnect.error ? (
            <Notice error>{<OperationFailure error={disconnect.error} />}</Notice>
          ) : null}
          {!connections.data && !connections.error ? (
            <Muted>
              <Trans>Loading your connection…</Trans>
            </Muted>
          ) : ownOAuth && own ? (
            <OAuthConnection
              connection={own}
              installation={installation}
              release={release}
              provider={provider}
              human={human}
              available={oauth}
              enabled={enabled}
              reconnecting={reconnecting}
            />
          ) : own ? (
            <>
              {gmail && typeof own.settings.gmailAddress === 'string' ? (
                <p className="text-base font-semibold">{own.settings.gmailAddress}</p>
              ) : own.owner.name ? (
                <p className="text-base font-semibold">{own.owner.name}</p>
              ) : null}
              <ConnectionBadges connection={own} />
              {gmail ? (
                <Muted>
                  {own.settings.gmailCompose === true
                    ? t`Drafting and sending email is allowed.`
                    : t`Import only. To draft and send email, disconnect and connect again, allowing it.`}
                </Muted>
              ) : null}
              <ConnectionScan connection={own} />
              {own.lastError ? (
                <Notice>
                  {gmail && own.lastError === 'provider_unauthorized'
                    ? t`Gmail access ended. Disconnect this account and connect it again.`
                    : connectionError(own.lastError, undefined, undefined, i18n)}
                </Notice>
              ) : null}
            </>
          ) : connections.data ? (
            <>
              {human && oauth && calendar ? null : (
                <Muted>
                  {human
                    ? t`Connect your own account to share its data with this workspace.`
                    : t`A person must connect their account. Sign in with a user key or a person’s session.`}
                </Muted>
              )}
              {human && gmail ? (
                <GmailAuthorization
                  key={JSON.stringify([installation.id, installation.settings.historyDays])}
                  installation={installation}
                  onChanged={refresh}
                  enabled={enabled}
                />
              ) : null}
              {human && oauth && calendar ? (
                <Muted>
                  <Trans>
                    Teammates can see the title, time, guests, location, meeting link and
                    description of every event on calendars you choose to import, including personal
                    and private ones. Sync starts with your primary calendar and covers the past
                  </Trans>{' '}
                  {installation.settings.historyDays ?? 90}{' '}
                  <Trans>
                    days through the year ahead. You can also use a whole calendar to block booking
                    times only.
                  </Trans>
                </Muted>
              ) : null}
              {human && oauth ? (
                <OAuthStart
                  installation={installation}
                  release={release}
                  provider={provider}
                  disabled={!enabled}
                />
              ) : null}
              {human && keyMethod ? (
                oauth ? (
                  <div>
                    <Button variant="ghost" disabled={!enabled} onClick={() => setForm({})}>
                      <Trans>Use an API key instead</Trans>
                    </Button>
                  </div>
                ) : (
                  <Button disabled={!enabled} onClick={() => setForm({})}>
                    <Trans>Connect account</Trans>
                  </Button>
                )
              ) : null}
            </>
          ) : null}
          {calendar && human && own?.state === 'active' ? (
            <CalendarSourcesPicker connection={own.id} />
          ) : null}
          {!enabled ? (
            <Muted>
              {['installing', 'upgrading'].includes(installation.state)
                ? t`Workspace setup is still running. Connect after it finishes.`
                : t`An admin must enable this extension before you connect.`}
            </Muted>
          ) : null}
          {own ? (
            <Muted small>
              {gmail
                ? t`Disconnecting stops Gmail imports. Imported messages stay in this workspace. Google’s grant stays active until you remove it in Google Account settings. Removing it may also disconnect Tamloot.`
                : ownOAuth
                  ? t`Disconnecting stops imports now and keeps imported records in the workspace. Retainer then gives up this workspace's access in ${provider}, retrying for up to a day.`
                  : t`Disconnecting keeps imported records in the workspace. A completed scan can still have pending or failed imports.`}
            </Muted>
          ) : null}
        </ExtensionCard>
      </div>
      {form ? (
        <ConnectionForm
          provider={provider}
          installation={installation}
          release={oauthRelease ? keyRequired(release) : release}
          connection={form.connection}
          onClose={() => setForm(null)}
          onSaved={refresh}
        />
      ) : null}
      {members?.length ? (
        <ExtensionCard title={t`Member connections`} icon={UsersRound}>
          <ul aria-label={t`Other member connections`} className="@container space-y-2">
            {members.map((c) => {
              const owner = c.owner.name ?? c.owner.id;
              const reason = c.releaseIncompleteAt
                ? `${provider} access may remain. The member can revoke Retainer in ${provider}.`
                : c.lastError
                  ? connectionError(c.lastError, c, provider, i18n)
                  : null;
              return (
                <li key={c.id} className="space-y-3 rounded-md border border-border px-3 py-3">
                  <div className="grid gap-3 @min-[40rem]:grid-cols-[minmax(8rem,1fr)_minmax(0,2fr)] @min-[40rem]:items-center">
                    <div className="min-w-0 space-y-1">
                      <p dir="auto" className="text-sm font-semibold wrap-anywhere">
                        {owner}
                      </p>
                      <ConnectionBadges connection={c} />
                    </div>
                    <ConnectionScan connection={c} />
                  </div>
                  {showOAuthReasons && reason ? <Notice warning>{reason}</Notice> : null}
                  <ActionGroup className="justify-end">
                    <Button
                      size="small"
                      aria-label={t`View runs for ${owner}`}
                      onClick={() => onRuns(c.id)}
                    >
                      <List size={15} aria-hidden />
                      <Trans>View runs</Trans>
                    </Button>
                    {c.state !== 'disconnected' ? (
                      <Button
                        size="small"
                        variant="ghost"
                        aria-label={t`Disconnect ${owner}`}
                        disabled={disconnect.isPending}
                        onClick={() => disconnect.mutate(c.id)}
                      >
                        <Unplug size={15} aria-hidden />
                        <Trans>Disconnect</Trans>
                      </Button>
                    ) : null}
                  </ActionGroup>
                </li>
              );
            })}
          </ul>
        </ExtensionCard>
      ) : null}
    </Stack>
  );
}

function ConnectionBadges({ connection: { state, health } }: { connection: ExtensionConnection }) {
  const { i18n } = useLingui();
  return (
    <Row>
      <Badge tone={state === 'active' ? 'success' : 'neutral'}>{label(state, i18n)}</Badge>
      {health !== 'ok' && health !== state ? (
        <Badge tone="pending">{label(health, i18n)}</Badge>
      ) : null}
    </Row>
  );
}

function ConnectionScan({ connection }: { connection: ExtensionConnection }) {
  const { t } = useLingui();
  const format = useUiFormat();
  return (
    <ExtensionFacts
      items={[
        [
          t`Last completed scan`,
          connection.lastSuccessfulScanAt
            ? format.timestamp(new Date(connection.lastSuccessfulScanAt))
            : t`No completed scan yet`,
        ],
        [t`Failed imports`, format.number(connection.failedItems)],
      ]}
    />
  );
}

function ConnectionForm({
  provider,
  installation,
  release,
  connection,
  onClose,
  onSaved,
}: {
  provider: string;
  installation: ExtensionInstallation;
  release: Release;
  connection?: ExtensionConnection;
  onClose: () => void;
  onSaved: () => Promise<unknown>;
}) {
  const { t } = useLingui();
  const [values, setValues] = useState<Values>(() => connectionValues(release, connection));
  const [secrets, setSecrets] = useState<Record<string, string>>({}),
    [refs, setRefs] = useState<Record<string, string>>({}),
    [draft, setDraft] = useState(connection?.id);
  const save = useMutation({
    mutationFn: async () => {
      const references = { ...refs };
      let cid = draft;
      for (const [name, value] of Object.entries(secrets)) {
        if (!value) continue;
        const staged = await api.stageExtensionConnectionSecret(installation.id, {
          ...(cid ? { connectionId: cid } : {}),
          name,
          value,
        });
        cid = staged.connectionId;
        setDraft(cid);
        references[name] = staged.pendingSecretId;
        setRefs((previous) => ({ ...previous, [name]: staged.pendingSecretId }));
        setSecrets((previous) => ({ ...previous, [name]: '' }));
      }
      const input = { settings: values, secretRefs: references };
      return connection
        ? api.reconnectExtension(installation.id, connection.id, {
            ...input,
            expectedGeneration: connection.generation,
          })
        : api.connectExtension(installation.id, input);
    },
    onSuccess: async () => {
      await onSaved();
      onClose();
    },
  });
  const title = connection
    ? t`Reconnect your ${provider} account`
    : t`Connect your ${provider} account`;
  return (
    <ExtensionCard title={title} icon={KeyRound}>
      <form
        aria-label={title}
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        <Stack>
          <Muted>
            <Trans>Data synced from this account is shared with the workspace.</Trans>
          </Muted>
          {save.error ? <Notice error>{<OperationFailure error={save.error} />}</Notice> : null}
          <SettingFields
            release={release}
            values={values}
            secrets={secrets}
            references={refs}
            connectionSecrets={connection?.secrets}
            level="connection"
            providedLabel="Provided for connection"
            onChange={(key, value) => setValues((previous) => ({ ...previous, [key]: value }))}
            onSecret={(key, value) => setSecrets((previous) => ({ ...previous, [key]: value }))}
          />
          <ActionGroup>
            <Button type="submit" variant="primary" disabled={save.isPending}>
              {save.isPending
                ? t`Connecting…`
                : connection
                  ? t`Reconnect account`
                  : t`Connect account`}
            </Button>
            <Button disabled={save.isPending} onClick={onClose}>
              <Trans>Cancel</Trans>
            </Button>
          </ActionGroup>
        </Stack>
      </form>
    </ExtensionCard>
  );
}
/** A connection's non-secret settings: its current values, else the manifest's defaults. */
function connectionValues(release: Release, connection?: ExtensionConnection): Values {
  return Object.fromEntries(
    Object.entries(release.manifest.settings).flatMap(([key, definition]) => {
      if (definition.level !== 'connection' || definition.secret) return [];
      const value =
        connection?.settings[key] ??
        definition.default ??
        (definition.type === 'boolean' ? false : undefined);
      return value === undefined ? [] : [[key, value]];
    }),
  );
}
/** With OAuth no connection secret is required in the manifest; the key form still needs its key. */
function keyRequired(release: Release): Release {
  const key = release.manifest.oauth?.keySetting;
  const definition = key ? release.manifest.settings[key] : undefined;
  if (!key || !definition) return release;
  return {
    manifest: {
      ...release.manifest,
      settings: { ...release.manifest.settings, [key]: { ...definition, required: true } },
    },
  };
}
function closePopup(popup: RefObject<Window | null>) {
  popup.current?.close();
  popup.current = null;
}
/** Explicit workspace-sharing consent before opening the Google grant. */
function GmailAuthorization({
  installation,
  onChanged,
  enabled,
}: {
  installation: ExtensionInstallation;
  onChanged: () => Promise<unknown>;
  enabled: boolean;
}) {
  const { t, i18n } = useLingui();
  const id = useId();
  const days = Number(installation.settings.historyDays);
  const [consent, setConsent] = useState(false);
  const [allowSending, setAllowSending] = useState(false);
  const [mode, setMode] = useState<'ready' | 'authorizing' | 'failed' | 'done'>('ready');
  const [error, setError] = useState<MessageDescriptor>();
  const popup = useRef<Window | null>(null);
  const start = useMutation({
    mutationFn: (sending: boolean) => api.authorizeGmail(installation.id, days, sending),
    retry: false,
  });
  const session = start.data;
  const refreshConnection = useEffectEvent(onChanged);

  useEffect(() => () => popup.current?.close(), []);

  useEffect(() => {
    if (mode !== 'authorizing' || !session || !enabled) return;
    let stopped = false;
    let checking = false;

    const check = async () => {
      if (stopped || checking) return;
      if (Date.now() >= Date.parse(session.expiresAt)) {
        setError(msg`Gmail authorization expired. Try again.`);
        setMode('failed');
        return;
      }
      checking = true;
      try {
        const result = await api.finishGmailAuthorization(installation.id, session.attemptId);
        if (!stopped && !('pending' in result)) {
          closePopup(popup);
          setMode('done');
          await refreshConnection();
        }
      } catch (error) {
        if (stopped) return;
        setError(operationFailure(error));
        setMode('failed');
        void refreshConnection();
      } finally {
        checking = false;
      }
    };
    const checkNow = () => void check();
    const timer = window.setInterval(checkNow, 5000);
    window.addEventListener('focus', checkNow);
    document.addEventListener('visibilitychange', checkNow);
    checkNow();
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', checkNow);
      document.removeEventListener('visibilitychange', checkNow);
    };
  }, [enabled, installation.id, mode, session]);

  function reset() {
    closePopup(popup);
    start.reset();
    setMode('ready');
    setError(undefined);
  }

  function authorize() {
    reset();
    const opened = window.open('about:blank', '_blank', 'popup,width=640,height=760');
    if (opened) opened.opener = null;
    popup.current = opened;
    start.mutate(allowSending, {
      onSuccess: ({ connectLink }) => {
        if (popup.current?.closed) popup.current = null;
        popup.current?.location.replace(connectLink);
        // This also covers a fallback link opened with the context menu.
        setMode('authorizing');
      },
      onError: () => closePopup(popup),
    });
  }

  if (mode === 'authorizing' || mode === 'done') {
    return (
      <Stack>
        <p role="status">
          {mode === 'authorizing'
            ? t`Complete Google authorization to connect Gmail.`
            : t`Gmail authorization complete.`}
        </p>
        {mode === 'authorizing' && session && !popup.current ? (
          <Button asChild>
            <a href={session.connectLink} target="_blank" rel="noopener noreferrer">
              <Trans>Open Gmail authorization</Trans>
            </a>
          </Button>
        ) : null}
        {mode === 'authorizing' ? (
          <Button type="button" variant="ghost" onClick={reset}>
            <Trans>Try again</Trans>
          </Button>
        ) : null}
      </Stack>
    );
  }
  return (
    <form
      aria-label={t`Connect Gmail`}
      method="post"
      onSubmit={(event) => {
        event.preventDefault();
        if (enabled && consent && !start.isPending) authorize();
      }}
      className="flex flex-col items-start gap-3"
    >
      <p id={`${id}-description`} className="text-sm">
        {days === 0
          ? t`This connection starts with new mail.`
          : t`This connection starts with up to ${days} days of email history.`}{' '}
        <Trans>
          Qualifying message text is shared with workspace members and agents that can read
          Conversations. History for newly added addresses follows the workspace limit at the time
          they are added.
        </Trans>
      </p>
      <p className="text-sm">
        <Trans>
          Composio connects Retainer to Gmail and keeps your authorization current. Google may show
          Composio’s name. The consent screen asks for full Gmail access and may also list access to
          your Google contacts and profile. Retainer imports qualifying email and uses Gmail to
          draft or send only if you enable that below.
        </Trans>
      </p>
      <Checkbox
        name="shareGmail"
        checked={consent}
        disabled={!enabled || start.isPending}
        onChange={(event) => setConsent(event.target.checked)}
        required
        aria-describedby={`${id}-description`}
        label={t`I agree to share qualifying Gmail messages`}
      />
      <Checkbox
        name="allowSending"
        checked={allowSending}
        disabled={!enabled || start.isPending}
        onChange={(event) => setAllowSending(event.target.checked)}
        aria-describedby={`${id}-sending`}
        label={t`Allow drafting and sending email`}
      />
      <p id={`${id}-sending`} className="text-sm">
        <Trans>
          Lets you and your workspace chat draft and send email from this Gmail account when you
          ask. To change this later, disconnect and connect again.
        </Trans>
      </p>
      <Button type="submit" disabled={!enabled || start.isPending}>
        {start.isPending
          ? t`Preparing Gmail…`
          : mode === 'failed' || start.isError
            ? t`Try again`
            : t`Connect Gmail`}
      </Button>
      {error || start.error ? (
        <Notice error>{error ? i18n._(error) : <OperationFailure error={start.error} />}</Notice>
      ) : null}
    </form>
  );
}

function OAuthStart({
  installation,
  release,
  provider,
  connection,
  disabled,
}: {
  installation: ExtensionInstallation;
  release: Release;
  provider: string;
  connection?: ExtensionConnection;
  disabled: boolean;
}) {
  const { session } = useWorkspace();
  const email = useAccount()?.account.user.email;
  const [values, setValues] = useState<Values>(() => connectionValues(release, connection));
  const start = useMutation({
    mutationFn: async () => {
      // Key mode has no account, so no hint.
      const hint = loginHint(email);
      const started = await api.authorizeExtensionConnection(installation.id, {
        settings: values,
        ...(connection
          ? { connectionId: connection.id, expectedGeneration: connection.generation }
          : {}),
        ...(hint ? { loginHint: hint } : {}),
      });
      saveAttempt(started.state, {
        workspaceId: session.workspace.id,
        installationId: installation.id,
        returnPath: window.location.pathname,
        startedAt: new Date().toISOString(),
      });
      navigation.assign(started.authorizationUrl);
      // Stay pending while the browser leaves.
      await new Promise(() => {});
    },
  });
  const { t } = useLingui();
  const name = t`Connect with ${provider}`;
  return (
    <form
      aria-label={name}
      onSubmit={(event) => {
        event.preventDefault();
        start.mutate();
      }}
    >
      <Stack>
        {start.error ? (
          <Notice error>
            {start.error instanceof RetainerApiError && start.error.code === 'cleanup_running' ? (
              t`Retainer is finishing an earlier attempt. Try again in a moment.`
            ) : (
              <OperationFailure error={start.error} />
            )}
          </Notice>
        ) : null}
        <SettingFields
          release={release}
          values={values}
          secrets={{}}
          references={{}}
          level="connection"
          omitSecrets
          onChange={(key, value) => setValues((previous) => ({ ...previous, [key]: value }))}
          onSecret={() => {}}
        />
        <div>
          <Button type="submit" variant="primary" disabled={disabled || start.isPending}>
            {name}
          </Button>
        </div>
      </Stack>
    </form>
  );
}
/** The member's own OAuth connection, by state (Tamloot connect spec 6.2). */
function OAuthConnection({
  connection: c,
  installation,
  release,
  provider,
  human,
  available,
  enabled,
  reconnecting,
}: {
  connection: ExtensionConnection;
  installation: ExtensionInstallation;
  release: Release;
  provider: string;
  human: boolean;
  /** Whether OAuth is available on this server now; the connection may outlive it. */
  available: boolean;
  enabled: boolean;
  reconnecting: boolean;
}) {
  const { i18n } = useLingui();
  const broken = failing(c);
  const started = release.manifest.gettingStarted;
  const scanLine = <ConnectionScan connection={c} />;
  return (
    <>
      {c.state === 'setup_failed' ? null : broken ? (
        <Badge tone="pending">
          <Trans>Needs reconnect</Trans>
        </Badge>
      ) : c.state === 'active' && !c.lastSuccessfulScanAt ? (
        <>
          <Badge tone="pending">
            <Trans>Importing…</Trans>
          </Badge>
          {scanLine}
        </>
      ) : c.state === 'active' && !c.hasImportedItems && started ? (
        <>
          <ConnectionBadges connection={c} />
          <Muted>
            {started.text}{' '}
            <a href={started.url} target="_blank" rel="noopener noreferrer" className="underline">
              {started.linkLabel}
            </a>
          </Muted>
        </>
      ) : (
        <>
          <ConnectionBadges connection={c} />
          {scanLine}
        </>
      )}
      {c.lastError ? <Notice>{connectionError(c.lastError, c, provider, i18n)}</Notice> : null}
      {broken ? (
        <Muted small>
          <Trans>
            If you don't connect again, disconnect: imports stay stopped and Retainer gives up its
            access in
          </Trans>{' '}
          {provider}
          <Trans>, retrying for up to a day. Revoking Retainer in</Trans> {provider}{' '}
          <Trans>always ends it.</Trans>
        </Muted>
      ) : null}
      {human && available && (broken || reconnecting) ? (
        <OAuthStart
          installation={installation}
          release={release}
          provider={provider}
          connection={c}
          disabled={!enabled}
        />
      ) : null}
    </>
  );
}
/** Retainer couldn't confirm it gave up its access; shown until the member dismisses it. */
function ReleaseNotice({
  installation,
  notice,
  provider,
  revokeUrl,
  onChanged,
}: {
  installation: ExtensionInstallation;
  notice: { connectionId: string; at: string };
  provider: string;
  revokeUrl: string | undefined;
  onChanged: () => Promise<unknown>;
}) {
  const dismiss = useMutation({
    // `at` goes back exactly as read: never through Date (spec 4.7).
    mutationFn: () => api.dismissReleaseNotice(installation.id, notice.connectionId, notice.at),
    onSuccess: onChanged,
    onError: (error) => {
      // A newer incident arrived: show it instead.
      if (error instanceof RetainerApiError && error.code === 'notice_changed') void onChanged();
    },
  });
  const changed =
    dismiss.error instanceof RetainerApiError && dismiss.error.code === 'notice_changed';
  return (
    <div className="flex flex-col gap-2">
      <Notice error>
        <Trans>Retainer couldn't confirm it ended its access in</Trans> {provider}
        <Trans>. To be sure, revoke Retainer in</Trans> {provider}
        <Trans>
          : Settings → Connected apps. That disconnects every Retainer workspace that uses this
        </Trans>{' '}
        {provider} <Trans>account.</Trans>
      </Notice>
      {dismiss.error && !changed ? (
        <Notice error>{<OperationFailure error={dismiss.error} />}</Notice>
      ) : null}
      <Row>
        {revokeUrl ? (
          <Button asChild>
            <a href={revokeUrl} target="_blank" rel="noopener noreferrer">
              <Trans>Open Connected apps</Trans>
            </a>
          </Button>
        ) : null}
        <Button disabled={dismiss.isPending} onClick={() => dismiss.mutate()}>
          <Trans>Dismiss</Trans>
        </Button>
      </Row>
    </div>
  );
}
