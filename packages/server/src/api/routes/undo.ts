import type { Hono } from 'hono';
import { requireScope } from '../../auth/middleware.js';
import type { Sql } from '../../db/client.js';
import { idParam } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import { agentChanges, undoChange } from '../../undo/service.js';

/** The one way to undo a change, whatever made it (agent-trust spec 6). */
export function undoRoutes(app: Hono<AppEnv>, sql: Sql) {
  app.get('/agent-changes', requireScope('read'), async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(await agentChanges(sql, c.get('caller'), 'rest'));
  });
  app.post('/undo/:id', requireScope('write'), async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(await undoChange({ sql }, c.get('caller'), 'rest', idParam(c)));
  });
}
