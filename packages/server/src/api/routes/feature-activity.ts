import type { Hono } from 'hono';
import {
  browserActivitySchema,
  recordBrowserActivity,
} from '../../agent-runtime/feature-activity.js';
import { requireScope } from '../../auth/middleware.js';
import type { Sql } from '../../db/client.js';
import { admitStaff } from '../../db/platform-admin.js';
import { inWorkspace } from '../../db/tx.js';
import { readBody } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';

export function featureActivityRoutes(app: Hono<AppEnv>, sql: Sql) {
  app.post('/feature-activity', requireScope('read'), async (c) => {
    const caller = c.get('caller');
    const input = await readBody(c, browserActivitySchema, 1024);
    await inWorkspace(sql, caller.workspaceId, async (tx) => {
      await admitStaff(tx, caller);
      await recordBrowserActivity(tx, caller, input);
    });
    return c.body(null, 204);
  });
}
