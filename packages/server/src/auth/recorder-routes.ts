import { createMiddleware } from 'hono/factory';
import { AppError } from '../errors.js';
import type { AppEnv } from '../http/response.js';

const collection = new Set([
  'GET /v1/recorder/me',
  'DELETE /v1/recorder/session',
  'GET /v1/recorder/people',
  'POST /v1/recorder/linkedin/contact',
  'POST /v1/recorder/linkedin/snapshots',
  'POST /v1/calendar/query',
  'GET /v1/recordings/config',
  'GET /v1/recordings/active',
  'GET /v1/recordings',
  'POST /v1/recordings',
]);
const recording = '/v1/recordings/[0-9a-fA-F-]{36}';
const entry = new RegExp(
  `^(?:(?:GET|PATCH|DELETE) ${recording}|GET ${recording}/transcript|POST ${recording}/(?:finish|retry|log))$`,
);

/** Default deny, before any other feature handles a recorder bearer. */
export const admitRecorderRoutes = () =>
  createMiddleware<AppEnv>(async (c, next) => {
    if (c.get('caller').recorder) {
      const target = `${c.req.method} ${c.req.path}`;
      if (!collection.has(target) && !entry.test(target))
        throw new AppError(403, 'forbidden', 'Recorder tokens only work on recorder routes.');
    }
    await next();
  });
