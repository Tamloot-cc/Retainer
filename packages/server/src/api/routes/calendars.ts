import {
  calendarCopiesSchema,
  calendarObservationSchema,
  calendarRestQuerySchema,
  calendarScanSchema,
  calendarSourceChoicesSchema,
  calendarSourcesReportSchema,
  calendarTokenSchema,
} from '@retainer/shared';
import type { Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { WORKSPACE_HEADER } from '../../auth/account-session.js';
import { bearerToken, requireScope } from '../../auth/middleware.js';
import { recordCalendar } from '../../calendars/attachments.js';
import { CalendarProvider } from '../../calendars/provider.js';
import { queryCalendar } from '../../calendars/read.js';
import { memberSources, saveSources } from '../../calendars/sources.js';
import type { Sql } from '../../db/client.js';
import { AppError } from '../../errors.js';
import { isRunToken, type RunTokens } from '../../extension-runtime/tokens.js';
import type { ExtensionCatalog } from '../../extensions/catalog.js';
import { idParam, limitParam, readBody } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import { findLiveRecord } from '../../records/read.js';
import { withRead } from '../../records/service.js';

const memberSchema = z.strictObject({
  account: z.string().min(1).max(1024),
  email: z.email().max(320),
  timeZone: z.string().max(100).optional(),
  syncInterval: z.number().int().min(60).max(86400),
});
const resourceSchema = z.strictObject({
  key: z.string().min(1).max(1024),
  name: z.string().trim().min(1).max(500),
  record: z.uuid().optional(),
  timeZone: z.string().max(100).optional(),
  syncInterval: memberSchema.shape.syncInterval.optional(),
});
const fencedCopyError = z.object({
  error: z.object({ code: z.enum(['stale_lease', 'job_authority_lost']) }),
});

/** A retained Calendar runner must finish its provider receipt after its copy is fenced. */
export function acknowledgeFencedCalendarCopy(
  sql: Sql,
  tokens: RunTokens,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next();
    if (c.req.method !== 'POST' || c.res.status !== 409) return;
    const token = bearerToken(c.req.header('authorization'));
    if (!token || !isRunToken(token)) return;
    const error = await c.res
      .clone()
      .json()
      .catch(() => null);
    if (!fencedCopyError.safeParse(error).success) return;
    try {
      const workspaceId = await tokens.calendarReceiptWorkspace(sql, token);
      const workspaceHeader = c.req.header(WORKSPACE_HEADER);
      if (workspaceHeader !== undefined && workspaceHeader !== workspaceId) return;
    } catch (error) {
      if (error instanceof AppError) return;
      throw error;
    }
    // The stale copy still writes nothing. Only the signed runner can submit
    // the provider result through the original extension completion.
    c.res = c.json({ accepted: 0, entries: {} }, 200, { 'Cache-Control': 'no-store' });
  };
}

export function calendarProviderRoutes(
  app: Hono<AppEnv>,
  sql: Sql,
  catalog: ExtensionCatalog,
  prefix = '/calendar',
) {
  const provider = new CalendarProvider(
    sql,
    (registrationId, releaseDigest) => catalog.forRun({ registrationId, releaseDigest }).manifest,
  );
  app.get(`${prefix}/entries/:id/copy`, requireScope('read'), async (c) =>
    c.json(
      await provider.ownCopy(
        c.get('caller'),
        idParam(c),
        c.req.query('includeCancelled') === 'true',
      ),
    ),
  );
  app.post(`${prefix}/guest-emails`, requireScope('read'), async (c) => {
    const { records } = await readBody(c, z.strictObject({ records: z.array(z.uuid()).max(100) }));
    return c.json(await provider.guestEmails(c.get('caller'), records));
  });
  app.post(`${prefix}/member`, requireScope('write'), async (c) =>
    c.json(await provider.registerMember(c.get('caller'), await readBody(c, memberSchema))),
  );
  app.post(`${prefix}/resources`, requireScope('write'), async (c) =>
    c.json(await provider.registerResource(c.get('caller'), await readBody(c, resourceSchema))),
  );
  app.post(`${prefix}/observations`, requireScope('write'), async (c) =>
    c.json(await provider.observe(c.get('caller'), await readBody(c, calendarObservationSchema))),
  );
  app.post(`${prefix}/scans`, requireScope('write'), async (c) => {
    const { from, to, ...calendar } = await readBody(c, calendarScanSchema);
    return c.json(await provider.observe(c.get('caller'), calendar, { from, to }));
  });
  app.post(`${prefix}/copies`, requireScope('write'), async (c) =>
    c.json(
      await provider.copies(
        c.get('caller'),
        await readBody(c, calendarCopiesSchema, 2 * 1024 * 1024),
      ),
    ),
  );
  app.get(`${prefix}/calendars/:id/sources`, requireScope('read'), async (c) =>
    c.json(await provider.sources(c.get('caller'), idParam(c))),
  );
  app.put(`${prefix}/calendars/:id/sources`, requireScope('write'), async (c) =>
    c.json(
      await provider.reportSources(
        c.get('caller'),
        idParam(c),
        await readBody(c, calendarSourcesReportSchema),
      ),
    ),
  );
  app.post(`${prefix}/calendars/:id/synced`, requireScope('write'), async (c) =>
    c.json(
      await provider.synced(c.get('caller'), idParam(c), await readBody(c, calendarTokenSchema)),
    ),
  );
}

export function calendarReadRoutes(app: Hono<AppEnv>, sql: Sql) {
  app.post('/calendar/query', requireScope('read'), async (c) =>
    c.json(await queryCalendar(sql, c.get('caller'), await readBody(c, calendarRestQuerySchema))),
  );
  app.get('/calendar/sources', requireScope('read'), async (c) =>
    c.json(await memberSources(sql, c.get('caller'))),
  );
  app.put('/calendar/sources/:id', requireScope('write'), async (c) =>
    c.json(
      await saveSources(
        sql,
        c.get('caller'),
        idParam(c),
        await readBody(c, calendarSourceChoicesSchema),
      ),
    ),
  );
  app.get('/records/:id/calendar', requireScope('read'), (c) =>
    withRead(sql, c.get('caller'), async (tx, schema) => {
      const workspace = c.get('caller').workspaceId;
      const record = await findLiveRecord(tx, workspace, schema, idParam(c));
      return c.json(
        await recordCalendar(tx, schema, workspace, record.id, {
          limit: limitParam(c, 50, 200),
          cursor: c.req.query('cursor'),
          period: z.enum(['past', 'upcoming']).optional().parse(c.req.query('period')),
        }),
      );
    }),
  );
}
