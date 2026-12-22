import type { Hono } from 'hono';
import { requireScope } from '../../auth/middleware.js';
import type { Automations } from '../../automations/service.js';
import type { Sql } from '../../db/client.js';
import { idParam } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import { undoChange } from '../../undo/service.js';

/** The one way to undo a change, whatever made it (agent-trust spec 6). */
export function undoRoutes(app: Hono<AppEnv>, sql: Sql, automations?: Automations) {
  app.post('/undo/:id', requireScope('write'), async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(await undoChange({ sql, automations }, c.get('caller'), 'rest', idParam(c)));
  });
}
