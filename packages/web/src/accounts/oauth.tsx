import { Trans, useLingui } from '@lingui/react/macro';
import {
  cappedScopes,
  OAUTH_SCOPES,
  pinnedWorkspaceOfResources,
  RECORDER_CLIENT_ID,
} from '@retainer/shared';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Eye, ShieldCheck, Terminal } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { type Account, account as accountApi } from '../api/account.js';
import { staleReadInPreview } from '../api/read-errors.js';
import { useUiLanguage } from '../locales/context.js';
import { BrandMark } from '../ui/brand.js';
import { Button, Checkbox, Notice, Radio, Stack } from '../ui/index.js';
import { commonMessages } from '../ui/messages.js';
import { ApprovalActions, ApprovalCard } from './approval-card.js';
import {
  AuthorizationReadError,
  ConsentError,
  useConsentSubmission,
} from './authorization-errors.js';
import { allWorkspaces } from './context.js';
import { capital, localizedAppScope, roleLabel, useDisplay, withoutSignInError } from './format.js';
import { NeedWorkspace } from './onboarding.js';
import { AccountFrame } from './screens.js';

/**
 * Connecting an app such as Claude (accounts spec 4.7, 5). The app opens
 * Retainer's authorization page from another site, where the SameSite=Strict
 * session cookie does not arrive, so Better Auth sends the browser to
 * /app/oauth/sign-in. That page's own requests carry the cookie: once it
 * knows the person, it continues the authorization from this site, and
 * Better Auth sends them on to /app/oauth/consent, where they pick the
 * workspace the app may use.
 */

/** The parameters Better Auth signed onto the page's address, which it adds again. */
const SIGNED = ['sig', 'exp', 'ba_iat', 'ba_pl', 'ba_param'];

/** The original authorization request, without Better Auth's signature. */
function authorizeUrl(search: string): string {
  const query = new URLSearchParams(withoutSignInError(search));
  for (const name of SIGNED) query.delete(name);
  return `/account/auth/oauth2/authorize?${query}`;
}

/** /app/oauth/sign-in for a person already signed in: carry on to consent. */
export function OAuthContinue() {
  const { t } = useLingui();
  useEffect(() => {
    window.location.replace(authorizeUrl(window.location.search));
  }, []);
  return (
    <AccountFrame title={t`Connecting…`}>
      <Notice>
        <Trans>Taking you to the next step.</Trans>
      </Notice>
    </AccountFrame>
  );
}

const hostOf = (url: string | null): string | null => {
  try {
    return url ? new URL(url).host : null;
  } catch {
    return null;
  }
};

/** /app/oauth/consent: which workspace the app may use, and allow or cancel. */
export function OAuthConsent({ account }: { account: Account }) {
  const resources = new URLSearchParams(window.location.search).getAll('resource');
  if (resources.length === 1 && resources[0] === `${window.location.origin}/cli`)
    return <CliConsent account={account} />;
  if (resources.length === 1 && resources[0] === `${window.location.origin}/v1`)
    return <InstallationConsent account={account} />;
  return <PersonConsent account={account} />;
}

function CliConsent({ account }: { account: Account }) {
  const { t } = useLingui();
  const { preview } = useUiLanguage();
  const query = new URLSearchParams(window.location.search);
  const encoded = query.get('state')?.split('.')[1];
  let machine = t`this computer`;
  if (encoded) {
    try {
      machine = new TextDecoder().decode(
        Uint8Array.from(atob(encoded.replaceAll('-', '+').replaceAll('_', '/')), (c) =>
          c.charCodeAt(0),
        ),
      );
    } catch {
      // The server verifies the signed request before recording the login.
    }
  }
  const submit = useConsentSubmission('cli');
  const { pending, busy } = submit;
  const answer = (accept: boolean) => submit.answer(accept);
  const signOut = () => submit.signOut();
  const { name, email } = account.user;
  return (
    <div className="min-h-dvh bg-frame text-foreground">
      <header className="border-b border-border">
        <div className="mx-auto flex max-w-5xl px-4 py-4 sm:px-8">
          <a
            href="/app/"
            className="inline-flex items-center gap-2.5 rounded-md text-[.9375rem] font-semibold focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
          >
            <BrandMark />
            {/* i18n-lint-ignore: product brand */}
            Retainer
          </a>
        </div>
      </header>
      <main className="mx-auto w-full max-w-[37rem] px-4 py-5 sm:py-14">
        <section className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
          <div className="space-y-5 px-5 py-5 sm:space-y-6 sm:p-8">
            <div>
              <span className="mb-3 inline-flex size-11 items-center justify-center rounded-xl bg-accent/10 text-accent sm:mb-4 sm:size-12">
                <Terminal size={24} aria-hidden="true" />
              </span>
              <h1 className="text-[clamp(1.625rem,1.375rem+1vw,2rem)] leading-tight font-semibold tracking-tight">
                <Trans>Connect the Retainer CLI</Trans>
              </h1>
            </div>

            <dl className="divide-y divide-border rounded-xl border border-border bg-muted/40 text-sm">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-3">
                <dt className="w-24 shrink-0 text-muted-foreground">
                  <Trans>Device</Trans>
                </dt>
                <dd className="min-w-0 grow wrap-anywhere font-mono font-medium">
                  <bdi dir="auto">{machine}</bdi>
                </dd>
              </div>
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-2">
                <dt className="w-24 shrink-0 text-muted-foreground">
                  <Trans>Signed in as</Trans>
                </dt>
                <dd className="flex min-w-0 flex-[1_1_12rem] flex-wrap items-center justify-between gap-x-2">
                  <div className="min-w-0 grow wrap-anywhere">
                    <p className="font-semibold">
                      <bdi dir={name ? 'auto' : 'ltr'}>{name || email}</bdi>
                    </p>
                    {name && name !== email ? (
                      <p className="text-muted-foreground">
                        <bdi dir="ltr">{email}</bdi>
                      </p>
                    ) : null}
                  </div>
                  <Button
                    variant="ghost"
                    className="h-auto min-h-11 px-1.5"
                    disabled={busy}
                    onClick={() => void signOut()}
                  >
                    {pending === 'sign-out' ? t`Signing out…` : t`Sign out`}
                  </Button>
                </dd>
              </div>
            </dl>

            <ul className="space-y-4 text-sm">
              <li className="flex items-start gap-3">
                <Eye size={19} className="mt-0.5 shrink-0 text-accent" aria-hidden="true" />
                <div>
                  <h2 className="font-semibold">
                    <Trans>Workspace access</Trans>
                  </h2>
                  <p className="mt-0.5 text-muted-foreground">
                    <Trans>
                      The CLI can read and make ordinary changes as an agent in every workspace you
                      can open, within the limits of your role.
                    </Trans>
                  </p>
                </div>
              </li>
              <li className="flex items-start gap-3">
                <ShieldCheck size={19} className="mt-0.5 shrink-0 text-accent" aria-hidden="true" />
                <div>
                  <h2 className="font-semibold">
                    <Trans>Separate approval for decisions</Trans>
                  </h2>
                  <p className="mt-0.5 text-muted-foreground">
                    <Trans>
                      Use{' '}
                      <code dir="ltr" className="rounded bg-muted px-1 py-0.5 text-foreground">
                        retainer elevate
                      </code>{' '}
                      to let the CLI make decisions on your behalf for a limited time.
                    </Trans>
                  </p>
                </div>
              </li>
            </ul>
            <ConsentError submit={submit} />
          </div>
          <div className="flex flex-wrap justify-end gap-2 border-t border-border bg-muted/30 px-5 py-4 sm:px-8">
            <Button
              variant="outline"
              className="h-auto min-h-11 grow px-4 py-2 whitespace-normal sm:grow-0"
              disabled={busy}
              onClick={() => void answer(false)}
            >
              {pending === 'deny' ? t`Denying…` : t`Deny`}
            </Button>
            <Button
              variant="primary"
              className="h-auto min-h-11 grow px-4 py-2 whitespace-normal sm:grow-0"
              disabled={busy}
              onClick={() => void answer(true)}
            >
              {pending === 'allow' ? t`Connecting…` : t`Allow connection`}
              <ArrowRight
                size={16}
                aria-hidden="true"
                className={preview ? 'rtl:rotate-180' : undefined}
              />
            </Button>
          </div>
        </section>
        <p className="mt-4 text-center text-sm text-muted-foreground">
          <Trans>
            You can disconnect the CLI anytime in{' '}
            <a
              className="rounded-sm font-medium text-foreground underline decoration-border underline-offset-4 hover:decoration-current focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              href="/app/account"
            >
              Your account
            </a>
            .
          </Trans>
        </p>
      </main>
    </div>
  );
}

function PersonConsent({ account }: { account: Account }) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const display = useDisplay();
  const query = new URLSearchParams(window.location.search);
  const clientId = query.get('client_id') ?? '';
  const asked = query.get('scope')?.split(' ') ?? [...OAUTH_SCOPES];
  // Any app can register under any name, so say where allowing it sends you.
  // Better Auth signed this query, so the address is the one it checked.
  const returnsTo = hostOf(query.get('redirect_uri'));
  const client = useQuery({
    queryKey: ['oauth-client', clientId],
    queryFn: staleReadInPreview(preview, () => accountApi.oauthClient(clientId)),
    retry: false,
  });
  // A setup prompt's client and an address pinned to one workspace (4.7)
  // each allow only that workspace.
  const setupWorkspace = client.data?.workspaceId;
  const pinned = pinnedWorkspaceOfResources(query.getAll('resource'), window.location.origin);
  const reachable = allWorkspaces(account).filter(
    ({ workspace }) =>
      (!setupWorkspace || workspace.id === setupWorkspace) && (!pinned || workspace.id === pinned),
  );
  const [selected, setSelected] = useState('');
  const [allowLinkedIn, setAllowLinkedIn] = useState(false);
  const [clientDecisions, setClientDecisions] = useState(false);
  const picked = reachable.length === 1 ? reachable[0]?.workspace.id : selected;
  const submit = useConsentSubmission('person');
  const firstWorkspace = useRef<HTMLInputElement>(null);
  const allowButton = useRef<HTMLButtonElement>(null);
  const { busy } = submit;
  const name = client.data?.name ?? t`This app`;
  const appName = display(name);
  const personName = display(account.user.name || account.user.email);
  const choice = reachable.find(({ workspace }) => workspace.id === picked);
  const recorder = clientId === RECORDER_CLIENT_ID;
  const offerLinkedIn = Boolean(recorder && choice && choice.workspace.role !== 'viewer');
  const can = choice ? cappedScopes(asked, choice.workspace.role) : [];
  const offerClientDecisions = !recorder && can.includes('write');

  function answer(accept: boolean) {
    if (accept && (!choice || (preview && client.error))) return;
    return submit.answer(accept, {
      ...(accept && picked ? { workspaceId: picked } : {}),
      ...(accept && recorder && { recorderSchedule: true }),
      ...(accept && offerLinkedIn && allowLinkedIn ? { recorderLinkedIn: true } : {}),
      ...(accept && offerClientDecisions ? { clientDecisions } : {}),
    });
  }

  async function retryClient() {
    const result = await client.refetch();
    if (preview && result.isSuccess)
      window.requestAnimationFrame(() => {
        if (document.activeElement === document.body) {
          const allow = allowButton.current;
          (allow && !allow.disabled ? allow : firstWorkspace.current)?.focus();
        }
      });
  }

  if (client.error && (!preview || !client.data))
    return (
      <AccountFrame
        title={t`This link does not work`}
        account={account}
        signOutTo={preview ? window.location.pathname + window.location.search : undefined}
      >
        <AuthorizationReadError
          kind="client"
          error={client.error}
          retry={() => void retryClient()}
          retrying={client.isFetching}
        />
      </AccountFrame>
    );
  if (!client.data)
    return (
      <AccountFrame title={t`Connecting to Retainer`} account={account}>
        <Notice>
          <Trans>Checking the connection request…</Trans>
        </Notice>
      </AccountFrame>
    );
  return (
    <AccountFrame
      title={t`Connect ${appName} to Retainer`}
      signOutTo={window.location.pathname + window.location.search}
      description={t`${appName} will work in one workspace, as ${personName}.`}
      account={account}
    >
      {reachable.length === 0 ? (
        <Stack>
          {pinned ? (
            <Notice>
              <Trans>
                You don't have access to the workspace this connection's address is for. Sign in
                with the account that can open it.
              </Trans>
            </Notice>
          ) : setupWorkspace ? (
            <Notice>
              <Trans>
                You don't have access to the workspace in this setup prompt. Sign in with the
                account that can open it.
              </Trans>
            </Notice>
          ) : account.hostedOnboarding ? (
            <NeedWorkspace
              account={account}
              oauthQuery={window.location.search.slice(1)}
              onWorkspace={reloadConsent}
            />
          ) : (
            <Notice>
              <Trans>
                You have no workspace yet. <a href="/app/">Create one</a>, then connect{' '}
                <bdi dir="auto">{name}</bdi> again.
              </Trans>
            </Notice>
          )}
          {preview && client.error ? (
            <AuthorizationReadError
              kind="client"
              error={client.error}
              retry={() => void retryClient()}
              retrying={client.isFetching}
            />
          ) : null}
          <ConsentError submit={submit} />
          <div>
            {/* Tells the app no, so it stops waiting. */}
            <Button touch={preview} disabled={busy} onClick={() => void answer(false)}>
              {preview && submit.pending === 'deny' ? t`Canceling…` : i18n._(commonMessages.cancel)}
            </Button>
          </div>
        </Stack>
      ) : (
        <ApprovalCard>
          <fieldset disabled={preview && (busy || !!client.error)} className="flex flex-col gap-2">
            <legend className="mb-2 text-sm font-medium">
              <Trans>Workspace</Trans>
            </legend>
            {reachable.map(({ workspace, organization }, index) => (
              <Radio
                key={workspace.id}
                ref={index === 0 ? firstWorkspace : undefined}
                variant="option"
                name="workspace"
                value={workspace.id}
                checked={picked === workspace.id}
                onChange={() => {
                  setSelected(workspace.id);
                  setAllowLinkedIn(false);
                  setClientDecisions(false);
                }}
                label={
                  account.organizations.length > 1 ? (
                    <Trans>
                      <bdi dir="auto">{workspace.name}</bdi>{' '}
                      <span className="font-normal text-muted-foreground">
                        · <bdi dir="auto">{organization.name}</bdi>
                      </span>
                    </Trans>
                  ) : (
                    <bdi dir="auto">{workspace.name}</bdi>
                  )
                }
                description={
                  reachable.length > 1 ? (
                    <Trans>
                      Your role:{' '}
                      {preview ? roleLabel(i18n, workspace.role) : capital(workspace.role)} ·{' '}
                      <bdi dir="ltr">{workspace.slug}</bdi>
                    </Trans>
                  ) : (
                    <Trans>
                      Your role:{' '}
                      {preview ? roleLabel(i18n, workspace.role) : capital(workspace.role)}
                    </Trans>
                  )
                }
              />
            ))}
          </fieldset>
          {choice ? (
            <div className="rounded-lg bg-muted/50 p-3 text-sm">
              <p className="font-medium">
                <Trans>
                  <bdi dir="auto">{name}</bdi> will be able to:
                </Trans>
              </p>
              <ul className="mt-2 list-disc space-y-1 ps-5 marker:text-muted-foreground">
                {recorder ? (
                  <>
                    <li>
                      <Trans>Read your recordings and transcripts</Trans>
                    </li>
                    <li>
                      <Trans>Read your meeting schedule, guests, and join links</Trans>
                    </li>
                    {choice.workspace.role !== 'viewer' ? (
                      <li>
                        <Trans>
                          Record meetings through Recall.ai and save them in this workspace
                        </Trans>
                      </li>
                    ) : null}
                  </>
                ) : (
                  can.map((scope) => <li key={scope}>{localizedAppScope(i18n, scope)}</li>)
                )}
              </ul>
            </div>
          ) : null}
          {offerLinkedIn ? (
            <Checkbox
              variant={preview ? 'card' : 'plain'}
              checked={allowLinkedIn}
              onChange={(event) => setAllowLinkedIn(event.target.checked)}
              disabled={preview && (busy || !!client.error)}
              label={t`Allow LinkedIn message sync`}
              description={t`Companion can save messages from conversations you open to this workspace’s Events when the LinkedIn profile matches an existing contact.`}
            />
          ) : null}
          {offerClientDecisions ? (
            <Checkbox
              variant={preview ? 'card' : 'plain'}
              checked={clientDecisions}
              onChange={(event) => setClientDecisions(event.target.checked)}
              disabled={preview && (busy || !!client.error)}
              label={t`Let this app ask you to approve automations`}
              description={t`Trust this app to show your approval form and send your answer to Retainer. Only enable this for a client you trust to wait for your answer.`}
            />
          ) : null}
          <p className="text-sm text-muted-foreground">
            <Trans>
              Access is limited to your role and excludes managing people or keys. Disconnect in{' '}
              <a className="underline" href="/app/account">
                Your account
              </a>
              .
            </Trans>
            <span className="block mt-1">
              <Trans>
                Its changes show as “<bdi dir="auto">{name}</bdi> for{' '}
                <bdi dir={account.user.name ? 'auto' : 'ltr'}>
                  {account.user.name || account.user.email}
                </bdi>
                ”.
              </Trans>
            </span>
          </p>
          <ReturnAddress host={returnsTo} />
          {preview && client.error ? (
            <AuthorizationReadError
              kind="client"
              error={client.error}
              retry={() => void retryClient()}
              retrying={client.isFetching}
            />
          ) : null}
          <ConsentError submit={submit} />
          <ApprovalActions>
            <Button
              ref={allowButton}
              variant="primary"
              disabled={!choice || busy || (preview && !!client.error)}
              onClick={() => void answer(true)}
            >
              {preview && submit.pending === 'allow' ? t`Connecting…` : t`Allow`}
            </Button>
            <Button disabled={busy} onClick={() => void answer(false)}>
              {preview && submit.pending === 'deny' ? t`Canceling…` : i18n._(commonMessages.cancel)}
            </Button>
          </ApprovalActions>
        </ApprovalCard>
      )}
    </AccountFrame>
  );
}

function reloadConsent() {
  window.location.reload();
}

/** Workspace grants use the reviewed installation's identity, independently of the installer. */
function InstallationConsent({ account }: { account: Account }) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const display = useDisplay();
  const query = new URLSearchParams(window.location.search),
    clientId = query.get('client_id') ?? '';
  const asked =
    query
      .get('scope')
      ?.split(' ')
      .filter((s) => s !== 'offline_access') ?? [];
  const reachable = allWorkspaces(account).filter(({ workspace }) => workspace.role === 'admin');
  const [workspace, setWorkspace] = useState(
    reachable.length === 1 ? (reachable[0]?.workspace.id ?? '') : '',
  );
  const [picked, setPicked] = useState('');
  const submit = useConsentSubmission('installation');
  const { busy } = submit;
  const client = useQuery({
    queryKey: ['oauth-client', clientId],
    queryFn: staleReadInPreview(preview, () => accountApi.oauthClient(clientId)),
    retry: false,
  });
  const options = useQuery({
    queryKey: ['oauth-installations', clientId, workspace],
    queryFn: staleReadInPreview(preview, () => accountApi.oauthInstallations(clientId, workspace)),
    enabled: !!workspace,
    retry: false,
  });
  const selectedWorkspace = reachable.find(({ workspace: w }) => w.id === workspace)?.workspace;
  const installations = preview && !selectedWorkspace ? [] : (options.data?.installations ?? []);
  const choice =
    installations.find((i) => i.id === picked) ??
    (installations.length === 1 ? installations[0] : undefined);
  const name = display(client.data?.name ?? t`This app`),
    returnsTo = hostOf(query.get('redirect_uri'));
  const installationName = display(choice?.name ?? '');
  const canAllow =
    choice &&
    asked.length > 0 &&
    asked.every((s) => choice.scopes.some((allowed) => allowed === s));
  function answer(accept: boolean) {
    if (accept && (!canAllow || !client.data || (preview && (client.error || options.error))))
      return;
    return submit.answer(
      accept,
      accept && choice
        ? {
            workspaceId: workspace,
            installationId: choice.id,
            expectedGeneration: choice.generation,
          }
        : {},
    );
  }

  return (
    <AccountFrame
      title={t`Connect ${name} to this workspace`}
      account={account}
      signOutTo={preview ? window.location.pathname + window.location.search : undefined}
    >
      <ApprovalCard>
        {preview && client.isLoading ? (
          <Notice>
            <Trans>Checking the connection request…</Trans>
          </Notice>
        ) : null}
        {!reachable.length ? (
          <Notice>
            <Trans>Only a workspace admin can connect this app.</Trans>
          </Notice>
        ) : (
          <label className="block text-sm font-medium">
            <Trans>Workspace</Trans>
            <select
              disabled={preview && busy}
              value={workspace}
              onChange={(e) => {
                setWorkspace(e.target.value);
                setPicked('');
              }}
              className={`mt-1 block w-full rounded-md border border-border bg-background p-2 ${preview ? 'pointer-coarse:min-h-11' : ''}`}
            >
              <option value="">{t`Choose a workspace`}</option>
              {reachable.map(({ workspace: w, organization }) => (
                <option key={w.id} value={w.id}>
                  {account.organizations.length > 1
                    ? t`${display(w.name)} · ${display(organization.name)}`
                    : display(w.name)}
                </option>
              ))}
            </select>
          </label>
        )}
        {options.isLoading ? (
          <Notice>
            <Trans>Loading approved installations…</Trans>
          </Notice>
        ) : null}
        {workspace && options.data && !installations.length ? (
          <Notice>
            <Trans>
              This app needs an approved installation in this workspace. Install it from Extensions,
              then connect again.
            </Trans>
          </Notice>
        ) : null}
        {installations.length > 1 ? (
          <label className="block text-sm font-medium">
            <Trans>Installation</Trans>
            <select
              disabled={preview && busy}
              value={choice?.id ?? ''}
              onChange={(e) => setPicked(e.target.value)}
              className={`mt-1 block w-full rounded-md border border-border bg-background p-2 ${preview ? 'pointer-coarse:min-h-11' : ''}`}
            >
              <option value="">{t`Choose an installation`}</option>
              {installations.map((i) => (
                <option key={i.id} value={i.id}>
                  {t`${display(i.name)} · ${display(i.version)}`}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {choice ? (
          <div className="rounded-lg bg-muted/50 p-3 text-sm">
            <p className="font-medium">
              {choice.actor === 'agent'
                ? t`${installationName} will act as an agent and may:`
                : t`${installationName} will act as an integration and may:`}
            </p>
            <ul className="mt-2 list-disc space-y-1 ps-5 marker:text-muted-foreground">
              {asked.map((s) => (
                <li key={s}>
                  {s === 'read' ? (
                    t`Read workspace records`
                  ) : s === 'write' ? (
                    t`Write workspace records`
                  ) : (
                    <bdi dir="ltr">{s}</bdi>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {preview && choice && asked.length === 0 ? (
          <Notice warning>
            <Trans>
              The app did not request any permissions. Start the connection again from the app.
            </Trans>
          </Notice>
        ) : null}
        {preview && choice && asked.length > 0 && !canAllow ? (
          <Notice warning>
            <Trans>
              The requested permissions exceed this installation's approved access. Ask the app for
              a connection with the approved permissions, or review the installation in Extensions.
            </Trans>
          </Notice>
        ) : null}
        <p className="text-sm text-muted-foreground">
          <Trans>
            This access belongs to the workspace and continues if you leave. It cannot read your
            personal memory. A workspace admin can disconnect it in Extensions.
          </Trans>
        </p>
        <ReturnAddress host={returnsTo} />
        {client.error ? (
          <AuthorizationReadError
            kind="client"
            error={client.error}
            retry={() => void client.refetch()}
            retrying={client.isFetching}
          />
        ) : null}
        {options.error ? (
          <AuthorizationReadError
            kind="installations"
            error={options.error}
            retry={() => void options.refetch()}
            retrying={options.isFetching}
          />
        ) : null}
        <ConsentError
          submit={submit}
          extensionsHref={
            selectedWorkspace ? `/app/w/${selectedWorkspace.slug}/extensions` : undefined
          }
        />
        <ApprovalActions>
          <Button
            variant="primary"
            disabled={
              !canAllow || !client.data || busy || (preview && (!!client.error || !!options.error))
            }
            onClick={() => void answer(true)}
          >
            {preview && submit.pending === 'allow' ? t`Connecting…` : t`Allow`}
          </Button>
          <Button disabled={busy} onClick={() => void answer(false)}>
            {preview && submit.pending === 'deny' ? t`Canceling…` : i18n._(commonMessages.cancel)}
          </Button>
        </ApprovalActions>
      </ApprovalCard>
    </AccountFrame>
  );
}

function ReturnAddress({ host }: { host: string | null }) {
  return host ? (
    <p>
      <Trans>
        Allowing sends you back to{' '}
        <strong>
          <bdi dir="ltr">{host}</bdi>
        </strong>
        . Only continue if you recognize this address.
      </Trans>
    </p>
  ) : null;
}
