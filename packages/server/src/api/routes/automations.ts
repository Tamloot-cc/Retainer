import { automationListInput } from '@retainer/shared';
import type { Hono } from 'hono';
import { requireScope } from '../../auth/middleware.js';
import type { Sql } from '../../db/client.js';
import { idParam, limitParam, zodError } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import { type AutomationAvailability, listAutomations } from '../../reads/automations.js';

export function automationRoutes(
  app: Hono<AppEnv>,
  sql: Sql,
  availability: AutomationAvailability,
) {
  for (const route of ['/automations', '/voice-agents/:id/used-by']) {
    app.get(route, requireScope('read'), async (c) => {
      const input = automationListInput.safeParse({
        filter: c.req.query('filter'),
        q: c.req.query('q'),
        limit: limitParam(c, 30, 100),
        cursor: c.req.query('cursor'),
      });
      if (!input.success) throw zodError(input.error);
      return c.json(
        await listAutomations(
          sql,
          c.get('caller'),
          availability,
          input.data,
          c.req.param('id') ? idParam(c) : undefined,
        ),
      );
    });
  }
}
