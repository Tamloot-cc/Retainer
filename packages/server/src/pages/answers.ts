import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { PAGE_LIMITS, type PageAnswer } from '@retainer/shared';
import { AppError, invalid } from '../errors.js';
import { unstorable } from './parameters.js';

const malformed = () => invalid('The form data could not be read.');

/** `application/x-www-form-urlencoded`, refusing bad escapes the lenient parser would keep. */
function urlEncoded(body: Uint8Array): PageAnswer[] {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    const decode = (part: string) => decodeURIComponent(part.replaceAll('+', ' '));
    return text
      .split('&')
      .filter(Boolean)
      .map((pair) => {
        const at = pair.indexOf('=');
        return at === -1
          ? { name: decode(pair), value: '' }
          : { name: decode(pair.slice(0, at)), value: decode(pair.slice(at + 1)) };
      });
  } catch {
    throw malformed();
  }
}

async function multipart(body: Uint8Array, contentType: string): Promise<PageAnswer[]> {
  let form: FormData;
  try {
    form = await new Response(Buffer.from(body), {
      headers: { 'content-type': contentType },
    }).formData();
  } catch {
    throw malformed();
  }
  const answers = [...form.entries()].map(([name, value]) => {
    if (typeof value !== 'string')
      throw new AppError(422, 'files_not_supported', 'This form cannot take files.');
    return { name, value };
  });
  // The parser replaces bytes that are not UTF-8, which would alter an answer.
  if (!isUtf8(body)) throw malformed();
  return answers;
}

/** The named answers of one form, in order, with repeated and empty values kept. */
export async function parseAnswers(
  body: Uint8Array,
  contentType: string | undefined,
): Promise<PageAnswer[]> {
  const type = contentType?.split(';')[0]?.trim().toLowerCase();
  let answers: PageAnswer[];
  if (type === 'application/x-www-form-urlencoded') answers = urlEncoded(body);
  else if (type === 'multipart/form-data') answers = await multipart(body, contentType ?? '');
  else throw invalid('Send a form: URL-encoded or multipart fields.');
  if (!answers.length) throw invalid('The form is empty.');
  if (answers.length > PAGE_LIMITS.answerFields)
    throw new AppError(413, 'answers_too_large', 'There are too many answers in this form.', {
      limit: PAGE_LIMITS.answerFields,
    });
  let bytes = 0;
  for (const { name, value } of answers)
    bytes += Buffer.byteLength(name) + Buffer.byteLength(value);
  if (bytes > PAGE_LIMITS.answerBytes) throw answersTooLarge();
  if (unstorable(answers)) throw malformed();
  return answers;
}

export const answersTooLarge = () =>
  new AppError(413, 'answers_too_large', 'The answers are too long. Shorten them and try again.', {
    limit: PAGE_LIMITS.answerBytes,
  });

/** The same for the same ordered pairs, however the browser encoded them. */
export const answersDigest = (answers: readonly PageAnswer[]) =>
  createHash('sha256')
    .update(JSON.stringify(answers.map(({ name, value }) => [name, value])))
    .digest('base64url');
