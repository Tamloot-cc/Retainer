import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import { useRef, useState } from 'react';
import { Button, Notice } from '../ui/index.js';
import { AccountFailureDetails } from './account-errors.js';

export const settingsActions = {
  member: msg`Couldn’t save. Try again.`,
  invite: msg`The invitation may have been created. Reload, and revoke it if it’s listed.`,
  revokeInvite: msg`Couldn’t revoke the invitation. Try again.`,
  createKey: msg`The key may have been created. Reload, and revoke it if it’s listed.`,
  revokeKey: msg`Couldn’t revoke the key. Try again.`,
  rename: msg`Couldn’t save. Try again.`,
  deleteWorkspace: msg`The workspace may have been deleted. Check your workspace list.`,
  createWorkspace: msg`The workspace may have been created. Reload to check before creating another.`,
  timeZone: msg`Couldn’t save. Try again.`,
  sidebar: msg`Couldn’t save. Try again.`,
  whatsapp: msg`Couldn’t update WhatsApp. Reload to check it.`,
  sendCode: msg`The code may have been sent. Check WhatsApp before asking for another.`,
};

type Action = keyof typeof settingsActions;

/** Repeating these after a lost answer changes nothing more, so the form stays open to retry. */
const REPEATABLE = new Set<Action>([
  'member',
  'revokeInvite',
  'revokeKey',
  'rename',
  'timeZone',
  'sidebar',
]);
export type SettingsFailure = { error: unknown; action: Action };

function correction(failure: SettingsFailure): MessageDescriptor | undefined {
  const { error, action } = failure;
  if (!(error instanceof RetainerApiError)) return undefined;
  switch (error.code) {
    case 'invalid_phone':
      return msg`Enter a WhatsApp number with its country code.`;
    case 'invalid_code':
      return msg`That code is wrong or expired. Check it or ask for a new one.`;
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
        return msg`Couldn’t create the workspace. Check the name and template.`;
      if (action === 'invite') return msg`Check the email address and role.`;
      if (action === 'deleteWorkspace')
        return msg`Type the workspace's current name to confirm deletion.`;
      return undefined;
    default:
      return undefined;
  }
}

export function settingsFailureBlocked(failure: SettingsFailure | null) {
  if (!failure) return false;
  const { error, action } = failure;
  if (error instanceof RetainerApiError && [401, 403, 404].includes(error.status)) return true;
  if (action === 'sendCode' || correction(failure)) return false;
  const refused = error instanceof RetainerApiError && error.status < 500;
  return refused || !REPEATABLE.has(action);
}

export function settingsFailureMessage(i18n: I18n, failure: SettingsFailure) {
  const { error, action } = failure;
  if (error instanceof RetainerApiError) {
    if (error.status === 401) return i18n._(msg`Sign in to continue.`);
    if (error.status === 403)
      return i18n._(msg`You may no longer have access to do this. Reload to check.`);
    if (error.code === 'invalid_sidebar')
      return i18n._(msg`A selected list no longer exists. Reload the settings.`);
    if (error.status === 404) return i18n._(msg`This may have been removed. Reload to check.`);
    const message = correction(failure);
    if (message) return i18n._(message);
  }
  return i18n._(settingsActions[action]);
}

/** Keep errors and their action as data so language changes translate an open form. */
export function SettingsWriteError({ failure }: { failure: SettingsFailure | null }) {
  const { i18n } = useLingui();

  if (!failure) return null;
  const blocked = settingsFailureBlocked(failure);
  const needsRefresh =
    failure.error instanceof RetainerApiError && failure.error.code === 'not_a_member';
  return (
    <Notice error>
      <p>{settingsFailureMessage(i18n, failure)}</p>
      <AccountFailureDetails
        failure={{ error: failure.error, message: settingsActions[failure.action] }}
      />
      {blocked || needsRefresh ? (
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
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<SettingsFailure | null>(null);
  const blocked = settingsFailureBlocked(failure);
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
