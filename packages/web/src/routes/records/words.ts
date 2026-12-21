import type { I18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { RetainerApiError } from '@retainer/sdk';
import { createUiI18n } from '../../locales/i18n.js';

/** Pure display helpers retain an English default for callers outside the UI. */
let english: I18n | undefined;
export function englishI18n() {
  english ??= createUiI18n('en');
  return english;
}

export function recordWriteFailure(error: unknown) {
  if (error instanceof RetainerApiError) {
    if (error.status === 401) return msg`Sign in to continue.`;
    if (error.status === 403) return msg`You don’t have access to make this change.`;
    if (error.status === 404 || error.code === 'record_deleted')
      return msg`The record is no longer available. Return to the list.`;
    if (error.code === 'unique_conflict')
      return msg`Another record already has this value. Choose a different value.`;
    if (error.status === 400 || error.status === 422)
      return msg`Some values need a change. Check the fields before saving.`;
    if (error.status === 409 || error.status === 412)
      return msg`The record has changed. Check the latest values before trying again.`;
  }
  return msg`The change could not be confirmed. Check the latest record before trying again.`;
}

const statusWords: Record<string, ReturnType<typeof msg>> = {
  active: msg`active`,
  pending: msg`pending`,
  pending_review: msg`Pending review`,
  ended: msg`Ended`,
  rejected: msg`rejected`,
  superseded: msg`superseded`,
  retracted: msg`retracted`,
  current: msg`current`,
  expired: msg`expired`,
  accepted: msg`accepted`,
  conflict: msg`conflict`,
};
export function recordStatus(status: string, i18n: I18n) {
  const word = statusWords[status];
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
      return msg`Enter valid phone numbers and country codes.`;
    case 'links':
      return msg`Enter valid HTTP or HTTPS addresses.`;
    case 'full_name':
      return msg`Enter a first or last name.`;
    case 'relation':
      return msg`Choose an available record.`;
    case 'files':
      return msg`Attach an available file.`;
    case 'text':
      return msg`Check the text and its length.`;
    default:
      return msg`Check the value and try again.`;
  }
}
