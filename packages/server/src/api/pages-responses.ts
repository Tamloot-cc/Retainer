import { createHash } from 'node:crypto';
import { AppError } from '../errors.js';
import { hostnameOf } from '../hostname.js';
import { MAINTENANCE_RETRY_SECONDS } from '../http/maintenance.js';

/**
 * What the public Pages host says besides an author's document. It loads no
 * database code: the maintenance function answers with it during migrations.
 */

type Language = 'en' | 'he';
export const TEXT = {
  en: {
    thanks: ['Thank you', 'Your answers were received. You can close this page.'],
    unavailable: [
      'This page is not available',
      'The link may have expired or been closed. Ask the person who sent it for a new one.',
    ],
    busy: ['This page cannot open right now', 'Wait a minute and open the link again.'],
    unsaved: 'Your answers were not saved',
    invalid:
      'Something in the form could not be accepted. Go back, check your answers and send again.',
    large: 'The answers are too long. Go back, shorten them and send again.',
    retry: 'Go back, wait a minute and send again. Sending the same answers twice is safe.',
    preview: ['Preview: nothing was saved', 'These are the answers the form would have sent.'],
    back: 'Go back',
  },
  he: {
    thanks: ['תודה', 'התשובות התקבלו. אפשר לסגור את הדף.'],
    unavailable: [
      'הדף אינו זמין',
      'ייתכן שתוקף הקישור פג או שהוא נסגר. בקשו קישור חדש ממי ששלח אותו.',
    ],
    busy: ['אי אפשר לפתוח את הדף כרגע', 'המתינו דקה ופתחו את הקישור שוב.'],
    unsaved: 'התשובות לא נשמרו',
    invalid: 'לא ניתן היה לקבל משהו בטופס. חזרו אחורה, בדקו את התשובות ושלחו שוב.',
    large: 'התשובות ארוכות מדי. חזרו אחורה, קצרו אותן ושלחו שוב.',
    retry: 'חזרו אחורה, המתינו דקה ושלחו שוב. אפשר לשלוח את אותן תשובות פעמיים בלי חשש.',
    preview: ['תצוגה מקדימה: דבר לא נשמר', 'אלה התשובות שהטופס היה שולח.'],
    back: 'חזרה',
  },
} as const;

export const languageOf = (request: Request): Language =>
  /^\s*(?:he|iw)\b/i.test(request.headers.get('accept-language') ?? '') ? 'he' : 'en';

export const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const STYLE =
  'body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:15vh auto;padding:0 1.25rem;color:#1c1c1c;background:#fff}h1{font-size:1.5rem;margin:0 0 .5rem}dt{font-weight:600;margin-top:.75rem}dd{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}button{font:inherit;margin-top:1rem;padding:.6rem 1.1rem;border:1px solid #999;border-radius:.5rem;background:#fff}';
const BACK =
  'document.querySelector("button").addEventListener("click",function(){history.back()})';
const hashOf = (source: string) =>
  `'sha256-${createHash('sha256').update(source).digest('base64')}'`;

/** Sent with everything on this host: no referrers, no indexing, no sniffing, no cookies. */
export const COMMON = {
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex, nofollow',
};
export const NO_STORE = { ...COMMON, 'cache-control': 'no-store' };
/** Only the submission endpoint: a sandboxed page's fetch has the origin `null`. */
export const OPEN_CORS = { 'access-control-allow-origin': '*' };

/** One of Retainer's own pages on this host. */
export function notice(
  request: Request,
  status: number,
  [title, text]: readonly [string, string],
  options: {
    back?: boolean;
    body?: string;
    frameAncestors?: string;
    headers?: Record<string, string>;
  } = {},
): Response {
  const language = languageOf(request);
  const html = `<!doctype html><html lang="${language}" dir="${language === 'he' ? 'rtl' : 'ltr'}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>${STYLE}</style><h1>${title}</h1><p>${text}</p>${options.body ?? ''}${options.back ? `<button type="button">${TEXT[language].back}</button><script>${BACK}</script>` : ''}</html>`;
  const headers = new Headers({
    ...NO_STORE,
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': `default-src 'none'; style-src ${hashOf(STYLE)}; script-src ${hashOf(BACK)}; base-uri 'none'; form-action 'none'; frame-ancestors ${options.frameAncestors ?? "'none'"}`,
  });
  for (const [name, value] of Object.entries(options.headers ?? {})) headers.set(name, value);
  return new Response(html, { status, headers });
}

/** A browser following a plain form asks for HTML; anything else reads JSON. */
export const isNative = (request: Request) => {
  const accept = request.headers.get('accept') ?? '';
  return accept.includes('text/html') && !accept.includes('application/json');
};

export const retryAfter = ({ details }: AppError): Record<string, string> =>
  typeof details?.retryAfterSeconds === 'number'
    ? { 'retry-after': String(details.retryAfterSeconds) }
    : {};

/** What the visitor should do about a refused submission. */
export const nextStep = (error: AppError): 'reopen' | 'retry' | 'change' =>
  error.code === 'page_unavailable'
    ? 'reopen'
    : error.status === 429 || error.status >= 500
      ? 'retry'
      : 'change';

/**
 * A refused submission. Never a redirect or a refresh, which would turn the
 * POST into a GET and lose the answers.
 */
export function submissionFailure(
  request: Request,
  error: AppError,
  frameAncestors?: string,
): Response {
  const step = nextStep(error);
  const headers: Record<string, string> = {
    ...OPEN_CORS,
    ...retryAfter(error),
    // Nothing was saved: Postgres refused the write, or the switch answered first.
    ...(error.code === 'maintenance' ? { 'x-retainer-maintenance': 'not-executed' } : {}),
  };
  if (!isNative(request))
    return Response.json(
      {
        error: {
          code: error.code,
          message: error.message,
          details: { ...error.details, next: step },
        },
      },
      { status: error.status, headers: { ...NO_STORE, ...headers } },
    );
  const text = TEXT[languageOf(request)];
  if (step === 'reopen')
    return notice(request, error.status, text.unavailable, {
      headers,
      frameAncestors,
    });
  const advice = step === 'retry' ? text.retry : error.status === 413 ? text.large : text.invalid;
  return notice(request, error.status, [text.unsaved, advice], {
    back: true,
    headers,
    frameAncestors,
  });
}

export const pagesMaintenance = () =>
  new AppError(
    503,
    'maintenance',
    'This service is updating. Send the same answers again shortly.',
    {
      retryAfterSeconds: MAINTENANCE_RETRY_SECONDS,
    },
  );

/** The paths that take answers: a link's own attempt, or a preview's. */
export const isSubmission = (method: string, path: string) =>
  method === 'POST' && /^\/(?:r|preview)\/[^/]+\/submit$/.test(path);

/** Only the Retainer app may frame a preview, and nothing may frame a link. */
export const framedBy = (path: string, appOrigin: string | undefined) =>
  path.startsWith('/preview/') ? appOrigin : undefined;

/** The host's answer to any request while its service is updating. */
export function pagesMaintenanceResponse(request: Request, appOrigin?: string): Response {
  const error = pagesMaintenance();
  const path = new URL(request.url).pathname;
  const frameAncestors = framedBy(path, appOrigin);
  if (isSubmission(request.method, path)) return submissionFailure(request, error, frameAncestors);
  return notice(request, error.status, TEXT[languageOf(request)].busy, {
    headers: { ...retryAfter(error), 'x-retainer-maintenance': 'not-executed' },
    frameAncestors,
  });
}

/**
 * Whether a request is for the Pages host. Only the name counts: cookies
 * ignore the port, and a name may end in a dot, so the app must never answer
 * on this name in any form.
 */
export function pagesHostMatcher(origin: string): (host: string) => boolean {
  const hostname = hostnameOf(origin);
  return (host) => {
    const url = `http://${host}`;
    return URL.canParse(url) && hostnameOf(url) === hostname;
  };
}
