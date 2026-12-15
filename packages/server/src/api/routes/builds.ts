import type { Hono } from 'hono';
import { z } from 'zod';
import { requireScope } from '../../auth/middleware.js';
import { buildAction, type FeatureBuilds, prepareBuildSchema } from '../../builds/service.js';
import { idParam, readBody } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';

export function buildRoutes(app: Hono<AppEnv>, builds: FeatureBuilds) {
  app.post('/builds', requireScope('read'), async (c) =>
    c.json(await builds.prepare(c.get('caller'), 'rest', await readBody(c, prepareBuildSchema))),
  );
  app.get('/builds/:id/status', requireScope('read'), async (c) =>
    c.json(await builds.status(c.get('caller'), 'rest', idParam(c))),
  );
  app.get('/builds/:id', requireScope('read'), async (c) =>
    c.json(await builds.review(c.get('caller'), idParam(c), !c.req.header('authorization'))),
  );
  app.post('/builds/:id/keep', requireScope('write'), async (c) => {
    const { action, allowAccess, reviewImpact } = await readBody(
      c,
      z.strictObject({
        action: buildAction,
        allowAccess: z.string().optional(),
        reviewImpact: z.string().optional(),
      }),
    );
    return c.json(
      await builds.keep(
        c.get('caller'),
        idParam(c),
        action,
        !c.req.header('authorization'),
        allowAccess,
        reviewImpact,
      ),
    );
  });
}
