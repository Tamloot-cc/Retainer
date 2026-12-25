import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import { readErrorMessage } from '../../api/read-errors.js';

export class PartialStopError extends Error {
  constructor(readonly remaining: number) {
    super('Some jobs could not be stopped');
  }
}

export function operationFailure(error: unknown) {
  if (error instanceof PartialStopError)
    return error.remaining === 1
      ? msg`One couldn’t be stopped. Try again.`
      : msg`${error.remaining} couldn’t be stopped. Try again.`;
  if (error instanceof RetainerApiError) {
    if (error.status === 401) return msg`Sign in to continue.`;
    if (error.status === 403) return msg`You don’t have access to make this change.`;
    if ([404, 410].includes(error.status))
      return msg`This item is no longer available. Return to the list.`;
    if (error.code === 'cleanup_running')
      return msg`Retainer is finishing an earlier attempt. Try again in a moment.`;
    if (error.code === 'authorization_expired')
      return msg`This connection expired. Connect it again.`;
    if (error.code === 'invalid_dashboard')
      return msg`Couldn’t save the dashboard. Ask the agent to fix the draft.`;
    if (error.code === 'gmail_scope_invalid')
      return msg`Gmail needs more access. Connect again and allow access to all your email.`;
    if (error.code === 'address_unavailable')
      return msg`This email address isn’t available. Choose another name.`;
    if (error.code === 'address_permanent')
      return msg`This workspace already has an email address, and it can’t be changed.`;
    if (error.code === 'domain_not_configured')
      return msg`Email isn’t set up yet. Ask whoever runs Retainer for you.`;
    if (error.code === 'bindings_invalid')
      return msg`Couldn’t save the destinations. Check your choices and the records affected.`;
    if (error.code === 'invalid_settings')
      return msg`Some settings aren’t valid. Check them and try again.`;
    if ([400, 422].includes(error.status)) return msg`Check the entered values and try again.`;
    if (error.code === 'job_approval_changed' || [409, 412].includes(error.status))
      return msg`This changed. Reload and check it again.`;
  }
  return msg`Couldn’t confirm that worked. Check before trying again.`;
}

export function OperationFailure({ error, read = false }: { error: unknown; read?: boolean }) {
  const { i18n } = useLingui();
  return i18n._(read && error instanceof Error ? readErrorMessage(error) : operationFailure(error));
}
