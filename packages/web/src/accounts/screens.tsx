import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  LAST_SIGN_IN_COOKIE,
  SIGN_IN_PROVIDER_NAMES,
  type SignInMethod,
  type SignInProvider,
} from '@retainer/shared';
import { type FormEvent, type ReactNode, useEffect, useState } from 'react';
import {
  type Account,
  account as accountApi,
  authClient,
  type InvitationPreview,
  signOutOfAccount,
  workspaceHref,
} from '../api/account.js';
import { useUiLanguage } from '../locales/context.js';
import { isolate } from '../locales/format.js';
import { BrandMark } from '../ui/brand.js';
import {
  BadgedButton,
  Button,
  Input,
  Label,
  Muted,
  Notice,
  SignInFrame,
  Stack,
} from '../ui/index.js';
import { allWorkspaces, managed } from './context.js';
import { type EntryFailure, entryFailure, entryMessages } from './entry-errors.js';
import { localizedWorkspaceRole, providerNames, signInError } from './format.js';
import { WorkspaceTemplateField } from './workspace-template.js';

/** Screens outside any workspace in accounts mode (accounts spec 5). */

/** How this browser last signed in (a `SignInMethod`), from the cookie the server sets then. */
const lastSignIn = () =>
  document.cookie
    .split('; ')
    .find((c) => c.startsWith(`${LAST_SIGN_IN_COOKIE}=`))
    ?.slice(LAST_SIGN_IN_COOKIE.length + 1);

export function AccountSignIn({ returnTo }: { returnTo?: string } = {}) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const [callbackError, setCallbackError] = useState(() =>
    new URLSearchParams(window.location.search).get('error'),
  );
  const [error, setError] = useState<MessageDescriptor | null>(null);
  const [busy, setBusy] = useState<SignInMethod | null>(null);
  const [passkeyError, setPasskeyError] = useState(false);
  const last = lastSignIn();
  // Google, Microsoft or both, as the server is set up.
  const [providers, setProviders] = useState<SignInProvider[] | null>(null);
  useEffect(() => {
    accountApi.providers().then(
      (r) => setProviders(r.providers),
      () => setError(msg`Could not load the ways to sign in. Reload the page to try again.`),
    );
  }, []);
  // After signing in, come back to the page that asked for it.
  const here =
    returnTo ?? (window.location.pathname.startsWith('/app/') ? window.location.pathname : '/app/');
  async function social(provider: SignInProvider) {
    setBusy(provider);
    setCallbackError(null);
    setPasskeyError(false);
    setError(null);
    try {
      const client = await authClient();
      const result = await client.signIn.social({
        provider,
        callbackURL: here,
        // Connecting an app: come back here, so its request is not lost.
        errorCallbackURL: returnTo ?? '/app/',
      });
      if (!result.error) return;
    } catch {
      // Network or client-load failures have the same recovery as a rejected sign-in.
    }
    const name = SIGN_IN_PROVIDER_NAMES[provider];
    setError(msg`${name} sign-in could not start. Try again.`);
    setBusy(null);
  }
  async function passkey() {
    setBusy('passkey');
    setCallbackError(null);
    setPasskeyError(false);
    setError(null);
    try {
      const client = await authClient();
      const result = await client.signIn.passkey();
      if (!result.error) {
        window.location.assign(here);
        return;
      }
    } catch {
      // A rejected browser credential request also returns to the sign-in choices.
    }
    setPasskeyError(true);
    setBusy(null);
  }
  return (
    <SignInFrame subtitle={t`Sign in to see what your agents remember.`}>
      <Stack>
        {(providers ?? []).map((provider) => (
          <BadgedButton
            key={provider}
            touch={preview}
            badge={last === provider ? t`Last used` : undefined}
            variant="primary"
            disabled={busy !== null}
            onClick={() => void social(provider)}
          >
            {busy === provider
              ? t`Opening ${SIGN_IN_PROVIDER_NAMES[provider]}…`
              : t`Continue with ${SIGN_IN_PROVIDER_NAMES[provider]}`}
          </BadgedButton>
        ))}
        <BadgedButton
          touch={preview}
          badge={last === 'passkey' ? t`Last used` : undefined}
          disabled={busy !== null}
          onClick={() => void passkey()}
        >
          {busy === 'passkey' ? t`Waiting for your passkey…` : t`Use a passkey`}
        </BadgedButton>
        {error || callbackError ? (
          <Notice error>{error ? i18n._(error) : signInError(callbackError, i18n)}</Notice>
        ) : null}
        {passkeyError ? (
          <Notice error>
            <Trans>
              That passkey did not work. Use {providerNames(providers ?? [], i18n)} instead, or try
              another passkey saved for this site.
            </Trans>
          </Notice>
        ) : null}
        {providers ? (
          <Muted>
            <Trans>
              New here? Continue with {providerNames(providers, i18n)} to create your account. A
              passkey works once you have added one.
            </Trans>
          </Muted>
        ) : null}
      </Stack>
    </SignInFrame>
  );
}

/** A plain screen for accounts mode, outside any workspace's sidebar. */
export function AccountFrame({
  title,
  description,
  account,
  signOutTo,
  currentWorkspace,
  children,
}: {
  title: string;
  description?: string;
  account?: Account;
  /** Where signing in again leads after Sign out; the person's workspaces by default. */
  signOutTo?: string;
  currentWorkspace?: string;
  children: ReactNode;
}) {
  const { i18n } = useLingui();
  const { preview } = useUiLanguage();
  const [signOutError, setSignOutError] = useState<EntryFailure | null>(null);
  return (
    <main className="min-h-dvh bg-muted/30">
      <header className="flex h-12 items-center gap-2 border-b border-border bg-background px-4">
        <a href="/app/" className="flex items-center gap-2 text-sm font-semibold">
          <BrandMark className="h-6 w-6" />
          {/* i18n-lint-ignore: product brand */}
          Retainer
        </a>
        {account && currentWorkspace ? (
          <details className="relative ms-auto min-w-0 text-sm">
            <summary className="cursor-pointer truncate pointer-coarse:py-3">
              <bdi dir="auto">{account.user.name || account.user.email}</bdi>
            </summary>
            <div className="absolute end-0 z-10 mt-2 flex max-h-64 min-w-48 max-w-[calc(100vw-2rem)] flex-col gap-2 overflow-auto wrap-anywhere rounded-md border border-border bg-card p-3 shadow-md">
              {allWorkspaces(account).map(({ workspace, organization }) => (
                <a
                  key={workspace.id}
                  href={workspaceHref(workspace.slug)}
                  aria-current={workspace.id === currentWorkspace ? 'page' : undefined}
                >
                  {account.organizations.length > 1 ? (
                    <Trans>
                      <bdi dir="auto">{workspace.name}</bdi> ·{' '}
                      <bdi dir="auto">{organization.name}</bdi>
                    </Trans>
                  ) : (
                    <bdi dir="auto">{workspace.name}</bdi>
                  )}
                </a>
              ))}
              <a href="/app/account">
                <Trans>Your account</Trans>
              </a>
              <button
                type="button"
                className="text-start pointer-coarse:min-h-11"
                onClick={() =>
                  void signOutOfAccount(signOutTo).catch((e: Error) =>
                    setSignOutError({ error: e, message: entryMessages.signOut }),
                  )
                }
              >
                <Trans>Sign out</Trans>
              </button>
            </div>
          </details>
        ) : account ? (
          <span className="ms-auto flex min-w-0 items-center gap-3 text-sm text-muted-foreground">
            <a
              href="/app/account"
              className="min-w-0 truncate hover:text-foreground pointer-coarse:py-3"
            >
              <bdi dir="auto">{account.user.name || account.user.email}</bdi>
            </a>
            <button
              type="button"
              className="shrink-0 hover:text-foreground pointer-coarse:min-h-11"
              onClick={() =>
                void signOutOfAccount(signOutTo).catch((e: Error) =>
                  setSignOutError({ error: e, message: entryMessages.signOut }),
                )
              }
            >
              <Trans>Sign out</Trans>
            </button>
          </span>
        ) : null}
      </header>
      <section className="mx-auto flex w-full max-w-2xl flex-col gap-5 px-4 py-10">
        <div>
          <h1 dir="auto" className="wrap-anywhere text-xl font-semibold tracking-tight">
            {title}
          </h1>
          {description ? (
            <p className="mt-1 wrap-anywhere text-sm text-muted-foreground">{description}</p>
          ) : null}
        </div>
        {signOutError ? <Notice error>{entryFailure(i18n, preview, signOutError)}</Notice> : null}
        {children}
      </section>
    </main>
  );
}

/**
 * A person with no workspace yet: invitations waiting for them, and naming
 * their own workspace. The word organization does not appear (5).
 */
export function FirstRun({ account }: { account: Account }) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const [error, setError] = useState<EntryFailure | null>(null),
    [busy, setBusy] = useState(false);
  // A plain member of an organization cannot create one; their admins can.
  const managedHere = managed(account)[0];
  const canCreate = account.organizations.length === 0 || managedHere !== undefined;
  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const values = new FormData(e.currentTarget);
    const name = String(values.get('name') ?? '').trim();
    const template = String(values.get('template') ?? '') || undefined;
    if (!name) {
      if (preview) setError({ error: new Error(''), message: entryMessages.workspaceNameRequired });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const workspace = await accountApi.createWorkspace({
        name,
        template,
        ...(managedHere ? { organizationId: managedHere.id } : {}),
      });
      window.location.assign(workspaceHref(workspace.slug));
    } catch (e) {
      setError({ error: e as Error, message: entryMessages.createWorkspace });
      setBusy(false);
    }
  }
  return (
    <AccountFrame
      title={welcomeTitle(account, i18n, preview)}
      description={t`A workspace holds the records your agents and your team keep.`}
      account={account}
    >
      {account.invitations.length ? (
        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-medium">
            <Trans>You've been invited</Trans>
          </h2>
          {account.invitations.map((invitation) => (
            <InvitationRow key={invitation.id} id={invitation.id}>
              <InvitationDescription invitation={invitation} />
            </InvitationRow>
          ))}
        </section>
      ) : null}
      {canCreate ? (
        <form
          onSubmit={(e) => void create(e)}
          className="rounded-lg border border-border bg-card p-5"
        >
          <Stack>
            <Label htmlFor="workspace-name">
              {account.invitations.length ? t`Or name your own workspace` : t`Name your workspace`}
              <Input
                id="workspace-name"
                name="name"
                required
                maxLength={200}
                autoFocus={!account.invitations.length}
                placeholder={t`Acme sales`}
                dir="auto"
                className={preview ? 'pointer-coarse:min-h-11' : undefined}
                disabled={busy}
              />
            </Label>
            <WorkspaceTemplateField />
            {error ? <Notice error>{entryFailure(i18n, preview, error)}</Notice> : null}
            <Button type="submit" variant="primary" touch={preview} disabled={busy}>
              {busy ? t`Creating…` : t`Create workspace`}
            </Button>
            <Muted>
              <Trans>
                You can rename it later, and add records, people and agents once it exists.
              </Trans>
            </Muted>
          </Stack>
        </form>
      ) : (
        <Notice>
          <Trans>
            You're not in any workspace yet. Ask an owner or admin of{' '}
            {preview
              ? new Intl.ListFormat(i18n.locale).format(
                  account.organizations.map((o) => isolate(o.name)),
                )
              : account.organizations.map((o) => o.name).join(', ')}{' '}
            to add you to one.
          </Trans>
        </Notice>
      )}
    </AccountFrame>
  );
}

export function InvitationRow({
  id,
  returnTo = '/app/',
  children,
}: {
  id: string;
  returnTo?: string;
  children: ReactNode;
}) {
  const { i18n } = useLingui();
  const { preview } = useUiLanguage();
  const [error, setError] = useState<EntryFailure | null>(null),
    [busy, setBusy] = useState(false);
  async function accept() {
    setBusy(true);
    try {
      await accountApi.acceptInvitation(id);
      window.location.assign(returnTo);
    } catch (e) {
      setError({ error: e as Error, message: entryMessages.acceptInvitation });
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 text-sm">
      <span className="min-w-0 flex-1">{children}</span>
      <Button
        variant="primary"
        size="small"
        touch={preview}
        disabled={busy}
        onClick={() => void accept()}
      >
        <Trans>Accept</Trans>
      </Button>
      {error ? (
        <div className="w-full">
          <Notice error>{entryFailure(i18n, preview, error)}</Notice>
        </div>
      ) : null}
    </div>
  );
}

/** `/app/invite/<token>`: what the invitation gives, and accepting it. */
export function InvitePage({ token, account }: { token: string; account: Account }) {
  const { t, i18n } = useLingui();
  const { preview: languagePreview } = useUiLanguage();
  const [preview, setPreview] = useState<InvitationPreview | null>(null),
    [error, setError] = useState<EntryFailure | null>(null);
  useEffect(() => {
    accountApi
      .invitation(token)
      .then(setPreview)
      .catch((e: Error) => setError({ error: e, message: entryMessages.loadInvitation }));
  }, [token]);
  if (error)
    return (
      <AccountFrame title={t`Invitation`} account={account}>
        <Notice error>{entryFailure(i18n, languagePreview, error)}</Notice>
        <a className="text-sm underline" href="/app/">
          <Trans>Go to your workspaces</Trans>
        </a>
      </AccountFrame>
    );
  if (!preview)
    return (
      <AccountFrame title={t`Invitation`} account={account}>
        <Notice>
          <Trans>Loading the invitation…</Trans>
        </Notice>
      </AccountFrame>
    );
  return (
    <AccountFrame
      title={t`Join ${languagePreview ? isolate(preview.organization.name) : preview.organization.name}`}
      description={
        preview.invitedBy
          ? t`${languagePreview ? isolate(preview.invitedBy) : preview.invitedBy} invited ${languagePreview ? isolate(preview.email) : preview.email}.`
          : undefined
      }
      account={account}
      // Signed in as someone else: signing in again comes back to this invitation.
      signOutTo={window.location.pathname}
    >
      {preview.workspaces.length ? (
        <ul className="flex flex-col gap-1 text-sm">
          {preview.workspaces.map((w) => (
            <li key={w.id}>
              <Trans>
                <strong>
                  <bdi dir="auto">{w.name}</bdi>
                </strong>{' '}
                — {localizedWorkspaceRole(i18n, w.role)}
              </Trans>
            </li>
          ))}
        </ul>
      ) : null}
      {preview.forYou ? (
        <InvitationRow id={token}>
          <Trans>
            Accept to join <bdi dir="auto">{preview.organization.name}</bdi> and open its
            workspaces.
          </Trans>
        </InvitationRow>
      ) : (
        <Notice error>
          <Trans>
            This invitation is for <bdi dir="ltr">{preview.email}</bdi>, and you're signed in as{' '}
            <bdi dir="ltr">{account.user.email}</bdi>. Sign out, then sign in with the{' '}
            {providerNames(account.providers, i18n)} account for that address to accept it.
          </Trans>
        </Notice>
      )}
    </AccountFrame>
  );
}

/** A workspace the person cannot open: it does not exist, or they have no role in it. */
export function NoAccess({ account }: { account: Account }) {
  const { t } = useLingui();
  const reachable = allWorkspaces(account);
  return (
    <AccountFrame
      title={t`You can't open this workspace`}
      description={t`It doesn't exist, or you don't have a role in it. Ask one of its admins to add you.`}
      account={account}
    >
      {reachable.length ? (
        <ul className="flex flex-col gap-1 text-sm">
          {reachable.map(({ workspace }) => (
            <li key={workspace.id}>
              <a className="underline" href={workspaceHref(workspace.slug)}>
                <bdi dir="auto">{workspace.name}</bdi>
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <a className="text-sm underline" href="/app/">
          <Trans>Create a workspace</Trans>
        </a>
      )}
    </AccountFrame>
  );
}

/** Keep the stored person's name verbatim. */
export function welcomeTitle(account: Account, i18n: I18n, preview: boolean) {
  const first = account.user.name.split(' ')[0];
  if (!first) return i18n._(msg`Welcome, there`);
  const name = preview ? isolate(first) : first;
  return i18n._(msg`Welcome, ${name}`);
}

export function InvitationDescription({
  invitation,
}: {
  invitation: Account['invitations'][number];
}) {
  return invitation.invitedBy ? (
    <Trans>
      <bdi dir="auto">{invitation.invitedBy}</bdi> invited you to{' '}
      <strong>
        <bdi dir="auto">{invitation.organization}</bdi>
      </strong>
    </Trans>
  ) : (
    <Trans>
      Join{' '}
      <strong>
        <bdi dir="auto">{invitation.organization}</bdi>
      </strong>
    </Trans>
  );
}
