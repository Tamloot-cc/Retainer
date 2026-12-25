import { RetainerApiError } from '@retainer/sdk';
import { expect, it } from 'vitest';
import { createUiI18n } from '../locales/i18n.js';
import { settingsFailureBlocked, settingsFailureMessage } from './settings-errors.js';

it('maps stable settings codes and guards uncertain writes across languages', () => {
  const i18n = createUiI18n('en');
  const error = new RetainerApiError(400, 'invalid_phone', 'private server detail');
  const failure = { error, action: 'sendCode' as const };
  expect(settingsFailureMessage(i18n, failure)).toBe(
    'Enter a WhatsApp number with its country code.',
  );
  expect(settingsFailureBlocked(failure)).toBe(false);
  const unknown = { error: new Error('credential detail'), action: 'createKey' as const };
  expect(settingsFailureBlocked(unknown)).toBe(true);
  i18n.activate('he');
  expect(settingsFailureMessage(i18n, failure)).toContain('קידומת מדינה');
  expect(settingsFailureMessage(i18n, unknown)).toContain('ייתכן שהמפתח נוצר');
  expect(
    settingsFailureMessage(i18n, {
      error: new RetainerApiError(409, 'limit_reached', 'secret', { kind: 'workspaces' }),
      action: 'createWorkspace',
    }),
  ).toContain('מגבלת סביבות העבודה');
});

it('allows a corrective role change after a definite refusal and distinguishes general rate limiting', () => {
  const i18n = createUiI18n('en');
  const rejected = {
    error: new RetainerApiError(409, 'last_owner', 'detail'),
    action: 'member' as const,
  };
  expect(settingsFailureBlocked(rejected)).toBe(false);
  expect(settingsFailureMessage(i18n, rejected)).toContain('Make someone else an owner first');
  expect(
    settingsFailureMessage(i18n, {
      error: new RetainerApiError(429, 'rate_limited', 'detail'),
      action: 'timeZone',
    }),
  ).toBe('Too many requests. Wait a moment and try again.');
  // A lost answer to a repeatable change leaves the form open; an uncertain creation locks it.
  const lost = new Error('offline');
  for (const action of [
    'rename',
    'member',
    'revokeKey',
    'revokeInvite',
    'timeZone',
    'sidebar',
  ] as const)
    expect(settingsFailureBlocked({ error: lost, action })).toBe(false);
  for (const action of ['createKey', 'invite', 'createWorkspace', 'deleteWorkspace'] as const)
    expect(settingsFailureBlocked({ error: lost, action })).toBe(true);
  expect(
    settingsFailureBlocked({
      error: new RetainerApiError(403, 'forbidden', 'detail'),
      action: 'rename',
    }),
  ).toBe(true);
  expect(
    settingsFailureBlocked({
      error: new RetainerApiError(422, 'invalid_sidebar', 'detail'),
      action: 'sidebar',
    }),
  ).toBe(true);
});
