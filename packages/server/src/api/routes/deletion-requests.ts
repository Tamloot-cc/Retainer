import type { Hono } from 'hono';
import { requireScope } from '../../auth/middleware.js';
import {
  approveDeletionInput,
  decideDeletion,
  deletionRequest,
  deletionRequestInput,
  requestDeletion,
} from '../../builds/deletion-requests.js';
import type { Sql } from '../../db/client.js';
import { idParam, readBody } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';

export function deletionRequestRoutes(app: Hono<AppEnv>, sql: Sql, publicOrigin?: string) {
  app.post('/deletion-requests', requireScope('read'), async (c) =>
    c.json(
      await requestDeletion(
        sql,
        c.get('caller'),
        await readBody(c, deletionRequestInput),
        publicOrigin,
      ),
      201,
    ),
  );
  app.get('/deletion-requests/:id', requireScope('read'), async (c) =>
    c.json(await deletionRequest(sql, c.get('caller'), idParam(c))),
  );
  app.post('/deletion-requests/:id/approve', requireScope('write'), async (c) => {
    const { fingerprint } = await readBody(c, approveDeletionInput);
    return c.json(
      await decideDeletion(
        sql,
        c.get('caller'),
        idParam(c),
        { status: 'approved', fingerprint },
        !c.req.header('authorization'),
      ),
    );
  });
  app.post('/deletion-requests/:id/decline', requireScope('write'), async (c) =>
    c.json(
      await decideDeletion(
        sql,
        c.get('caller'),
        idParam(c),
        { status: 'declined' },
        !c.req.header('authorization'),
      ),
    ),
  );
}
