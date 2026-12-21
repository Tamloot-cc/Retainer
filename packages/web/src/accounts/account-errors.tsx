import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { useUiLanguage } from '../locales/context.js';
import { Notice } from '../ui/index.js';

export const accountFailures = {
  loadPasskeys: msg`Your passkeys could not be loaded.`,
  beforePasskeyWrite: msg`The passkey change could not be started. Try again or use another device.`,
  add: msg`Could not confirm that the passkey was added. Reload the page and check your passkeys before adding another.`,
  remove: msg`Could not confirm that the passkey was removed. Reload the page and check your passkeys.`,
  rename: msg`Could not confirm the new name. Reload the page to check it.`,
  end: msg`Could not confirm that the CLI window ended. Reload the page to check whether it is still active.`,
  disconnect: msg`Could not confirm that the app was disconnected. Reload the list to check its access.`,
  signOut: msg`Could not confirm that every session ended. Reload the page to check this session. If you are still signed in, you can end all sessions again.`,
};

export type AccountFailure = {
  error: unknown;
  message: MessageDescriptor;
  legacy?: string;
  retryable?: boolean;
};

// Better Auth returns error objects, while the account API throws errors with
// the same status/code fields. Keep them intact until presentation.
function errorFields(error: unknown): {
  code?: string;
  status?: number;
  message?: string;
  name?: string;
  cause?: unknown;
} {
  return error && typeof error === 'object' ? error : {};
}

export function accountFailureMessage(i18n: I18n, preview: boolean, failure: AccountFailure) {
  const { code, status, message, name, cause } = errorFields(failure.error);
  if (!preview) return failure.legacy ?? (message || i18n._(failure.message));
  if (status === 401 || code === 'SESSION_REQUIRED' || code === 'UNAUTHORIZED') {
    return i18n._(msg`Sign in to continue.`);
  }
  if (code === 'PASSKEY_NOT_FOUND' || status === 404) {
    return i18n._(msg`This item may have been removed. Reload the list to check.`);
  }
  if (status === 403 || code === 'YOU_ARE_NOT_ALLOWED_TO_REGISTER_THIS_PASSKEY') {
    return i18n._(
      msg`This action could not be authorized. Reload the page to check your access before trying again.`,
    );
  }
  if (
    code === 'ERROR_CEREMONY_ABORTED' ||
    code === 'REGISTRATION_CANCELLED' ||
    code === 'AUTH_CANCELLED' ||
    name === 'NotAllowedError' ||
    (code === 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY' &&
      errorFields(cause).name === 'NotAllowedError')
  ) {
    return i18n._(msg`Device verification was canceled or timed out. Try again.`);
  }
  if (code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED' || code === 'PREVIOUSLY_REGISTERED') {
    return i18n._(
      msg`This passkey is already registered on your device. Check your passkeys or use another device.`,
    );
  }
  if (
    code === 'ERROR_AUTHENTICATOR_MISSING_USER_VERIFICATION_SUPPORT' ||
    code === 'ERROR_AUTHENTICATOR_MISSING_DISCOVERABLE_CREDENTIAL_SUPPORT'
  ) {
    return i18n._(
      msg`This device does not support the required passkey features. Use another device.`,
    );
  }
  if (code === 'CHALLENGE_NOT_FOUND' || code === 'FAILED_TO_VERIFY_REGISTRATION') {
    return i18n._(
      msg`The device verification could not be completed. Reload your account and check your passkeys before trying again.`,
    );
  }
  return i18n._(failure.message);
}

/** Preflight failures cannot have changed the passkey. Session, access and
 * missing-item failures still need a current account read before proceeding. */
export function passkeyFailure(
  error: unknown,
  action: 'add' | 'remove',
  writeStarted: boolean,
): AccountFailure {
  const { status, code, message } = errorFields(error);
  const accessChanged =
    status === 401 ||
    status === 403 ||
    status === 404 ||
    code === 'SESSION_REQUIRED' ||
    code === 'PASSKEY_NOT_FOUND';
  return {
    error,
    message: writeStarted ? accountFailures[action] : accountFailures.beforePasskeyWrite,
    retryable: !writeStarted && !accessChanged,
    legacy:
      message ||
      (action === 'add'
        ? 'The passkey was not added. Try again or use another device.'
        : 'The passkey was not removed. Try again.'),
  };
}

/** Show only a numeric HTTP status on request, never a raw provider message. */
export function AccountFailureDetails({ failure }: { failure: AccountFailure }) {
  const { preview } = useUiLanguage();
  const { status } = errorFields(failure.error);
  if (
    !preview ||
    typeof status !== 'number' ||
    !Number.isInteger(status) ||
    status < 100 ||
    status > 599
  )
    return null;
  const detail = `HTTP ${status}`;
  return (
    <details className="mt-2 text-xs">
      <summary className="cursor-pointer pointer-coarse:min-h-11">
        <Trans>Technical details</Trans>
      </summary>
      <code dir="ltr">{detail}</code>
    </details>
  );
}

/** An account failure with its details; the caller passes any recovery action. */
export function AccountFailureNotice({
  failure,
  onDismiss,
  children,
}: {
  failure: AccountFailure;
  onDismiss?: () => void;
  children?: ReactNode;
}) {
  const { i18n } = useLingui();
  const { preview } = useUiLanguage();
  return (
    <Notice error onDismiss={onDismiss}>
      <p>{accountFailureMessage(i18n, preview, failure)}</p>
      <AccountFailureDetails failure={failure} />
      {children}
    </Notice>
  );
}

/** After a dialog closes, focus its opener while it can still take focus, else the fallback. */
export function focusOpener(opener: HTMLButtonElement | null, fallback: HTMLElement | null) {
  (opener?.isConnected && !opener.disabled ? opener : fallback)?.focus();
}

/** Whether focus was still on a removed row's trigger, so the page should move it. */
export function focusWasOn(trigger: HTMLElement) {
  return document.activeElement === trigger || document.activeElement === document.body;
}
