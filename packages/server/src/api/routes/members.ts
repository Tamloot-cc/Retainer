import type { Hono } from 'hono';
import { requireScope } from '../../auth/middleware.js';
import type { Sql } from '../../db/client.js';
import { idParam, limitParam, zodError } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import { assignedFor } from '../../reads/assigned.js';
import { memberAssignmentsFor, memberListInputSchema, membersFor } from '../../reads/members.js';

/** Who a member field can hold, and what is assigned to them (member-field spec §8, §11). */
export function memberRoutes(app: Hono<AppEnv>, sql: Sql) {
  app.get('/members', requireScope('read'), async (c) => {
    const { former, search, ...query } = c.req.query();
    const parsed = memberListInputSchema.safeParse({
      ...query,
      // An empty search box lists everyone.
      ...(search?.trim() ? { search } : {}),
      ...(former === undefined
        ? {}
        : { former: former === 'true' ? true : former === 'false' ? false : former }),
      limit: limitParam(c, 50, 100),
    });
    if (!parsed.success) throw zodError(parsed.error);
    return c.json(await membersFor(sql, c.get('caller'), parsed.data));
  });

  app.get('/members/:id/assignments', requireScope('read'), async (c) =>
    c.json(await memberAssignmentsFor(sql, c.get('caller'), idParam(c).toLowerCase())),
  );

  app.get('/assigned', requireScope('read'), async (c) =>
    c.json(await assignedFor(sql, c.get('caller'))),
  );
}
