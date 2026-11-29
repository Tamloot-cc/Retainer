import type { Hono } from 'hono';
import { z } from 'zod';
import { requireScope } from '../../auth/middleware.js';
import { buildAction, type FeatureBuilds } from '../../builds/service.js';
import { idParam, readBody } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';

export function buildRoutes(app: Hono<AppEnv>, builds: FeatureBuilds) {
  app.get('/builds/:id', requireScope('read'), async (c) =>
    c.json(await builds.review(c.get('caller'), idParam(c), !c.req.header('authorization'))),
  );
  app.post('/builds/:id/keep', requireScope('write'), async (c) => {
    const { action } = await readBody(c, z.strictObject({ action: buildAction }));
    return c.json(
      await builds.keep(c.get('caller'), idParam(c), action, !c.req.header('authorization')),
    );
  });
}
