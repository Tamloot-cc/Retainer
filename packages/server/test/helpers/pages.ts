import { Hono } from 'hono';
import { createPagesApp, separateHosts } from '../../src/api/pages-host.js';
import { pageRoutes } from '../../src/api/routes/pages.js';
import { authenticateV1 } from '../../src/auth/v1.js';
import type { Sql } from '../../src/db/client.js';
import { type AppEnv, errorResponse, toAppError } from '../../src/http/response.js';
import type { PagesHost } from '../../src/pages/service.js';

/** The document in docs/specs/pages.md §1, which every client's guide uses. */
export const INTAKE_HTML = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Appointment intake</title>
<h1>Before your visit</h1>
<p id="welcome"></p>
<form method="post" action="submit">
  <label>What would you like to discuss?
    <textarea name="topic" required></textarea>
  </label>
  <button type="submit">Send</button>
</form>
<script>
  const { name, time } = window.retainer?.data ?? {};
  if (name && time) {
    document.querySelector("#welcome").textContent =
      \`Hi \${name}, your appointment is at \${time}.\`;
  }
</script>
</html>
`;

export const INTAKE_PARAMETERS = [
  {
    key: 'patient',
    label: 'Patient',
    type: 'record',
    object: 'patients',
    fields: { name: 'name' },
    recipient: true,
  },
  { key: 'time', label: 'Appointment time', type: 'text', required: true },
];

/**
 * Pages' two hosts, wired as PR 2 will wire them. No server registers these
 * routes yet, so tests build the listener themselves.
 */
export function pagesServer(sql: Sql, options: { origin?: string; appOrigin: string }) {
  const host: PagesHost = { sql, origin: options.origin };
  const app = new Hono<AppEnv>();
  app.onError((error, c) => errorResponse(c, toAppError(error)));
  const v1 = new Hono<AppEnv>();
  authenticateV1(v1, sql, { publicOrigin: options.appOrigin });
  pageRoutes(v1, host);
  app.route('/v1', v1);
  if (!options.origin) return app.fetch;
  const pages = createPagesApp({ sql, origin: options.origin, appOrigin: options.appOrigin });
  return separateHosts(options.origin, pages.fetch, app.fetch);
}

export type PagesRequest = {
  key: string;
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
};

/** A JSON request to the management routes. */
export async function pagesRequest<T>(
  serve: ReturnType<typeof pagesServer>,
  url: string,
  { key, method, body, headers }: PagesRequest,
) {
  const response = await serve(
    new Request(url, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: response.status, body: (await response.json()) as T };
}
