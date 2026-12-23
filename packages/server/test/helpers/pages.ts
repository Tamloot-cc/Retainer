import { EXAMPLE_PAGE_HTML, EXAMPLE_PAGE_PARAMETERS } from '@retainer/shared';
import { createApp } from '../../src/api/app.js';
import { withPagesHost } from '../../src/api/pages-host.js';
import type { Sql } from '../../src/db/client.js';

/** The document in docs/specs/pages.md §1, which every client's guide uses. */
export const INTAKE_HTML = EXAMPLE_PAGE_HTML;

/** The example's parameters, for the clinic template's patients. */
export const INTAKE_PARAMETERS = EXAMPLE_PAGE_PARAMETERS.map((parameter) =>
  parameter.type === 'record' ? { ...parameter, object: 'patients' } : parameter,
);

/** The app and the Pages host on one listener, as the server serves them. */
export function pagesServer(sql: Sql, options: { origin?: string; appOrigin: string }) {
  const app = createApp({ sql, publicOrigin: options.appOrigin, pagesOrigin: options.origin });
  return withPagesHost(app.fetch, { ...options, origin: options.origin, sql });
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
