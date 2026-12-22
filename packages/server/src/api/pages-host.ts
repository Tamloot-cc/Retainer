import { createHash } from 'node:crypto';
import { PAGE_LIMITS, type PageAnswer, type PageReceipt } from '@retainer/shared';
import { type Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Sql } from '../db/client.js';
import { isWriterAdmissionDenied } from '../db/writer-lease.js';
import { AppError } from '../errors.js';
import { MAINTENANCE_RETRY_SECONDS, readOnlyViolation } from '../http/maintenance.js';
import { readCapped } from '../http/request.js';
import { errorBody } from '../http/response.js';
import { log } from '../log.js';
import { answersTooLarge, parseAnswers } from '../pages/answers.js';
import {
  openPage,
  openPreview,
  pageUnavailable,
  requirePreview,
  submitAnswers,
} from '../pages/intake.js';
import { IngressLimiter } from '../webhooks/limiter.js';

/** Requests one address may make a minute, before any database access. */
const REQUESTS_PER_ADDRESS = 300;

export type PagesAppOptions = {
  /** A pool connected as the runtime role. */
  sql: Sql;
  /** RETAINER_PAGES_ORIGIN: the only origin these routes are served from. */
  origin: string;
  /** The Retainer app's origin, the only one that may frame a preview. */
  appOrigin?: string | undefined;
  /** The visitor's address, never read from a header a client can set. */
  clientIp?: (c: Context) => string | undefined;
};

type Language = 'en' | 'he';
const TEXT = {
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

const languageOf = (request: Request): Language =>
  /^\s*(?:he|iw)\b/i.test(request.headers.get('accept-language') ?? '') ? 'he' : 'en';

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const STYLE =
  'body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:15vh auto;padding:0 1.25rem;color:#1c1c1c;background:#fff}h1{font-size:1.5rem;margin:0 0 .5rem}dt{font-weight:600;margin-top:.75rem}dd{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}button{font:inherit;margin-top:1rem;padding:.6rem 1.1rem;border:1px solid #999;border-radius:.5rem;background:#fff}';
const BACK =
  'document.querySelector("button").addEventListener("click",function(){history.back()})';
const hashOf = (source: string) =>
  `'sha256-${createHash('sha256').update(source).digest('base64')}'`;

/** Sent with everything on this host: no referrers, no indexing, no sniffing, no cookies. */
const COMMON = {
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex, nofollow',
};
const NO_STORE = { ...COMMON, 'cache-control': 'no-store' };
/** Only the submission endpoint: a sandboxed page's fetch has the origin `null`. */
const OPEN_CORS = { 'access-control-allow-origin': '*' };

/** One of Retainer's own pages on this host. */
function notice(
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
const isNative = (request: Request) => {
  const accept = request.headers.get('accept') ?? '';
  return accept.includes('text/html') && !accept.includes('application/json');
};

/** What the visitor should do about a refused submission. */
const nextStep = (error: AppError): 'reopen' | 'retry' | 'change' =>
  error.code === 'page_unavailable'
    ? 'reopen'
    : error.status === 429 || error.status >= 500
      ? 'retry'
      : 'change';

/**
 * A refused submission. Never a redirect or a refresh, which would turn the
 * POST into a GET and lose the answers. PR 2's maintenance switch uses it too.
 */
export function submissionFailure(
  request: Request,
  error: AppError,
  frameAncestors?: string,
): Response {
  const step = nextStep(error);
  const seconds = error.details?.retryAfterSeconds;
  const headers: Record<string, string> = {
    ...OPEN_CORS,
    ...(typeof seconds === 'number' ? { 'retry-after': String(seconds) } : {}),
    // Nothing was saved: Postgres refused the write, or the switch answered first.
    ...(error.code === 'maintenance' ? { 'x-retainer-maintenance': 'not-executed' } : {}),
  };
  if (!isNative(request))
    return Response.json(
      errorBody(
        new AppError(error.status, error.code, error.message, { ...error.details, next: step }),
      ),
      { status: error.status, headers: { ...NO_STORE, ...headers } },
    );
  const text = TEXT[languageOf(request)];
  if (step === 'reopen')
    return notice(request, error.status, text.unavailable, {
      headers,
      ...(frameAncestors ? { frameAncestors } : {}),
    });
  const advice = step === 'retry' ? text.retry : error.status === 413 ? text.large : text.invalid;
  return notice(request, error.status, [text.unsaved, advice], {
    back: true,
    headers,
    ...(frameAncestors ? { frameAncestors } : {}),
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

/** An unknown error, logged without the request: its path and query parameters hold capabilities. */
function safeError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (isWriterAdmissionDenied(error) || readOnlyViolation(error)) return pagesMaintenance();
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  log.error(`Pages request failed: ${String(name)} ${String(code ?? '')}`.trim());
  return new AppError(500, 'internal', 'Something went wrong. Try again shortly.', {
    retryAfterSeconds: MAINTENANCE_RETRY_SECONDS,
  });
}

/**
 * The public Pages host (docs/specs/pages.md §§6, 9): it opens links and
 * previews and takes answers, with no session, no workspace API and no app.
 */
export function createPagesApp(options: PagesAppOptions) {
  const { sql, origin } = options;
  const limiter = new IngressLimiter(REQUESTS_PER_ADDRESS);
  const app = new Hono();
  const previewFrame = options.appOrigin ?? "'none'";

  /**
   * The author's document. Its sandbox gives it an origin of its own, away
   * from other links and stored data, and it may send answers only to its own
   * attempt. The path in each source is exact: another handle is refused.
   */
  const documentResponse = (page: { html: string; base: string }, frameAncestors: string) => {
    const submit = `${origin}${page.base}submit`;
    return new Response(page.html, {
      headers: {
        ...COMMON,
        // A new visit always asks the server; Back may still show the filled form.
        'cache-control': 'private, no-cache',
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': [
          'sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox',
          "default-src 'none'",
          "script-src 'unsafe-inline'",
          "style-src 'unsafe-inline'",
          'img-src data: blob:',
          'font-src data:',
          'media-src data: blob:',
          `connect-src ${submit}`,
          `form-action ${submit} ${origin}/thanks`,
          `base-uri ${origin}${page.base}`,
          `frame-ancestors ${frameAncestors}`,
        ].join('; '),
      },
    });
  };

  const readAnswers = async (request: Request): Promise<PageAnswer[]> => {
    const body = await readCapped(request.body, PAGE_LIMITS.requestBytes);
    if (!body) throw answersTooLarge();
    return parseAnswers(body, request.headers.get('content-type') ?? undefined);
  };

  const isSubmission = (c: Context) =>
    c.req.method === 'POST' && /^\/(?:r|preview)\/[^/]+\/submit$/.test(c.req.path);

  app.use('*', async (c, next) => {
    const address = options.clientIp?.(c);
    if (address) {
      const admitted = limiter.admit(address);
      limiter.settle(address, false);
      if (!admitted)
        throw new AppError(429, 'rate_limited', 'Too many requests. Wait a minute.', {
          retryAfterSeconds: 60,
        });
    }
    await next();
  });

  app.onError((thrown, c) => {
    const error = safeError(thrown);
    const { raw } = c.req;
    if (isSubmission(c))
      return submissionFailure(
        raw,
        error,
        c.req.path.startsWith('/preview/') ? previewFrame : undefined,
      );
    const text = TEXT[languageOf(raw)];
    const seconds = error.details?.retryAfterSeconds;
    return notice(
      raw,
      error.status as ContentfulStatusCode,
      nextStep(error) === 'retry' ? text.busy : text.unavailable,
      {
        ...(typeof seconds === 'number' ? { headers: { 'retry-after': String(seconds) } } : {}),
        ...(c.req.path.startsWith('/preview/') ? { frameAncestors: previewFrame } : {}),
      },
    );
  });
  app.notFound(() => {
    throw pageUnavailable();
  });

  app.get('/p/:token', async (c) =>
    documentResponse(await openPage(sql, c.req.param('token')), "'none'"),
  );
  app.get('/preview/:token', async (c) =>
    documentResponse(await openPreview(sql, c.req.param('token')), previewFrame),
  );
  app.get('/thanks', (c) => notice(c.req.raw, 200, TEXT[languageOf(c.req.raw)].thanks));

  app.post('/r/:handle/submit', async (c) => {
    const receipt = await submitAnswers(sql, c.req.param('handle'), await readAnswers(c.req.raw));
    if (isNative(c.req.raw))
      return new Response(null, {
        status: 303,
        headers: { ...NO_STORE, ...OPEN_CORS, location: `${origin}/thanks` },
      });
    return Response.json({ ok: true, receipt } satisfies PageReceipt, {
      headers: { ...NO_STORE, ...OPEN_CORS },
    });
  });
  app.post('/preview/:handle/submit', async (c) => {
    const answers = await readAnswers(c.req.raw);
    await requirePreview(sql, c.req.param('handle'));
    if (!isNative(c.req.raw))
      return Response.json(
        {
          ok: true,
          receipt: 'preview',
          preview: { saved: false, answers },
        } satisfies PageReceipt,
        { headers: { ...NO_STORE, ...OPEN_CORS } },
      );
    const list = answers
      .map(({ name, value }) => `<dt>${escapeHtml(name)}</dt><dd>${escapeHtml(value)}</dd>`)
      .join('');
    return notice(c.req.raw, 200, TEXT[languageOf(c.req.raw)].preview, {
      back: true,
      body: `<dl dir="auto">${list}</dl>`,
      frameAncestors: previewFrame,
      headers: OPEN_CORS,
    });
  });
  return app;
}

type Handler = (request: Request, env?: Record<string, unknown>) => Response | Promise<Response>;

/**
 * Serves two hosts from one listener: the Pages origin gets only `pages`, and
 * every other host only `app`, which knows no Pages route. The host comes from
 * the request itself, never from a forwarded header.
 */
export function separateHosts(origin: string, pages: Handler, app: Handler): Handler {
  const { host } = new URL(origin);
  return (request, env) => (new URL(request.url).host === host ? pages : app)(request, env);
}
