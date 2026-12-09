import type { Hono } from 'hono';
import { z } from 'zod';
import { requireScope } from '../../auth/middleware.js';
import { prepareRoutineActionSchema, type RoutineActions } from '../../builds/routine-actions.js';
import { idParam, readBody } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';

export function routineActionRoutes(app: Hono<AppEnv>, actions: RoutineActions) {
  app.post('/routine-actions', requireScope('read'), async (c) =>
    c.json(
      await actions.prepare(c.get('caller'), 'rest', await readBody(c, prepareRoutineActionSchema)),
    ),
  );
  app.post('/routine-actions/:id/confirm', requireScope('read'), async (c) => {
    await readBody(c, z.strictObject({}));
    return c.json(
      await actions.confirm(c.get('caller'), idParam(c), !c.req.header('authorization')),
      202,
    );
  });
}

export function routineActionHistoryRoutes(
  app: Hono<AppEnv>,
  actions: RoutineActions,
  runtimeAvailable: boolean,
) {
  app.get('/routine-actions/:id', requireScope('read'), async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(
      await actions.review(
        c.get('caller'),
        idParam(c),
        !c.req.header('authorization'),
        runtimeAvailable,
      ),
    );
  });
}
