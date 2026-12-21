import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import { useRef, useState } from 'react';
import { useUiLanguage } from '../locales/context.js';
import { Button, Notice } from '../ui/index.js';
import { AccountFailureDetails } from './account-errors.js';

export const settingsActions = {
  member: msg`Could not confirm the membership change. Reload the page and check the members before making another change.`,
  invite: msg`Could not confirm that the invitation was created. Reload the page and check pending invitations. If it was created, revoke it before creating another link.`,
  revokeInvite: msg`Could not confirm that the invitation was revoked. Reload the page and check pending invitations.`,
  createKey: msg`Could not confirm that the key was created. Reload the page and check API keys. If it was created, revoke it before creating another key.`,
  revokeKey: msg`Could not confirm that the key was revoked. Reload the page and check active keys.`,
  rename: msg`Could not confirm the new name. Reload the page to check it.`,
  deleteWorkspace: msg`Could not confirm that the workspace was deleted. Open your workspace list to check whether it still exists.`,
  createWorkspace: msg`Could not confirm that the workspace was created. Reload the page to check before creating another.`,
  timeZone: msg`Could not confirm the time zone change. Reload the page to check it.`,
  sidebar: msg`Could not confirm the sidebar change. Reload the page to check the saved links.`,
  whatsapp: msg`Could not confirm the WhatsApp connection change. Reload the page and check its status.`,
  sendCode: msg`Could not confirm that the code was sent. Check WhatsApp for a code or wait before requesting another.`,
};

type Action = keyof typeof settingsActions;
export type SettingsFailure = { error: unknown; action: Action };

function correction(failure: SettingsFailure): MessageDescriptor | undefined {
  const { error, action } = failure;
  if (!(error instanceof RetainerApiError)) return undefined;
  switch (error.code) {
    case 'invalid_phone':
      return msg`Enter a WhatsApp number with its country code.`;
    case 'invalid_code':
      return msg`The code is invalid or expired. Check the code or request a new one.`;
    case 'delivery_failed':
      return msg`WhatsApp did not confirm delivery. Request a new code.`;
    case 'rate_limited':
      return action === 'sendCode'
        ? msg`Too many requests. Wait before requesting another code.`
        : msg`Too many requests. Wait a moment and try again.`;
    case 'invalid_time_zone':
      return msg`Choose a valid time zone.`;
    case 'last_owner':
      return msg`The organization must keep an owner. Make someone else an owner first.`;
    case 'organization_admin':
      return msg`This person is an admin through the organization. Change their organization role instead.`;
    case 'not_a_member':
      return msg`This person must join the organization first. Reload the member list.`;
    case 'limit_reached':
      if (action !== 'createWorkspace' && action !== 'invite') return undefined;
      return error.details?.kind === 'workspaces' || action === 'createWorkspace'
        ? msg`This organization has reached its workspace limit. Ask an organization admin for help.`
        : msg`This organization has reached its member limit. Ask an organization admin for help.`;
    case 'invalid_request':
      if (action === 'rename' || action === 'createKey') return msg`Enter a valid name.`;
      if (action === 'createWorkspace')
        return msg`The workspace was not created. Check the name and selected template, then try again.`;
      if (action === 'invite')
        return msg`Check the email address and selected role, then try again.`;
      if (action === 'deleteWorkspace')
        return msg`Type the workspace's current name to confirm deletion.`;
      return undefined;
    default:
      return undefined;
  }
}

export function settingsFailureBlocked(failure: SettingsFailure | null) {
  if (!failure) return false;
  if (failure.error instanceof RetainerApiError && [401, 403, 404].includes(failure.error.status))
    return true;
  return failure.action !== 'sendCode' && !correction(failure);
}

export function settingsFailureMessage(i18n: I18n, failure: SettingsFailure) {
  const { error, action } = failure;
  if (error instanceof RetainerApiError) {
    if (error.status === 401) return i18n._(msg`Sign in to continue.`);
    if (error.status === 403)
      return i18n._(
        msg`This action could not be authorized. Reload the page to check your access before trying again.`,
      );
    if (error.code === 'invalid_sidebar')
      return i18n._(msg`A selected list no longer exists. Reload the settings.`);
    if (error.status === 404)
      return i18n._(msg`This item may have been removed. Reload the list to check.`);
    const message = correction(failure);
    if (message) return i18n._(message);
  }
  return i18n._(settingsActions[action]);
}

/** Keep errors and their action as data so language changes translate an open form. */
export function SettingsWriteError({
  failure,
  onDismiss,
}: {
  failure: SettingsFailure | null;
  onDismiss?: () => void;
}) {
  const { i18n } = useLingui();
  const { preview } = useUiLanguage();
  if (!failure) return null;
  const blocked = settingsFailureBlocked(failure);
  const needsRefresh =
    failure.error instanceof RetainerApiError && failure.error.code === 'not_a_member';
  return (
    <Notice error onDismiss={preview ? undefined : onDismiss}>
      <p>
        {preview
          ? settingsFailureMessage(i18n, failure)
          : failure.error instanceof Error
            ? failure.error.message
            : i18n._(settingsActions[failure.action])}
      </p>
      <AccountFailureDetails
        failure={{ error: failure.error, message: settingsActions[failure.action] }}
      />
      {preview && (blocked || needsRefresh) ? (
        <Button
          touch
          size="small"
          className="mt-2"
          onClick={() =>
            failure.action === 'deleteWorkspace'
              ? window.location.assign('/app/')
              : window.location.reload()
          }
        >
          {failure.action === 'deleteWorkspace' ? (
            <Trans>Open workspace list</Trans>
          ) : (
            <Trans>Reload page</Trans>
          )}
        </Button>
      ) : null}
    </Notice>
  );
}

/** Serialize submissions even before the pending state has rendered. */
export function useSettingsWrite(action: Action, navigateOnSuccess = false) {
  const { preview } = useUiLanguage();
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<SettingsFailure | null>(null);
  const blocked = preview && settingsFailureBlocked(failure);
  async function run(write: () => Promise<unknown>) {
    if (running.current || blocked) return false;
    running.current = true;
    setBusy(true);
    setFailure(null);
    let succeeded = false;
    try {
      await write();
      succeeded = true;
      return true;
    } catch (error) {
      setFailure({ error, action });
      return false;
    } finally {
      if (!succeeded || !navigateOnSuccess) {
        running.current = false;
        setBusy(false);
      }
    }
  }
  return {
    busy,
    blocked,
    failure,
    run,
    clear: () => {
      if (!blocked) setFailure(null);
    },
  };
}
