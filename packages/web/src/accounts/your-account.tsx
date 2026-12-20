import { Trans, useLingui } from '@lingui/react/macro';
import {
  type PublicKeyCredentialCreationOptionsJSON,
  startAuthentication,
  startRegistration,
} from '@simplewebauthn/browser';
import { useLoaderData } from '@tanstack/react-router';
import {
  type FormEvent,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  type Account,
  account as accountApi,
  authClient,
  type Connection,
  signOutOfAccount,
  staffDirectoryHref,
  workspaceHref,
} from '../api/account.js';
import { useUiLanguage } from '../locales/context.js';
import { isolate, useUiFormat } from '../locales/format.js';
import { Button, Dialog, Input, Label, Muted, Notice, Panel, Stack } from '../ui/index.js';
import { SAVE_SHORTCUT, submitOnShortcut } from '../ui/keyboard.js';
import { commonMessages } from '../ui/messages.js';
import {
  type AccountFailure,
  AccountFailureDetails,
  accountFailureMessage,
  accountFailures,
  passkeyFailure,
} from './account-errors.js';
import { ConnectedApps } from './connections.js';
import { entryMessages } from './entry-errors.js';
import {
  localizedOrganizationRole,
  localizedWorkspaceRole,
  providerNames,
  roleWords,
  shortDate,
} from './format.js';
import { AccountLanguage } from './language.js';
import { AccountFrame } from './screens.js';

/** `/app/account`: you, your passkeys and where you have access (accounts spec 5.1). */

type Passkey = { id: string; name?: string | null; createdAt: string | Date };

export function WorkspaceAccountPage() {
  const { account, readStartedAt } = useLoaderData({ from: '/account' });
  const { apply } = useUiLanguage();
  useLayoutEffect(
    () => apply(account.user.uiLanguage, readStartedAt),
    [apply, account.user.uiLanguage, readStartedAt],
  );
  return <YourAccount account={account} />;
}

export function YourAccount({ account }: { account: Account }) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const providers = providerNames(account.providers, i18n);
  const accessPanel = useRef<HTMLElement>(null);
  const [connectedLogins, setConnectedLogins] = useState<Set<string> | null>(null);
  const connectionsLoaded = useCallback((connections: Connection[]) => {
    setConnectedLogins(
      new Set(
        connections
          .filter((connection) => connection.workspace === null)
          .map((connection) => connection.id),
      ),
    );
  }, []);
  return (
    <AccountFrame title={t`Your account`} account={account}>
      <Panel title={t`You`}>
        <p className="text-sm font-medium wrap-anywhere" dir="auto">
          {account.user.name}
        </p>
        <p className="text-sm text-muted-foreground wrap-anywhere">
          <bdi dir="ltr">{account.user.email}</bdi>
        </p>
        <Muted small>
          <Trans>
            Your name and email come from the {providers} account you first signed in with; change
            them there.
          </Trans>
        </Muted>
      </Panel>
      <AccountLanguage />
      <Passkeys providers={account.providers} />
      <Panel title={t`Connected apps`}>
        <ConnectedApps
          showWorkspace
          onConnectionsLoaded={preview ? connectionsLoaded : undefined}
        />
      </Panel>
      <Elevations account={account} connectedLogins={connectedLogins} accessPanel={accessPanel} />
      {account.platformAdmin ? (
        <Panel>
          <a className="underline" href={staffDirectoryHref}>
            <Trans>Manage workspaces</Trans>
          </a>
        </Panel>
      ) : null}
      <section
        ref={accessPanel}
        tabIndex={preview ? -1 : undefined}
        aria-label={t`Where you have access`}
      >
        <Panel title={t`Where you have access`}>
          {account.organizations.length === 0 ? (
            <Muted>
              <Trans>You're not in any workspace yet.</Trans>
            </Muted>
          ) : (
            <div className="flex flex-col gap-4">
              {account.organizations.map((organization) => (
                <div key={organization.id} className="flex flex-col gap-1.5 text-sm wrap-anywhere">
                  {account.organizations.length > 1 || organization.role !== 'member' ? (
                    <p>
                      <strong>
                        <bdi dir="auto">{organization.name}</bdi>
                      </strong>
                      <span className="text-muted-foreground">
                        {' '}
                        {/* i18n-lint-ignore: visual separator between the name and role */}·{' '}
                        {preview
                          ? localizedOrganizationRole(i18n, organization.role)
                          : roleWords(organization.role, 'organization')}
                      </span>
                    </p>
                  ) : null}
                  <ul className="flex flex-col gap-1">
                    {organization.workspaces.map((workspace) => (
                      <li key={workspace.id}>
                        <a className="underline" href={workspaceHref(workspace.slug)}>
                          <bdi dir="auto">{workspace.name}</bdi>
                        </a>
                        <span className="text-muted-foreground">
                          {' '}
                          {/* i18n-lint-ignore: visual separator between the workspace and role */}—{' '}
                          {preview
                            ? localizedWorkspaceRole(i18n, workspace.role)
                            : roleWords(workspace.role)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </Panel>
      </section>
      <SignOutEverywhere />
    </AccountFrame>
  );
}

function ReloadAccountFailure({
  failure,
  reloadRef,
}: {
  failure: AccountFailure;
  reloadRef?: Ref<HTMLButtonElement>;
}) {
  const { i18n } = useLingui();
  const { preview } = useUiLanguage();
  return (
    <Notice error>
      <p>{accountFailureMessage(i18n, preview, failure)}</p>
      <AccountFailureDetails failure={failure} />
      {preview && !failure.retryable ? (
        <Button
          ref={reloadRef}
          touch
          size="small"
          className="mt-2"
          onClick={() => window.location.reload()}
        >
          <Trans>Reload page</Trans>
        </Button>
      ) : null}
    </Notice>
  );
}

function Elevations({
  account,
  connectedLogins,
  accessPanel,
}: {
  account: Account;
  connectedLogins: Set<string> | null;
  accessPanel: RefObject<HTMLElement | null>;
}) {
  const { t } = useLingui();
  const { preview } = useUiLanguage();
  const format = useUiFormat();
  const endFocus = useRef(false);
  const list = useRef<HTMLDivElement>(null);
  const [elevations, setElevations] = useState(account.elevations ?? []);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<AccountFailure | null>(null);
  const visible =
    preview && connectedLogins
      ? elevations.filter((row) => connectedLogins.has(row.loginId))
      : elevations;
  useLayoutEffect(() => {
    if (endFocus.current && pending === null) {
      endFocus.current = false;
      (
        (list.current?.querySelector('button:not(:disabled)') as HTMLElement | null) ??
        accessPanel.current
      )?.focus();
    }
  }, [pending, accessPanel]);
  if (!visible.length) return null;
  async function end(id: string, trigger: HTMLButtonElement) {
    setPending(id);
    setError(null);
    try {
      await accountApi.endCliElevation(id);
      endFocus.current =
        preview && (document.activeElement === trigger || document.activeElement === document.body);
      setElevations((rows) => rows.filter((row) => row.id !== id));
    } catch (failure) {
      setError({ error: failure, message: accountFailures.end });
    } finally {
      setPending(null);
    }
  }
  return (
    <Panel title={t`Active Retainer CLI windows`}>
      {error ? <ReloadAccountFailure failure={error} /> : null}
      <div ref={list}>
        {visible.map((row) => {
          const expires = new Date(row.expiresAt);
          const time = preview
            ? format.time(expires, { hour: 'numeric', minute: '2-digit', second: '2-digit' })
            : expires.toLocaleTimeString();
          return (
            <div
              key={row.id}
              className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm"
            >
              <div className="min-w-0 wrap-anywhere">
                <strong className="block">
                  <bdi dir="auto">{row.targetName}</bdi>
                </strong>
                <Muted>
                  <Trans>
                    Retainer CLI on <bdi dir="auto">{row.machineName}</bdi> until{' '}
                    <bdi dir="ltr">{time}</bdi>
                  </Trans>
                </Muted>
              </div>
              <Button
                size="small"
                variant="outline"
                touch={preview}
                aria-label={
                  preview
                    ? t`End CLI window on ${isolate(row.machineName)} for ${isolate(row.targetName)}`
                    : undefined
                }
                disabled={pending !== null || (preview && error !== null)}
                onClick={(event) => void end(row.id, event.currentTarget)}
              >
                <Trans>End now</Trans>
              </Button>
            </div>
          );
        })}
      </div>
    </Panel>
  );
}

function Passkeys({ providers }: { providers: Account['providers'] }) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const format = useUiFormat();
  const opener = useRef<HTMLButtonElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const reload = useRef<HTMLButtonElement>(null);
  const removeFocus = useRef(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<AccountFailure | null>(null);
  const [validation, setValidation] = useState(false);
  const [passkeys, setPasskeys] = useState<Passkey[] | null>(null),
    [error, setError] = useState<AccountFailure | null>(null),
    [stale, setStale] = useState(false),
    [renaming, setRenaming] = useState<Passkey | null>(null),
    [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const client = await authClient();
      const result = await client.passkey.listUserPasskeys();
      if (result.error) throw result.error;
      setPasskeys((result.data ?? []) as Passkey[]);
      setLoadError(null);
    } catch (failure) {
      setLoadError({
        error: failure,
        message: accountFailures.loadPasskeys,
        legacy: 'Your passkeys could not be loaded.',
      });
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  useLayoutEffect(() => {
    if (removeFocus.current && !busy) {
      removeFocus.current = false;
      addButton.current?.focus();
    }
  }, [busy]);
  async function add() {
    let writeStarted = false;
    setBusy(true);
    setStale(false);
    setError(null);
    try {
      const client = await authClient();
      const name = defaultName();
      const hasPasskeys = !!passkeys?.length;
      if (!hasPasskeys && !preview) {
        writeStarted = true;
        const result = await client.passkey.addPasskey({ name });
        if (result.error && 'code' in result.error && result.error.code === 'SESSION_NOT_FRESH') {
          setStale(true);
        } else if (result.error) throw result.error;
        return;
      }
      const options = await client.$fetch<PublicKeyCredentialCreationOptionsJSON>(
        '/passkey/generate-register-options',
        {
          method: 'GET',
          query: { name },
        },
      );
      if (options.error && 'code' in options.error && options.error.code === 'SESSION_NOT_FRESH') {
        setStale(true);
        return;
      }
      if (!options.data) throw options.error ?? new Error('Could not start registration.');
      const response = await startRegistration({ optionsJSON: options.data });
      let headers: Record<string, string> | undefined;
      if (hasPasskeys) {
        const digest = await crypto.subtle.digest(
          'SHA-256',
          new TextEncoder().encode(response.response.attestationObject),
        );
        const attestationHash = Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, '0'),
        ).join('');
        const proof = await accountApi.passkeyChange({
          kind: 'insert',
          credentialId: response.id,
          attestationHash,
        });
        const assertion = await startAuthentication({ optionsJSON: proof.options });
        headers = { 'X-Retainer-Passkey-Proof': JSON.stringify({ id: proof.id, assertion }) };
      }
      // The first-key Better Auth client omits clientExtensionResults from its
      // attestation body. Preserve that payload while tracking the write phase.
      const { clientExtensionResults: _extensions, ...firstResponse } = response;
      writeStarted = true;
      const result = await client.$fetch('/passkey/verify-registration', {
        method: 'POST',
        body: { response: hasPasskeys ? response : firstResponse, name },
        headers,
      });
      if (result.error) throw result.error;
    } catch (failure) {
      setError(passkeyFailure(failure, 'add', writeStarted));
    } finally {
      await load();
      setBusy(false);
    }
  }
  async function remove(passkey: Passkey, trigger: HTMLButtonElement) {
    let writeStarted = false;
    setBusy(true);
    setError(null);
    try {
      const proof = await accountApi.passkeyChange({ kind: 'delete', id: passkey.id });
      const assertion = await startAuthentication({ optionsJSON: proof.options });
      writeStarted = true;
      await accountApi.removePasskey(passkey.id, { id: proof.id, assertion });
      removeFocus.current =
        preview && (document.activeElement === trigger || document.activeElement === document.body);
      await load();
    } catch (failure) {
      setError(passkeyFailure(failure, 'remove', writeStarted));
      if (preview && !writeStarted) await load();
    } finally {
      setBusy(false);
    }
  }
  async function rename(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!renaming || busy || (preview && ((error && !error.retryable) || loadError))) return;
    const field = e.currentTarget.elements.namedItem('name') as HTMLInputElement;
    const name = field.value.trim();
    if (preview && !name) {
      setValidation(true);
      field.focus();
      return;
    }
    setValidation(false);
    setError(null);
    setBusy(true);
    try {
      const client = await authClient();
      const result = await client.passkey.updatePasskey({ id: renaming.id, name });
      if (result.error) throw result.error;
      await load();
      setRenaming(null);
    } catch (failure) {
      setError({
        error: failure,
        message: accountFailures.rename,
        legacy: 'The passkey was not renamed. Try again.',
      });
      if (!preview) setRenaming(null);
    } finally {
      setBusy(false);
    }
  }
  const blocked =
    busy ||
    (preview &&
      (loading || passkeys === null || loadError !== null || (error !== null && !error.retryable)));
  const provider = providerNames(providers, i18n);
  return (
    <Panel title={t`Passkeys`}>
      <Stack>
        <Muted small>
          <Trans>
            A passkey signs you in with your fingerprint, face or device PIN. Signing in with{' '}
            {provider} keeps working either way.
          </Trans>
        </Muted>
        {passkeys === null ? (
          preview && !loadError ? (
            <Notice>
              <Trans>Loading passkeys…</Trans>
            </Notice>
          ) : null
        ) : passkeys.length === 0 ? (
          <Muted>
            <Trans>You have no passkeys yet.</Trans>
          </Muted>
        ) : (
          <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
            {passkeys.map((passkey) => {
              const name = passkey.name || t`Passkey`;
              const date = preview
                ? format.date(new Date(passkey.createdAt), {
                    year: 'numeric',
                    month: 'short',
                    day: 'numeric',
                  })
                : shortDate(passkey.createdAt);
              const label = isolate(name);
              return (
                <li
                  key={passkey.id}
                  className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm"
                >
                  <span className="min-w-0 flex-1 wrap-anywhere">
                    <bdi dir="auto">{name}</bdi>
                    <span className="text-muted-foreground">
                      {' '}
                      {/* i18n-lint-ignore: visual separator before the date */}·{' '}
                      <Trans>added {date}</Trans>
                    </span>
                  </span>
                  <Button
                    size="small"
                    variant="ghost"
                    touch={preview}
                    disabled={blocked}
                    aria-label={preview ? t`Rename ${label}` : undefined}
                    onClick={(event) => {
                      opener.current = event.currentTarget;
                      setValidation(false);
                      if (error?.retryable) setError(null);
                      setRenaming(passkey);
                    }}
                  >
                    <Trans>Rename</Trans>
                  </Button>
                  <Button
                    size="small"
                    variant="ghost"
                    touch={preview}
                    disabled={blocked}
                    aria-label={preview ? t`Remove ${label}` : undefined}
                    onClick={(event) => void remove(passkey, event.currentTarget)}
                  >
                    <Trans>Remove</Trans>
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        {loadError ? (
          <Notice error>
            <p>{accountFailureMessage(i18n, preview, loadError)}</p>
            <AccountFailureDetails failure={loadError} />
            {preview ? (
              <Button touch size="small" disabled={loading} onClick={() => void load()}>
                {i18n._(commonMessages.tryAgain)}
              </Button>
            ) : null}
          </Notice>
        ) : null}
        {error && !renaming ? <ReloadAccountFailure failure={error} reloadRef={reload} /> : null}
        {stale ? (
          <Notice>
            <Trans>
              For your security, adding a passkey needs a recent sign-in.{' '}
              <button
                type="button"
                className="underline pointer-coarse:min-h-11"
                onClick={() =>
                  void signOutOfAccount('/app/account').catch((failure: Error) =>
                    setError({ error: failure, message: entryMessages.signOut }),
                  )
                }
              >
                Sign in again
              </button>{' '}
              and you'll come back here.
            </Trans>
          </Notice>
        ) : null}
        <div>
          <Button ref={addButton} touch={preview} disabled={blocked} onClick={() => void add()}>
            {busy ? t`Waiting for your device…` : t`Add a passkey`}
          </Button>
        </div>
      </Stack>
      <Dialog
        open={renaming !== null}
        closeDisabled={busy}
        closeLabel={i18n._(commonMessages.close)}
        onOpenChange={(open) => !open && !busy && setRenaming(null)}
        onCloseAutoFocus={(event) => {
          if (preview) {
            event.preventDefault();
            (opener.current?.isConnected && !opener.current.disabled
              ? opener.current
              : (reload.current ?? addButton.current)
            )?.focus();
          }
        }}
        title={t`Rename passkey`}
      >
        <form
          noValidate={preview}
          onSubmit={(e) => void rename(e)}
          onKeyDown={(event) => submitOnShortcut(event, 's')}
        >
          <Stack>
            <Label htmlFor="passkey-name">
              <Trans>Name</Trans>
              <Input
                id="passkey-name"
                name="name"
                dir="auto"
                required
                aria-invalid={preview ? validation : undefined}
                aria-describedby={validation ? 'passkey-name-error' : undefined}
                maxLength={100}
                touch={preview}
                defaultValue={renaming?.name ?? ''}
                autoFocus
                onChange={() => setValidation(false)}
              />
            </Label>
            {validation ? (
              <Notice error>
                <span id="passkey-name-error">
                  <Trans>Enter a name.</Trans>
                </span>
              </Notice>
            ) : null}
            {error && renaming ? <ReloadAccountFailure failure={error} /> : null}
            <Button
              type="submit"
              variant="primary"
              touch={preview}
              disabled={blocked}
              shortcut={blocked ? null : SAVE_SHORTCUT}
            >
              {i18n._(commonMessages.save)}
            </Button>
          </Stack>
        </form>
      </Dialog>
    </Panel>
  );
}

/** A name to tell passkeys apart, such as "Mac" or "iPhone". */
function defaultName(): string {
  const agent = navigator.userAgent;
  if (/iPhone/.test(agent)) return 'iPhone';
  if (/iPad/.test(agent)) return 'iPad';
  if (/Android/.test(agent)) return 'Android';
  if (/Mac OS X/.test(agent)) return 'Mac';
  if (/Windows/.test(agent)) return 'Windows';
  return 'Passkey';
}

function SignOutEverywhere() {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const trigger = useRef<HTMLButtonElement>(null);
  const reload = useRef<HTMLButtonElement>(null);
  const [confirm, setConfirm] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<AccountFailure | null>(null);
  async function signOut() {
    let revokedAll = false;
    setError(null);
    setBusy(true);
    try {
      const client = await authClient();
      const revoked = await client.revokeSessions();
      if (revoked.error) throw revoked.error;
      revokedAll = true;
      const signedOut = await client.signOut();
      if (preview && signedOut.error) throw signedOut.error;
      window.location.assign('/app/');
    } catch (failure) {
      setConfirm(false);
      setError({
        error: failure,
        message: accountFailures.signOut,
        legacy: revokedAll
          ? 'Your sessions ended. Reload the page to sign in again.'
          : 'Your other sessions could not be ended. Nothing changed; try again.',
      });
    } finally {
      setBusy(false);
    }
  }
  return (
    <Panel title={t`Sign out everywhere`}>
      <Stack>
        <Muted small>
          <Trans>Ends every session you have, on every device, including this one.</Trans>
        </Muted>
        {error ? <ReloadAccountFailure failure={error} reloadRef={reload} /> : null}
        <div>
          <Button
            ref={trigger}
            touch={preview}
            variant="destructive"
            disabled={busy || (preview && error !== null)}
            onClick={() => setConfirm(true)}
          >
            <Trans>Sign out everywhere</Trans>
          </Button>
        </div>
      </Stack>
      <Dialog
        open={confirm}
        closeDisabled={busy}
        closeLabel={i18n._(commonMessages.close)}
        onOpenChange={(open) => !busy && setConfirm(open)}
        onCloseAutoFocus={(event) => {
          if (preview) {
            event.preventDefault();
            (trigger.current?.disabled ? reload.current : trigger.current)?.focus();
          }
        }}
        title={t`Sign out everywhere?`}
        description={t`You'll need to sign in again on every device. Agent keys keep working.`}
      >
        <Button
          variant="destructive"
          touch={preview}
          disabled={busy}
          onClick={() => void signOut()}
        >
          <Trans>Sign out everywhere</Trans>
        </Button>
      </Dialog>
    </Panel>
  );
}
