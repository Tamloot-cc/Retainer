import { expect, it } from 'vitest';
import { createUiI18n } from '../locales/i18n.js';
import { accountFailureMessage, accountFailures, passkeyFailure } from './account-errors.js';

it('renders stable codes and safe, action-specific unknown outcomes in the active language', () => {
  const i18n = createUiI18n('en');
  const failure = {
    error: { status: 502, message: 'internal credential detail' },
    message: accountFailures.add,
  };
  expect(accountFailureMessage(i18n, true, failure)).toMatch(
    /check your passkeys before adding another/,
  );
  expect(accountFailureMessage(i18n, false, failure)).toBe('internal credential detail');
  i18n.activate('he');
  expect(accountFailureMessage(i18n, true, failure)).toMatch(/לפני הוספת מפתח נוסף/);
  expect(accountFailureMessage(i18n, true, { ...failure, error: { status: 401 } })).toMatch(
    /להתחבר/,
  );
  expect(
    accountFailureMessage(i18n, true, {
      ...failure,
      error: { code: 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY', cause: { name: 'NotAllowedError' } },
    }),
  ).toMatch(/אימות המכשיר בוטל/);
  expect(accountFailureMessage(i18n, true, { ...failure, error: { status: 404 } })).toMatch(
    /ייתכן שהפריט כבר הוסר/,
  );
});

it('allows another device attempt before a write, and requires a read after an uncertain write', () => {
  expect(
    passkeyFailure(
      { code: 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY', cause: { name: 'NotAllowedError' } },
      'remove',
      false,
    ).retryable,
  ).toBe(true);
  expect(passkeyFailure({ status: 502 }, 'remove', true).retryable).toBe(false);
  expect(passkeyFailure({ status: 403 }, 'remove', false).retryable).toBe(false);
});
