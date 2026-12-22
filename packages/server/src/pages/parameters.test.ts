import { pageParametersSchema } from '@retainer/shared';
import { expect, it } from 'vitest';
import { boundedData, projectValue, zonedTime } from './parameters.js';
import { mintHandle, newSubmitRef, newToken, parseHandle, verifyHandle } from './tokens.js';

it('shows each supported value the way a visitor reads it', () => {
  const show = (type: string, value: unknown, settings = {}) =>
    projectValue({ type: type as 'text', settings }, value, 'Asia/Jerusalem');
  expect(show('text', '<b>')).toBe('<b>');
  expect(show('number', 0)).toBe(0);
  expect(show('boolean', false)).toBe(false);
  expect(show('date', '2026-12-24')).toBe('2026-12-24');
  expect(show('date_time', '2026-12-24T08:00:00.000Z')).toBe(
    '2026-12-24 10:00 GMT+02:00 (Asia/Jerusalem)',
  );
  expect(show('select', 'won', { options: [{ value: 'won', label: 'Won' }] })).toBe('Won');
  expect(show('full_name', { first: 'Dana', last: '' })).toBe('Dana');
  expect(show('money', { amountMicros: 1_200_500_000, currency: 'USD' })).toBe('$1,200.50');
  expect(show('emails', { primary: 'a@x.test', additional: ['b@x.test'] })).toBe('a@x.test');
  expect(show('phones', { primary: { number: '+97250', countryCode: 'IL' } })).toBe('+97250');
  expect(show('emails', { primary: null, additional: [] })).toBeUndefined();
  expect(show('text', undefined)).toBeUndefined();
  expect(() => show('json', { a: 1 })).toThrow();
  expect(zonedTime('2026-07-01T22:30:00Z', 'Asia/Jerusalem')).toContain(
    '2026-07-02 01:30 GMT+03:00',
  );
});

it('refuses parameter lists that fill a name twice or name two recipients', () => {
  const record = { label: 'P', type: 'record', object: 'person' };
  const problems = (parameters: unknown[]) =>
    pageParametersSchema.safeParse(parameters).error?.issues.map((issue) => issue.message) ?? [];
  expect(
    problems([
      { ...record, key: 'a', fields: { name: 'name' }, recipient: true },
      { key: 'time', label: 'T', type: 'text' },
    ]),
  ).toEqual([]);
  expect(
    problems([
      { ...record, key: 'a', fields: { name: 'name' }, recipient: true },
      { ...record, key: 'b', fields: { name: 'title' }, recipient: true },
    ]),
  ).toHaveLength(2);
  expect(
    problems([
      { key: 'a', label: 'A', type: 'text' },
      { key: 'a', label: 'A', type: 'number' },
    ]),
  ).toHaveLength(2);
  expect(problems([{ key: '__proto__', label: 'A', type: 'text' }])).toHaveLength(1);
});

it('bounds display data by its encoded size', () => {
  expect(() => boundedData({ a: 'x'.repeat(32 * 1024 - 8) })).not.toThrow();
  expect(() => boundedData({ a: 'x'.repeat(32 * 1024 - 7) })).toThrow('at most 32768');
  expect(() => boundedData({ a: { b: ['\0'] } })).toThrow('NUL');
});

it('accepts a handle only from its own link, exactly as minted', () => {
  const [ref, key] = [newSubmitRef(), newToken()];
  const raw = mintHandle(ref, key);
  const handle = parseHandle(raw);
  if (!handle) throw new Error('unreadable handle');
  expect(handle.ref).toBe(ref);
  expect(verifyHandle(handle, key)).toBe(true);
  expect(verifyHandle(handle, newToken())).toBe(false);
  expect(parseHandle(mintHandle(ref, key))?.attempt).not.toBe(handle.attempt);
  expect(parseHandle(raw.slice(1))).toBeUndefined();
  // Another spelling of the same bytes would be a second identity for a retry.
  const twin = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_']
    .map((last) => raw.slice(0, -1) + last)
    .filter((other) => parseHandle(other) && other !== raw)
    .filter((other) => Buffer.from(other, 'base64url').equals(Buffer.from(raw, 'base64url')));
  expect(twin).toEqual([]);
});
