import {
  createPageSchema,
  type DeletedPage,
  type DeletedPageSubmission,
  PAGE_LIMITS,
  pageVersionSchema,
  previewPageSchema,
  publishPageSchema,
  sharePageSchema,
  updatePageSchema,
} from '@retainer/shared';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { requireScope } from '../../auth/middleware.js';
import { idParam, limitParam, queryFlag, readBody, readQuery } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import {
  createPage,
  deletePage,
  deletePageSubmission,
  downloadPageFile,
  getPage,
  getPageSubmission,
  listPageLinks,
  listPageSubmissions,
  listPages,
  type PagesHost,
  previewPage,
  publishPage,
  restorePage,
  restorePageSubmission,
  sharePage,
  stopPageLink,
  unpublishPage,
  updatePage,
  usePageVersion,
} from '../../pages/service.js';

/** JSON escapes can double a source's size on the way in. */
const SOURCE_BYTES = PAGE_LIMITS.htmlBytes * 2 + 64 * 1024;
const INPUT_BYTES = 256 * 1024;

const number = z
  .string()
  .regex(/^[1-9]\d{0,8}$/)
  .transform(Number);
const listQuery = { cursor: z.string().max(500).optional(), limit: z.string().optional() };
const pagesQuery = z.strictObject({
  ...listQuery,
  deleted: queryFlag.default(false),
  record: z.uuid().optional(),
});
const pageQuery = z
  .strictObject({
    include: z.literal('source').optional(),
    version: number.optional(),
    offset: z
      .string()
      .regex(/^\d{1,9}$/)
      .transform(Number)
      .optional(),
    length: number.optional(),
  })
  .refine(
    (query) =>
      query.include ||
      (query.version === undefined && query.offset === undefined && query.length === undefined),
    { message: 'version, offset and length select a source; add include=source' },
  );
const fileQuery = z.strictObject({ version: number.optional() });
const linksQuery = z.strictObject({ ...listQuery, query: z.string().max(200).optional() });
const submissionsQuery = z.strictObject({
  ...listQuery,
  page: z.uuid().optional(),
  version: number.optional(),
  link: z.uuid().optional(),
  record: z.uuid().optional(),
  deleted: queryFlag.default(false),
});

const pageSize = (c: Context) => limitParam(c, 50, 100);
const key = (c: Context) => c.req.header('idempotency-key');

/** The service leaves the wording to each client, since each has its own call. */
const undo = (path: string, { id, restoreBy }: { id: string; restoreBy: string }) =>
  `POST /v1/${path}/${id}/restore before ${restoreBy}`;

/** Pages' management routes under /v1 (docs/specs/pages-agent-first.md §6). */
export function pageRoutes(app: Hono<AppEnv>, host: PagesHost) {
  const read = requireScope('read');
  const write = requireScope('write');

  app.get('/pages', read, async (c) => {
    const { deleted, record, cursor } = readQuery(c, pagesQuery);
    return c.json(
      await listPages(host, c.get('caller'), { deleted, record, cursor, limit: pageSize(c) }),
    );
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
  app.get('/pages/:id/files/:name', read, async (c) => {
    const { version } = readQuery(c, fileQuery);
    return c.json(
      await downloadPageFile(host, c.get('caller'), idParam(c), c.req.param('name'), version),
    );
  });
  app.get('/pages/:id', read, async (c) => {
    const { include, version, offset, length } = readQuery(c, pageQuery);
    return c.json(
      await getPage(host, c.get('caller'), idParam(c), {
        source: !!include,
        version,
        offset,
        limit: length,
      }),
    );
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
  // A preview only copies what its reader can already see, for 15 minutes.
  app.post('/pages/:id/preview', read, async (c) =>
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
  app.post('/pages/:id/use-version', write, async (c) => {
    const { version } = await readBody(c, pageVersionSchema, INPUT_BYTES);
    return c.json(await usePageVersion(host, c.get('caller'), idParam(c), version));
  });
  app.post('/pages/:id/share', write, async (c) =>
    c.json(
      await sharePage(
        host,
        c.get('caller'),
        idParam(c),
        await readBody(c, sharePageSchema, INPUT_BYTES),
      ),
    ),
  );
  app.post('/pages/:id/unpublish', write, async (c) =>
    c.json(await unpublishPage(host, c.get('caller'), idParam(c))),
  );

  app.get('/pages/:id/links', read, async (c) => {
    const { query, cursor } = readQuery(c, linksQuery);
    return c.json(
      await listPageLinks(host, c.get('caller'), idParam(c), {
        query,
        cursor,
        limit: pageSize(c),
      }),
    );
  });
  app.post('/page-links/:id/stop', write, async (c) =>
    c.json(await stopPageLink(host, c.get('caller'), idParam(c))),
  );

  app.get('/page-submissions', read, async (c) => {
    const { cursor, limit: _limit, ...filters } = readQuery(c, submissionsQuery);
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
