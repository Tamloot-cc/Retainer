import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import { useEffect, useRef, useState } from 'react';
import { account as accountApi, signOutOfAccount } from '../api/account.js';
import { QueryError } from '../routes/state.js';
import { Notice } from '../ui/index.js';
import { AccountFailureDetails } from './account-errors.js';
import { proveTrust, TrustError, trustRefused } from './trust.js';

type ConsentKind = 'person' | 'installation' | 'cli';
type ConsentAction = 'allow' | 'deny' | 'sign-out';
type ConsentFailure = { error: unknown; action: ConsentAction };

function consentMessage(kind: ConsentKind, failure: ConsentFailure) {
  const { action, error } = failure;
  if (action === 'sign-out')
    return msg`Could not sign out. Check whether you are still signed in before trying again.`;
  if (error instanceof RetainerApiError) {
    switch (error.code) {
      case 'expired_authorization':
        return msg`This authorization link expired. Start the connection again from the requesting app.`;
      case 'invalid_request':
        return kind === 'cli'
          ? msg`This connection request is invalid. Start again in the terminal with retainer login.`
          : msg`This connection request is invalid. Start a new connection from the requesting app.`;
      case 'wrong_workspace':
        return msg`This request is for a different workspace. Start a connection from the correct workspace.`;
      case 'stale_plan':
        return msg`The installation changed. Review its current permissions in Extensions and start the connection again.`;
      case 'quota_exceeded':
        return msg`Too many app connections are waiting for consent. Wait a moment and start the connection again.`;
    }
    if (error.status === 401) return msg`Sign in to continue.`;
    if (error.status === 403)
      return msg`This connection could not be authorized. Check your account and workspace access before starting again.`;
    if (error.status === 404)
      return msg`The app or workspace is no longer available. Check your access and start the connection again.`;
  }
  if (action === 'deny')
    return msg`Could not confirm that the request was declined. Return to the requesting app to check its status.`;
  if (kind === 'installation')
    return msg`Could not confirm the connection. Check the app credentials in Extensions before starting another connection.`;
  if (kind === 'cli')
    return msg`Could not confirm the connection. Check Connected apps in Your account and the terminal before starting another connection.`;
  return msg`Could not confirm the connection. Check Connected apps in Your account before starting another connection.`;
}

/** The person was not confirmed for "Can act for me", before anything was saved. */
class NoTrust extends Error {
  constructor(cause: unknown) {
    super('Could not confirm the person', { cause });
  }
}

/** A consent response lost after a write must not cause a second submission. */
export function useConsentSubmission(kind: ConsentKind) {
  const running = useRef(false);
  const consentLocked = useRef(false);
  const [pending, setPending] = useState<ConsentAction | null>(null);
  const [failure, setFailure] = useState<ConsentFailure | null>(null);
  const [signOutFailure, setSignOutFailure] = useState<ConsentFailure | null>(null);
  // Nothing was saved, so this one does not lock the page.
  const [trustFailure, setTrustFailure] = useState<unknown>(null);
  const blocked = failure !== null;
  async function run(action: ConsentAction, write: () => Promise<void>) {
    if (running.current || (action !== 'sign-out' && consentLocked.current)) return;
    running.current = true;
    setPending(action);
    setSignOutFailure(null);
    setTrustFailure(null);
    // Signing out can recover access, but its failure must not unlock an
    // earlier consent with an uncertain outcome.
    if (action !== 'sign-out') setFailure(null);
    try {
      await write();
      // Successful consent/sign-out navigates away; keep the lock until it does.
    } catch (error) {
      if (action === 'sign-out') setSignOutFailure({ error, action });
      else if (error instanceof NoTrust) setTrustFailure(error.cause);
      else {
        consentLocked.current = true;
        setFailure({ error, action });
      }
      setPending(null);
      running.current = false;
    }
  }
  function answer(
    accept: boolean,
    fields: Omit<Parameters<typeof accountApi.oauthConsent>[0], 'oauthQuery' | 'accept'> = {},
  ) {
    return run(accept ? 'allow' : 'deny', async () => {
      const oauthQuery = window.location.search.slice(1);
      const { workspaceId, trust } = fields;
      const proof = trust
        ? await proveTrust({
            kind: 'consent',
            oauth_query: oauthQuery,
            ...(workspaceId ? { workspaceId } : {}),
          }).catch((cause) => {
            throw new NoTrust(cause);
          })
        : undefined;
      const { url } = await accountApi
        .oauthConsent({ oauthQuery, accept, ...fields, ...(proof ? { proof } : {}) })
        .catch((error) => {
          throw trustRefused(error) ? new NoTrust(error) : error;
        });
      if (typeof url !== 'string' || !url) throw new Error('Invalid consent response');
      window.location.assign(url);
    });
  }
  return {
    kind,
    pending,
    busy: pending !== null || blocked,
    failure,
    signOutFailure,
    trustFailure,
    answer,
    signOut: () =>
      run('sign-out', () => signOutOfAccount(window.location.pathname + window.location.search)),
  };
}

export function ConsentError({
  submit,
  extensionsHref,
}: {
  submit: ReturnType<typeof useConsentSubmission>;
  extensionsHref?: string;
}) {
  const { i18n } = useLingui();

  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (submit.failure || submit.signOutFailure || submit.trustFailure) errorRef.current?.focus();
  }, [submit.failure, submit.signOutFailure, submit.trustFailure]);
  const latest = submit.signOutFailure ?? submit.failure;
  if (!latest)
    return submit.trustFailure ? (
      <div ref={errorRef} tabIndex={-1}>
        <TrustError error={submit.trustFailure} />
      </div>
    ) : null;

  const failures = [submit.failure, submit.signOutFailure].filter((failure) => failure !== null);
  const toExtensions = submit.kind === 'installation' && extensionsHref;
  return (
    <div ref={errorRef} tabIndex={-1}>
      <Notice error>
        {failures.map((failure) => {
          const message = consentMessage(submit.kind, failure);
          return (
            <div key={failure.action}>
              <p>{i18n._(message)}</p>
              <AccountFailureDetails failure={{ error: failure.error, message }} />
            </div>
          );
        })}
        <p className="mt-2">
          <a
            className="underline inline-flex items-center pointer-coarse:min-h-11"
            href={toExtensions || '/app/account'}
          >
            {toExtensions ? <Trans>Open Extensions</Trans> : <Trans>Your account</Trans>}
          </a>
        </p>
      </Notice>
    </div>
  );
}

export function AuthorizationReadError({
  kind,
  error,
  retry,
  retrying,
}: {
  kind: 'client' | 'installations' | 'approval';
  error: Error;
  retry: () => void;
  retrying: boolean;
}) {
  const { t } = useLingui();

  const status = error instanceof RetainerApiError ? error.status : undefined;
  if (status === 404)
    return (
      <Notice error>
        {kind === 'approval' ? (
          <Trans>
            This CLI request is no longer available. Ask the terminal to start a new request.
          </Trans>
        ) : (
          <Trans>
            This app or installation is no longer available. Start the connection again from the
            requesting app.
          </Trans>
        )}
      </Notice>
    );
  if (status === 403)
    return (
      <Notice error>
        {kind === 'approval' ? (
          <Trans>
            This request cannot be opened with the current account. Sign in with the account that
            requested it.
          </Trans>
        ) : (
          <Trans>
            You don’t have access to this connection. Check your account and workspace access before
            starting again.
          </Trans>
        )}
      </Notice>
    );
  const title =
    kind === 'approval'
      ? t`Couldn’t check the CLI request`
      : kind === 'installations'
        ? t`Couldn’t load approved installations`
        : t`Couldn’t check the connection request`;
  return <QueryError error={error} title={title} retry={retry} retrying={retrying} />;
}
