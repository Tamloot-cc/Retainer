import { PAGE_LIMITS, type PageAnswer, type PageReceipt, readCapped } from '@retainer/shared';
import { type Context, Hono } from 'hono';
import type { Sql } from '../db/client.js';
import { isWriterAdmissionDenied } from '../db/writer-lease.js';
import { AppError } from '../errors.js';
import type { FileStorage } from '../file-storage/contract.js';
import { MAINTENANCE_RETRY_SECONDS, readOnlyViolation } from '../http/maintenance.js';
import { log } from '../log.js';
import { answersTooLarge } from '../pages/answers.js';
import {
  openPage,
  openPageFile,
  openPreview,
  openPreviewFile,
  pageUnavailable,
  parseAnswers,
  requirePreview,
  submitAnswers,
} from '../pages/service.js';
import { IngressLimiter } from '../webhooks/limiter.js';
import {
  COMMON,
  escapeHtml,
  framedBy,
  isNative,
  isSubmission,
  languageOf,
  NO_STORE,
  nextStep,
  notice,
  OPEN_CORS,
  pagesHostMatcher,
  pagesMaintenance,
  retryAfter,
  submissionFailure,
  TEXT,
} from './pages-responses.js';

/** Requests one address may make a minute, before any database access. */
const REQUESTS_PER_ADDRESS = 300;

type PagesAppOptions = {
  /** A pool connected as the runtime role. */
  sql: Sql;
  /** RETAINER_PAGES_ORIGIN: the only origin these routes are served from. */
  origin: string;
  /** The Retainer app's origin, the only one that may frame a preview. */
  appOrigin?: string | undefined;
  /** Where files beside a page are kept. */
  storage?: FileStorage | undefined;
  /** The visitor's address, never read from a header a client can set. */
  clientIp?: (c: Context) => string | undefined;
};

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
  const { sql, origin, storage } = options;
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
    // The page's own files, served under its own attempt and nothing else.
    const own = `${origin}${page.base}`;
    return new Response(page.html, {
      headers: {
        ...COMMON,
        // A new visit always asks the server; Back may still show the filled form.
        'cache-control': 'private, no-cache',
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': [
          'sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox',
          "default-src 'none'",
          `script-src 'unsafe-inline' ${own}`,
          `style-src 'unsafe-inline' ${own}`,
          `img-src data: blob: ${own}`,
          `font-src data: ${own}`,
          'media-src data: blob:',
          `connect-src ${submit}`,
          `form-action ${submit} ${origin}/thanks`,
          `base-uri ${own}`,
          `frame-ancestors ${frameAncestors}`,
        ].join('; '),
      },
    });
  };

  /** A file beside a page. Opened by itself, an SVG can run nothing. */
  const fileResponse = ({ type, body }: { type: string; body: ReadableStream<Uint8Array> }) =>
    new Response(body, {
      headers: {
        ...COMMON,
        // A sandboxed page has the origin `null`, and fonts and modules need CORS.
        ...OPEN_CORS,
        'cache-control': 'private, max-age=300',
        'content-type': /^text\/|svg/.test(type) ? `${type}; charset=utf-8` : type,
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      },
    });

  const readAnswers = async (request: Request): Promise<PageAnswer[]> => {
    const body = await readCapped(request.body, PAGE_LIMITS.requestBytes);
    if (!body) throw answersTooLarge();
    return parseAnswers(body, request.headers.get('content-type') ?? undefined);
  };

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
    const frameAncestors = framedBy(c.req.path, options.appOrigin);
    if (isSubmission(c.req.method, c.req.path))
      return submissionFailure(raw, error, frameAncestors);
    const text = TEXT[languageOf(raw)];
    return notice(raw, error.status, nextStep(error) === 'retry' ? text.busy : text.unavailable, {
      headers: retryAfter(error),
      frameAncestors,
    });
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
  app.get('/r/:handle/:name', async (c) =>
    fileResponse(await openPageFile(sql, storage, c.req.param('handle'), c.req.param('name'))),
  );
  app.get('/preview/:token/:name', async (c) =>
    fileResponse(await openPreviewFile(sql, storage, c.req.param('token'), c.req.param('name'))),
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

export type Handler = (
  request: Request,
  // biome-ignore lint/suspicious/noExplicitAny: each server passes its own bindings.
  env?: any,
) => Response | Promise<Response>;

/**
 * Wraps a server's own handler with the Pages host, when one is configured:
 * that name gets only Pages, and every other one only the app.
 * `serves` is off in a process with no API pool: it then answers 404 there,
 * and still never serves the app on that name.
 */
export function withPagesHost(
  app: Handler,
  options: Omit<PagesAppOptions, 'origin' | 'sql'> & {
    origin: string | undefined;
    sql: Sql | undefined;
  },
): Handler {
  const { origin, sql, ...rest } = options;
  if (!origin) return app;
  const pages: Handler = sql
    ? createPagesApp({ ...rest, origin, sql }).fetch
    : () => new Response('Not found', { status: 404 });
  // The host comes from the request itself, never from a forwarded header.
  const isPages = pagesHostMatcher(origin);
  return (request, env) => (isPages(new URL(request.url).host) ? pages : app)(request, env);
}
