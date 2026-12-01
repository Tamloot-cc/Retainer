import type { Hono } from 'hono';
import { requireScope } from '../../auth/middleware.js';
import {
  confirmRecordAction,
  confirmRecordInput,
  previewRecordAction,
  recordActionInput,
} from '../../builds/record-actions.js';
import type { Sql } from '../../db/client.js';
import { readBody } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';

export function recordActionRoutes(app: Hono<AppEnv>, sql: Sql, publicOrigin?: string) {
  app.post('/record-actions', requireScope('read'), async (c) =>
    c.json(
      await previewRecordAction(
        sql,
        c.get('caller'),
        await readBody(c, recordActionInput),
        publicOrigin,
      ),
    ),
  );
  app.post('/record-actions/confirm', requireScope('write'), async (c) =>
    c.json(
      await confirmRecordAction(
        sql,
        c.get('caller'),
        await readBody(c, confirmRecordInput),
        !c.req.header('authorization'),
      ),
    ),
  );
}
