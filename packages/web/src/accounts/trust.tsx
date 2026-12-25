import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import { startAuthentication, WebAuthnError } from '@simplewebauthn/browser';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { account as accountApi, signOutOfAccount, type TrustTarget } from '../api/account.js';
import { Button, Notice, Switch } from '../ui/index.js';

/**
 * "Can act for me" (docs/specs/agent-trust.md 5). Turning it on is the one
 * moment Retainer checks that the person is there: their passkey if they have
 * one, otherwise a recent sign-in, which the server checks.
 */
export async function proveTrust(target: TrustTarget) {
  const { passkey } = await accountApi.trustOptions(target);
  if (!passkey) return undefined;
  const assertion = await startAuthentication({ optionsJSON: passkey.options });
  return { id: passkey.id, assertion };
}

/** Refused before anything was saved, so the person can simply try again. */
export const trustRefused = (error: unknown) =>
  error instanceof WebAuthnError ||
  (error instanceof RetainerApiError &&
    ['sign_in_required', 'passkey_required', 'passkey_failed'].includes(error.code));

function trustMessage(error: unknown) {
  if (error instanceof RetainerApiError && error.code === 'sign_in_required')
    return msg`You signed in a while ago. Sign in again to let an agent act for you.`;
  if (trustRefused(error))
    return msg`Your passkey was not confirmed. Try again, or turn off “Can act for me”.`;
  if (error instanceof RetainerApiError && error.status === 403)
    return msg`This agent can’t act for you with your current role.`;
  if (error instanceof RetainerApiError && error.status === 404)
    return msg`This connection was already removed. Reload the page.`;
  return msg`This may have been saved. Reload to check “Can act for me”.`;
}

export function TrustError({ error }: { error: unknown }) {
  const { i18n } = useLingui();
  const [leaving, setLeaving] = useState(false);
  return (
    <Notice error>
      <p>{i18n._(trustMessage(error))}</p>
      {error instanceof RetainerApiError && error.code === 'sign_in_required' ? (
        <Button
          touch
          size="small"
          className="mt-2"
          disabled={leaving}
          onClick={() => {
            setLeaving(true);
            signOutOfAccount(window.location.pathname + window.location.search).catch(() =>
              setLeaving(false),
            );
          }}
        >
          <Trans>Sign in again</Trans>
        </Button>
      ) : null}
    </Notice>
  );
}

/** The switch of a connection that exists: an app, a CLI login or WhatsApp. */
export function TrustSwitch({
  trusted,
  target,
  name,
  description,
  canTurnOn = true,
  disabled = false,
  save,
  onSaved,
}: {
  trusted: boolean;
  target: TrustTarget;
  /** What the switch belongs to, for screen readers where the row alone says it. */
  name?: string;
  description?: string;
  /** Only the connection's own person can turn it on. An Admin can turn it off. */
  canTurnOn?: boolean;
  disabled?: boolean;
  save: (on: boolean, proof?: Awaited<ReturnType<typeof proveTrust>>) => Promise<void>;
  onSaved: () => Promise<unknown>;
}) {
  const { t } = useLingui();
  const change = useMutation({
    mutationFn: async (on: boolean) => save(on, on ? await proveTrust(target) : undefined),
    onSettled: onSaved,
  });
  return (
    <div className="space-y-2">
      <Switch
        label={t`Can act for me`}
        {...(name ? { 'aria-label': t`Can act for me: ${name}` } : {})}
        {...(description ? { description } : {})}
        checked={change.isPending ? change.variables : trusted}
        disabled={disabled || change.isPending || (!trusted && !canTurnOn)}
        onChange={(event) => change.mutate(event.target.checked)}
      />
      {change.error ? <TrustError error={change.error} /> : null}
    </div>
  );
}
