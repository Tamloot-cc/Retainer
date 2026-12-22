import type { PageLinkDetail, PublishedPage, SavedPage } from '@retainer/shared';
import { beforeAll, expect, it } from 'vitest';
import { createApiKey } from '../../src/auth/keys.js';
import { loadConfig, RUNTIME_ROLE } from '../../src/config.js';
import { createApiHandler } from '../../src/lambda/api.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { useTestDatabase } from '../helpers/db.js';
import { bodyOf, context, httpEvent } from '../helpers/lambda.js';
import { INTAKE_HTML } from '../helpers/pages.js';

// Pages through the hosted entry point: API Gateway names the host, CloudFront the visitor.

const db = useTestDatabase();
const SECRET = 'lambda-edge-secret-0123456789abcdef0123';
const APP = 'app.test';
const PAGES = 'pages.test';
const edge = { 'x-retainer-edge-secret': SECRET, 'cloudfront-viewer-address': '203.0.113.7:443' };
let writer: ReturnType<typeof createApiHandler>;
let reader: ReturnType<typeof createApiHandler>;
let off: ReturnType<typeof createApiHandler>;
let key: string;

const config = (pages: boolean) =>
  loadConfig({
    DATABASE_URL: db.url,
    RETAINER_PUBLIC_ORIGIN: `https://${APP}`,
    ...(pages ? { RETAINER_PAGES_ORIGIN: `https://${PAGES}` } : {}),
    RETAINER_EDGE_SECRET: SECRET,
    LOG_LEVEL: 'error',
  });

beforeAll(async () => {
  const sql = db.connect({ role: RUNTIME_ROLE });
  writer = createApiHandler(config(true), sql);
  off = createApiHandler(config(false), sql);
  reader = createApiHandler(
    config(true),
    db.connect({ role: RUNTIME_ROLE, readOnly: true }),
    {},
    { rateLimit: (_c, next) => next() },
  );
  const workspace = await createWorkspace(db.owner, { name: 'Clinic', template: 'clinic' });
  ({ key } = await createApiKey(db.owner, {
    workspace: workspace.id,
    name: 'desk',
    actor: { type: 'user', id: 'desk' },
    scopes: ['read', 'write'],
  }));
});

const api = async <T>(path: string, body?: unknown, handler = writer) => {
  const response = await handler(
    httpEvent(body === undefined ? 'GET' : 'POST', `/v1${path}`, {
      host: APP,
      headers: { ...edge, authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    context,
  );
  return { status: response.statusCode, body: JSON.parse(bodyOf(response)) as T };
};
const visit = (path: string, options = {}, handler = writer) =>
  handler(httpEvent('GET', path, { host: PAGES, headers: edge, ...options }), context);
const send = (target: string, handler = writer) =>
  handler(
    httpEvent('POST', target, {
      host: PAGES,
      headers: { ...edge, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'topic=Knee',
    }),
    context,
  );

it('opens, answers, survives a read-only pause and retries without a duplicate', async () => {
  const { body: page } = await api<SavedPage>('/pages', { title: 'Intake', html: INTAKE_HTML });
  await api<PublishedPage>(`/pages/${page.id}/publish`, { revision: 1 });
  const { body: link } = await api<PageLinkDetail>(`/pages/${page.id}/links`, { version: 1 });
  const path = new URL(link.url ?? '').pathname;
  expect(new URL(link.url ?? '').host).toBe(PAGES);

  // During a migration the read-only function still opens the page.
  const opened = await visit(path, {}, reader);
  expect(opened.statusCode, bodyOf(opened)).toBe(200);
  const handle = /<base href="([^"]+)"/.exec(bodyOf(opened))?.[1];
  const paused = await send(`${handle}submit`, reader);
  expect(paused).toMatchObject({
    statusCode: 503,
    headers: { 'x-retainer-maintenance': 'not-executed', 'access-control-allow-origin': '*' },
  });
  const [first, again] = [await send(`${handle}submit`), await send(`${handle}submit`)];
  expect(first.statusCode, bodyOf(first)).toBe(200);
  expect(bodyOf(again)).toBe(bodyOf(first));

  type List = { items: { id: string }[] };
  for (const handler of [writer, reader, off]) {
    const { body } = await api<List>(`/page-submissions?page=${page.id}`, undefined, handler);
    expect(body.items).toHaveLength(1);
    for (const read of [
      '/pages',
      `/pages/${page.id}?include=source`,
      `/pages/${page.id}/links`,
      `/page-links/${link.id}`,
      `/page-submissions/${body.items[0]?.id}`,
    ])
      expect((await api(read, undefined, handler)).status, read).toBe(200);
  }
  expect((await api(`/pages/${page.id}/unpublish`, {}, reader)).status).toBe(503);

  // The app host never serves a page, the Pages host never the app, and off is off.
  const onApp = await visit(path, { host: APP });
  expect(onApp.statusCode).toBe(404);
  expect(bodyOf(onApp)).not.toContain('Before your visit');
  for (const appPath of ['/v1/me', '/health', '/mcp', '/app/'])
    expect((await visit(appPath)).statusCode, appPath).toBe(404);
  expect((await visit(path, {}, off)).statusCode).toBe(404);
  expect((await visit(path, { headers: {} })).statusCode).toBe(403);
});
