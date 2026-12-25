import { msg } from '@lingui/core/macro';
import { RetainerApiError } from '@retainer/sdk';
import { expect, it } from 'vitest';
import { createUiI18n } from '../../locales/i18n.js';
import { recordStatus, recordWriteFailure } from './words.js';

const i18n = createUiI18n('en');
const words = (error: unknown) =>
  i18n._(recordWriteFailure(error, msg`Couldn’t merge. Try again.`));

it('offers a retry only when the cause is unknown', () => {
  expect(words(new Error('offline'))).toBe('Couldn’t merge. Try again.');
  expect(i18n._(recordWriteFailure(new Error('offline')))).toBe('Couldn’t save. Try again.');
  expect(words(new RetainerApiError(403, 'forbidden', 'detail'))).not.toMatch(/again/);
  // The same update can never be reverted by asking again: its contents changed.
  expect(words(new RetainerApiError(409, 'stale_update', 'detail'))).toBe(
    'This update changed. Reload to see the latest.',
  );
});

it('keeps the API status words for Developer view', () => {
  expect(recordStatus('retracted', i18n)).toBe('removed');
  expect(recordStatus('superseded', i18n)).toBe('replaced');
  expect(recordStatus('retracted', i18n, true)).toBe('retracted');
  expect(recordStatus('superseded', i18n, true)).toBe('superseded');
});
