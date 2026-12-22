import {
  createPageLinkSchema,
  createPageSchema,
  type DeletedPage,
  type DeletedPageSubmission,
  PAGE_LIMITS,
  previewPageSchema,
  publishPageSchema,
  updatePageSchema,
} from '@retainer/shared';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { requireScope } from '../../auth/middleware.js';
import { idParam, limitParam, readBody, zodError } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import {
  createPage,
  createPageLink,
  deletePage,
  deletePageSubmission,
  getPage,
  getPageLink,
  getPageSubmission,
  listPageLinks,
  listPageSubmissions,
  listPages,
  type PagesHost,
  previewPage,
  publishPage,
  restorePage,
  restorePageSubmission,
  revokePageLink,
  unpublishPage,
  updatePage,
} from '../../pages/service.js';

/** JSON escapes can double a source's size on the way in. */
const SOURCE_BYTES = PAGE_LIMITS.htmlBytes * 2 + 64 * 1024;
const INPUT_BYTES = 256 * 1024;

const flag = z.enum(['true', 'false']).transform((value) => value === 'true');
const number = z
  .string()
  .regex(/^[1-9]\d{0,8}$/)
  .transform(Number);
const listQuery = { cursor: z.string().max(500).optional(), limit: z.string().optional() };
const pagesQuery = z.strictObject({ ...listQuery, deleted: flag.default(false) });
const pageQuery = z
  .strictObject({ include: z.literal('source').optional(), version: number.optional() })
  .refine((query) => query.version === undefined || query.include, {
    message: 'version selects a source; add include=source',
  });
const linksQuery = z.strictObject(listQuery);
const linkQuery = z.strictObject({ include: z.literal('url').optional() });
const submissionsQuery = z.strictObject({
  ...listQuery,
  page: z.uuid().optional(),
  version: number.optional(),
  link: z.uuid().optional(),
  record: z.uuid().optional(),
  deleted: flag.default(false),
});

/** A misspelled filter is refused, never ignored: ignoring it would widen the list. */
function query<T extends z.ZodType>(c: Context, schema: T): z.infer<T> {
  const parsed = schema.safeParse(c.req.query());
  if (!parsed.success) throw zodError(parsed.error);
  return parsed.data;
}

const pageSize = (c: Context) => limitParam(c, 50, 100);
const key = (c: Context) => c.req.header('idempotency-key');

/** The service leaves the wording to each client, since each has its own call. */
const undo = (path: string, { id, restoreBy }: { id: string; restoreBy: string }) =>
  `POST /v1/${path}/${id}/restore before ${restoreBy}`;

/** Pages' management routes under /v1 (docs/specs/pages.md §8). */
export function pageRoutes(app: Hono<AppEnv>, host: PagesHost) {
  const read = requireScope('read');
  const write = requireScope('write');

  app.get('/pages', read, async (c) => {
    const { deleted, cursor } = query(c, pagesQuery);
    return c.json(await listPages(host, c.get('caller'), { deleted, cursor, limit: pageSize(c) }));
  });
  app.post('/pages', write, async (c) =>
    c.json(
      await createPage(
        host,
        c.get('caller'),
        await readBody(c, createPageSchema, SOURCE_BYTES),
        key(c),
      ),
      201,
    ),
  );
  app.get('/pages/:id', read, async (c) => {
    const { include, version } = query(c, pageQuery);
    return c.json(await getPage(host, c.get('caller'), idParam(c), { source: !!include, version }));
  });
  app.patch('/pages/:id', write, async (c) =>
    c.json(
      await updatePage(
        host,
        c.get('caller'),
        idParam(c),
        await readBody(c, updatePageSchema, SOURCE_BYTES),
      ),
    ),
  );
  app.delete('/pages/:id', write, async (c) => {
    const deleted = await deletePage(host, c.get('caller'), idParam(c));
    return c.json({ ...deleted, undo: undo('pages', deleted) } satisfies DeletedPage);
  });
  app.post('/pages/:id/restore', write, async (c) =>
    c.json(await restorePage(host, c.get('caller'), idParam(c))),
  );
  app.post('/pages/:id/preview', write, async (c) =>
    c.json(
      await previewPage(
        host,
        c.get('caller'),
        idParam(c),
        await readBody(c, previewPageSchema, INPUT_BYTES),
      ),
      201,
    ),
  );
  app.post('/pages/:id/publish', write, async (c) => {
    const { revision } = await readBody(c, publishPageSchema, INPUT_BYTES);
    return c.json(await publishPage(host, c.get('caller'), idParam(c), revision));
  });
  app.post('/pages/:id/unpublish', write, async (c) =>
    c.json(await unpublishPage(host, c.get('caller'), idParam(c))),
  );

  app.get('/pages/:id/links', read, async (c) => {
    const { cursor } = query(c, linksQuery);
    return c.json(
      await listPageLinks(host, c.get('caller'), idParam(c), { cursor, limit: pageSize(c) }),
    );
  });
  app.post('/pages/:id/links', write, async (c) =>
    c.json(
      await createPageLink(
        host,
        c.get('caller'),
        idParam(c),
        await readBody(c, createPageLinkSchema, INPUT_BYTES),
        key(c),
      ),
      201,
    ),
  );
  // `include=url` reveals the visitor's address, which the service limits to writers.
  app.get('/page-links/:id', read, async (c) => {
    const { include } = query(c, linkQuery);
    return c.json(await getPageLink(host, c.get('caller'), idParam(c), { reveal: !!include }));
  });
  app.post('/page-links/:id/revoke', write, async (c) =>
    c.json(await revokePageLink(host, c.get('caller'), idParam(c))),
  );

  app.get('/page-submissions', read, async (c) => {
    const { cursor, limit: _limit, ...filters } = query(c, submissionsQuery);
    return c.json(
      await listPageSubmissions(host, c.get('caller'), filters, { cursor, limit: pageSize(c) }),
    );
  });
  app.get('/page-submissions/:id', read, async (c) =>
    c.json(await getPageSubmission(host, c.get('caller'), idParam(c))),
  );
  app.delete('/page-submissions/:id', write, async (c) => {
    const deleted = await deletePageSubmission(host, c.get('caller'), idParam(c));
    return c.json({
      ...deleted,
      undo: undo('page-submissions', deleted),
    } satisfies DeletedPageSubmission);
  });
  app.post('/page-submissions/:id/restore', write, async (c) =>
    c.json(await restorePageSubmission(host, c.get('caller'), idParam(c))),
  );
}
