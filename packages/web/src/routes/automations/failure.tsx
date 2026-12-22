import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { RetainerApiError, RetainerNetworkError } from '@retainer/sdk';
import { readErrorMessage } from '../../api/read-errors.js';

export class PartialStopError extends Error {
  constructor(readonly remaining: number) {
    super('Some jobs could not be stopped');
  }
}

export function operationFailure(error: unknown) {
  if (error instanceof PartialStopError)
    return error.remaining === 1
      ? msg`1 job couldn’t be stopped. Try again.`
      : msg`${error.remaining} jobs couldn’t be stopped. Try again.`;
  if (error instanceof RetainerApiError) {
    if (error.status === 401) return msg`Sign in to continue.`;
    if (error.status === 403) return msg`You don’t have access to make this change.`;
    if ([404, 410].includes(error.status))
      return msg`This item is no longer available. Return to the list.`;
    if (error.code === 'cleanup_running')
      return msg`Retainer is finishing an earlier attempt. Try again in a moment.`;
    if (error.code === 'authorization_expired')
      return msg`The authorization expired. Open the connection and authorize it again.`;
    if (
      error.code === 'job_approval_changed' ||
      error.code === 'stale_plan' ||
      error.code === 'revision_conflict' ||
      error.status === 412
    )
      return msg`The item changed. Reload its current state and review the change again.`;
    if (error.code === 'invalid_dashboard')
      return msg`The dashboard could not be saved. Ask the agent to correct the draft.`;
    if (error.code === 'gmail_scope_invalid')
      return msg`Google must grant the Gmail permissions shown on the Composio consent screen. Authorize Gmail again and allow those permissions.`;
    if (error.code === 'address_unavailable')
      return msg`This email address isn’t available. Choose another name.`;
    if (error.code === 'address_permanent')
      return msg`This workspace already has an email address, and it can’t be changed.`;
    if (error.code === 'domain_not_configured')
      return msg`This server has no email domain set up. Ask its operator to set one.`;
    if (error.code === 'bindings_invalid')
      return msg`The extension destinations could not be applied. Review the destination choices and the records affected, then try again.`;
    if (error.code === 'invalid_settings')
      return msg`The extension settings are invalid. Review the required settings and try again.`;
    if ([400, 422].includes(error.status)) return msg`Check the entered values and try again.`;
    if (error.status === 409)
      return msg`The change conflicts with the current state. Reload the item and review the change again.`;
  }
  if (error instanceof RetainerNetworkError)
    return msg`The connection was interrupted. Check whether the change was applied before trying again.`;
  return msg`The change could not be confirmed. Check its current state before trying again.`;
}

export function OperationFailure({ error, read = false }: { error: unknown; read?: boolean }) {
  const { i18n } = useLingui();
  return i18n._(read && error instanceof Error ? readErrorMessage(error) : operationFailure(error));
}
