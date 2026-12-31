import type { Hono } from 'hono';
import { z } from 'zod';
import { validTimeZone } from '../../assignment-runtime/cron.js';
import { requireScope } from '../../auth/middleware.js';
import type { Sql } from '../../db/client.js';
import { AppError } from '../../errors.js';
import { readBody } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import { setWorkspaceTimeZone, workspaceTimeZone } from '../../workspaces/time-zone.js';

export function workspaceTimeZoneRoutes(app: Hono<AppEnv>, sql: Sql) {
  app.get('/workspace/time-zone', requireScope('read'), async (c) =>
    c.json(await workspaceTimeZone(sql, c.get('caller'))),
  );
  app.put('/workspace/time-zone', requireScope('admin'), async (c) => {
    const { timeZone } = await readBody(
      c,
      z.strictObject({ timeZone: z.string().min(1).max(100) }),
    );
    if (!validTimeZone(timeZone))
      throw new AppError(422, 'invalid_time_zone', `${timeZone} is not an IANA time zone`);
    return c.json(await setWorkspaceTimeZone(sql, c.get('caller'), timeZone));
  });
}
