import { updatePageSchema } from '@retainer/shared';
import { expect, it } from 'vitest';
import { applyEdits, sourcePart } from './document.js';
import { boundedData, projectValue, zonedTime } from './fields.js';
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

it('applies edits in order, each to exactly one place', () => {
  const edit = (oldText: string, newText: string) => ({ oldText, newText });
  expect(applyEdits('<p>a</p>', [edit('a', 'b'), edit('<p>b', '<p>$& $1')])).toBe('<p>$& $1</p>');
  expect(applyEdits('ab', [edit('a', '')])).toBe('b');
  for (const [text, reason] of [
    ['x', 'missing'],
    ['aa', 'repeated'],
  ] as const)
    expect(() => applyEdits('aaa', [edit('aaa', 'aaa'), edit(text, 'b')])).toThrow(
      expect.objectContaining({
        code: 'page_edit_failed',
        details: expect.objectContaining({ edit: 1, reason }),
      }),
    );
  const both = { revision: 1, html: 'x', edits: [edit('a', 'b')] };
  expect(updatePageSchema.safeParse(both).success).toBe(false);
});

it('cuts a source into parts that join back, and never inside a character', () => {
  const html = 'a😀b😀';
  const parts: string[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const part: ReturnType<typeof sourcePart> = sourcePart(html, offset, 2);
    expect(() => encodeURIComponent(part.html)).not.toThrow();
    parts.push(part.html);
    offset = part.nextOffset;
  }
  expect(parts.join('')).toBe(html);
  expect(sourcePart(html)).toEqual({ html, offset: 0, nextOffset: null, length: 6 });
});

it('bounds display data by its encoded size', () => {
  expect(() => boundedData({ a: 'x'.repeat(256 * 1024 - 8) })).not.toThrow();
  expect(() => boundedData({ a: 'x'.repeat(256 * 1024 - 7) })).toThrow('at most 262144');
  expect(() => boundedData({ a: { b: ['\0'] } })).toThrow('NUL');
});

it('accepts a handle only from its own link, exactly as minted', () => {
  const [ref, key] = [newSubmitRef(), newToken()];
  const raw = mintHandle(ref, key, 7);
  const handle = parseHandle(raw);
  if (!handle) throw new Error('unreadable handle');
  expect(handle).toMatchObject({ ref, version: 7 });
  expect(verifyHandle(handle, key)).toBe(true);
  expect(verifyHandle(handle, newToken())).toBe(false);
  expect(parseHandle(mintHandle(ref, key, 7))?.attempt).not.toBe(handle.attempt);
  expect(parseHandle(raw.slice(1))).toBeUndefined();
  // Another spelling of the same bytes would be a second identity for a retry.
  const twin = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_']
    .map((last) => raw.slice(0, -1) + last)
    .filter((other) => parseHandle(other) && other !== raw)
    .filter((other) => Buffer.from(other, 'base64url').equals(Buffer.from(raw, 'base64url')));
  expect(twin).toEqual([]);
});
