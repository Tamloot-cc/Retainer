import { SIMPLE_SIDEBAR_TOOLS } from '@retainer/shared';
import type { Hono } from 'hono';
import { z } from 'zod';
import { requireScope } from '../../auth/middleware.js';
import type { Sql } from '../../db/client.js';
import { readBody } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import {
  setWorkspaceSimpleSidebar,
  workspaceSimpleSidebar,
} from '../../workspaces/simple-sidebar.js';

export function workspaceSimpleSidebarRoutes(app: Hono<AppEnv>, sql: Sql) {
  app.get('/workspace/simple-sidebar', requireScope('read'), async (c) =>
    c.json(await workspaceSimpleSidebar(sql, c.get('caller'))),
  );
  app.put('/workspace/simple-sidebar', requireScope('admin'), async (c) => {
    const body = await readBody(
      c,
      z.strictObject({
        tools: z.array(z.enum(SIMPLE_SIDEBAR_TOOLS)).max(SIMPLE_SIDEBAR_TOOLS.length),
        objectIds: z.array(z.uuid()).max(1000),
      }),
    );
    return c.json(
      await setWorkspaceSimpleSidebar(sql, c.get('caller'), {
        tools: [...new Set(body.tools)],
        objectIds: [...new Set(body.objectIds)],
      }),
    );
  });
}
