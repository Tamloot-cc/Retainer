import { describe, expect, it } from 'vitest';
import { answersDigest, parseAnswers } from './answers.js';

const FORM = 'application/x-www-form-urlencoded';
const encode = (text: string) => new TextEncoder().encode(text);

async function multipart(form: FormData) {
  const response = new Response(form);
  return parseAnswers(
    new Uint8Array(await response.arrayBuffer()),
    response.headers.get('content-type') ?? undefined,
  );
}

describe('parseAnswers', () => {
  it('keeps order, repeats, empty values and Unicode in both encodings', async () => {
    const pairs = [
      ['topic', 'כאב גב & "sleep" = 100%+'],
      ['choice', 'a'],
      ['choice', 'b'],
      ['empty', ''],
      ['choice', 'a'],
      ['שם', '😀'],
    ] as const;
    const params = new URLSearchParams();
    const form = new FormData();
    for (const [name, value] of pairs) {
      params.append(name, value);
      form.append(name, value);
    }
    const expected = pairs.map(([name, value]) => ({ name, value }));
    const plain = await parseAnswers(encode(params.toString()), `${FORM}; charset=UTF-8`);
    const parts = await multipart(form);
    expect(plain).toEqual(expected);
    expect(parts).toEqual(expected);
    expect(answersDigest(plain)).toBe(answersDigest(parts));
    expect(answersDigest([...plain].reverse())).not.toBe(answersDigest(plain));
  });

  it.each([
    ['', FORM],
    ['&&', FORM],
    ['a=%ZZ', FORM],
    ['a=%FF', FORM],
    ['a=%00', FORM],
    ['{"a":1}', 'application/json'],
    ['a=1', undefined],
    ['--x\r\nbroken', 'multipart/form-data; boundary=x'],
    ['a=1', 'multipart/form-data'],
  ])('refuses %j as %s', async (body, type) => {
    await expect(parseAnswers(encode(body), type)).rejects.toMatchObject({ status: 400 });
  });

  it('refuses files, even an empty file control', async () => {
    // As browsers send an untouched file control; undici drops an empty filename.
    for (const filename of ['', 'scan.pdf']) {
      const body = [
        '--x',
        `Content-Disposition: form-data; name="scan"; filename="${filename}"`,
        'Content-Type: application/octet-stream',
        '',
        '',
        '--x--',
        '',
      ].join('\r\n');
      await expect(
        parseAnswers(encode(body), 'multipart/form-data; boundary=x'),
      ).rejects.toMatchObject({ code: 'files_not_supported' });
    }
  });

  it('refuses text that is not UTF-8 instead of altering it', async () => {
    const part = (value: number[]) =>
      Buffer.concat([
        encode('--x\r\nContent-Disposition: form-data; name="a"\r\n\r\n'),
        Uint8Array.from(value),
        encode('\r\n--x--\r\n'),
      ]);
    const type = 'multipart/form-data; boundary=x';
    await expect(parseAnswers(part([0xff]), type)).rejects.toMatchObject({ status: 400 });
    // The replacement character itself is ordinary text.
    expect(await parseAnswers(part([0xef, 0xbf, 0xbd]), type)).toEqual([
      { name: 'a', value: '\ufffd' },
    ]);
  });

  it('holds the field and size limits exactly', async () => {
    const fields = (count: number) => encode(Array(count).fill('a=1').join('&'));
    expect(await parseAnswers(fields(256), FORM)).toHaveLength(256);
    await expect(parseAnswers(fields(257), FORM)).rejects.toMatchObject({ status: 413 });
    const long = (bytes: number) => encode(`a=${'x'.repeat(bytes - 1)}`);
    expect(await parseAnswers(long(128 * 1024), FORM)).toHaveLength(1);
    await expect(parseAnswers(long(128 * 1024 + 1), FORM)).rejects.toMatchObject({ status: 413 });
  });
});
