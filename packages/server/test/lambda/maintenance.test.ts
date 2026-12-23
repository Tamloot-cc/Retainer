import { describe, expect, it } from 'vitest';
import { createMaintenanceHandler } from '../../src/lambda/maintenance.js';
import { context, httpEvent } from '../helpers/lambda.js';

it('gives API and MCP callers a retryable error without booting the app', async () => {
  for (const path of ['/v1/records', '/mcp', '/account']) {
    const response = await createMaintenanceHandler()(httpEvent('POST', path), context);
    expect(response.statusCode).toBe(503);
    expect(response.headers).toMatchObject({
      'retry-after': '5',
      'cache-control': 'no-store',
      'x-retainer-maintenance': 'not-executed',
    });
    expect(JSON.parse(response.body)).toMatchObject({ error: { code: 'maintenance' } });
  }
});
it('serves self-refreshing HTML for browser navigation and enforces the edge secret', async () => {
  const handler = createMaintenanceHandler('secret');
  expect((await handler(httpEvent('GET', '/app'), context)).statusCode).toBe(403);
  const response = await handler(
    httpEvent('GET', '/app', {
      headers: { 'x-retainer-edge-secret': 'secret', accept: 'text/html' },
    }),
    context,
  );
  expect(response.statusCode).toBe(503);
  expect(response.body).toContain('http-equiv="refresh"');
  expect(response.body).toContain('Retainer is updating');
  expect(response.body).toContain('a few minutes');
  expect(response.body).not.toContain('5 seconds');
});

it.each([
  ['GET', '/v1/extensions/links'],
  ['POST', '/extensions/hooks/test-registration/receive'],
  ['POST', '/extensions/hooks/installations/test-binding/receive'],
])('identifies paused extension traffic for %s %s', async (method, path) => {
  const result = await createMaintenanceHandler()(httpEvent(method, path), context);
  expect(result.statusCode).toBe(503);
  expect(result.headers).toMatchObject({
    'x-retainer-maintenance': 'not-executed',
    'x-retainer-paused-operation': 'extensions',
  });
});

describe('on the Pages host', () => {
  const handler = createMaintenanceHandler(undefined, 'https://pages.test', 'https://app.test');
  const ask = (method: string, path: string, headers: Record<string, string> = {}) =>
    handler(httpEvent(method, path, { host: 'pages.test', headers }), context);
  const native = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' };

  it('tells a script to retry, readable from a sandboxed page', async () => {
    const response = await ask('POST', '/r/handle/submit', { accept: '*/*' });
    expect(response).toMatchObject({
      statusCode: 503,
      headers: {
        'access-control-allow-origin': '*',
        'cache-control': 'no-store',
        'retry-after': '5',
        'x-retainer-maintenance': 'not-executed',
      },
    });
    expect(JSON.parse(response.body).error).toMatchObject({
      code: 'maintenance',
      details: { next: 'retry' },
    });
  });

  it('sends a plain form Back, and never reloads it', async () => {
    const response = await ask('POST', '/r/handle/submit', native);
    expect(response.statusCode).toBe(503);
    expect(response.body).toContain('Your answers were not saved');
    expect(response.body).toContain('Go back');
    const hebrew = await ask('POST', '/r/handle/submit', { ...native, 'accept-language': 'he' });
    expect(hebrew.body).toContain('dir="rtl"');
    const opened = await ask('GET', '/p/token', native);
    expect(opened).toMatchObject({ statusCode: 503, headers: { 'retry-after': '5' } });
    for (const { body, headers } of [response, hebrew, opened]) {
      expect(body).not.toMatch(/http-equiv="refresh"|location\.reload|Retainer is updating/);
      expect(body).not.toMatch(/token|handle/);
      expect(headers).not.toHaveProperty('refresh');
      expect(headers).not.toHaveProperty('location');
    }
  });

  it('lets the app show a framed preview why it stopped, and nothing frame a link', async () => {
    const policy = async (method: string, path: string) =>
      (await ask(method, path, native)).headers['content-security-policy'];
    expect(await policy('GET', '/preview/token')).toContain('frame-ancestors https://app.test');
    expect(await policy('POST', '/preview/handle/submit')).toContain(
      'frame-ancestors https://app.test',
    );
    expect(await policy('GET', '/p/token')).toContain("frame-ancestors 'none'");
    expect(await policy('POST', '/r/handle/submit')).toContain("frame-ancestors 'none'");
  });

  it('leaves the app host as it was', async () => {
    const response = await handler(httpEvent('GET', '/app', { headers: native }), context);
    expect(response.body).toContain('Retainer is updating');
  });
});
