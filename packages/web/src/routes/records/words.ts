import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { RetainerApiError } from '@retainer/sdk';

export { englishI18n } from '../../locales/i18n.js';

/** Why a write failed. `fallback` names the action when the cause is unknown. */
export function recordWriteFailure(
  error: unknown,
  fallback: MessageDescriptor = msg`Couldn’t save. Try again.`,
) {
  if (error instanceof RetainerApiError) {
    if (error.status === 401) return msg`Sign in to continue.`;
    if (error.status === 403) return msg`You don’t have access to make this change.`;
    if (error.status === 404 || error.code === 'record_deleted')
      return msg`The record is no longer available. Return to the list.`;
    if (error.code === 'unique_conflict')
      return msg`Another record already has this value. Choose a different value.`;
    if (error.status === 400 || error.status === 422)
      return msg`Some values need a change. Check the fields.`;
    if (error.code === 'stale_update') return msg`This update changed. Reload to see the latest.`;
    if (error.status === 409 || error.status === 412)
      return msg`This changed since you opened it. Check the latest version and try again.`;
  }
  return fallback;
}

const statusWords: Record<string, ReturnType<typeof msg>> = {
  active: msg`active`,
  pending: msg`pending`,
  pending_review: msg`Pending review`,
  ended: msg`Ended`,
  rejected: msg`rejected`,
  superseded: msg`replaced`,
  retracted: msg`removed`,
  current: msg`current`,
  expired: msg`expired`,
  accepted: msg`accepted`,
  conflict: msg`conflict`,
};
/** The words the API uses, for Developer and Agent view. */
const apiStatusWords: typeof statusWords = {
  superseded: msg`superseded`,
  retracted: msg`retracted`,
};
export function recordStatus(status: string, i18n: I18n, developer = false) {
  const word = (developer ? apiStatusWords[status] : undefined) ?? statusWords[status];
  return word ? i18n._(word) : status;
}

/** A corrective hint for a rejected field value, based on its structured type. */
export function fieldValueHint(type: string) {
  switch (type) {
    case 'number':
      return msg`Enter a finite number.`;
    case 'date':
      return msg`Enter a valid calendar date.`;
    case 'date_time':
      return msg`Enter a valid date and time.`;
    case 'select':
    case 'multi_select':
      return msg`Choose one of the available options.`;
    case 'money':
      return msg`Enter a valid amount and currency.`;
    case 'emails':
      return msg`Enter valid email addresses.`;
    case 'phones':
      return msg`Enter valid phone numbers.`;
    case 'links':
      return msg`Enter valid HTTP or HTTPS addresses.`;
    case 'full_name':
      return msg`Enter a first or last name.`;
    case 'relation':
      return msg`Choose an available record.`;
    case 'member':
      return msg`Choose a member of this workspace.`;
    case 'files':
      return msg`Attach an available file.`;
    case 'text':
      return msg`Check the text and its length.`;
    default:
      return msg`Check the value and try again.`;
  }
}
