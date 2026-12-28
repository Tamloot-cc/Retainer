import { EXAMPLE_PAGE_FIELDS, EXAMPLE_PAGE_HTML } from '@retainer/shared';
import { createApp } from '../../src/api/app.js';
import { withPagesHost } from '../../src/api/pages-host.js';
import type { Sql } from '../../src/db/client.js';
import type { FileStorage } from '../../src/file-storage/contract.js';

/** The document in docs/pages.md, which every client's guide uses. */
export const INTAKE_HTML = EXAMPLE_PAGE_HTML;

/** What fills the example, for the clinic template's patients. */
export const INTAKE_FIELDS = { ...EXAMPLE_PAGE_FIELDS, object: 'patient' };

/** The app and the Pages host on one listener, as the server serves them. */
export function pagesServer(
  sql: Sql,
  options: { origin?: string; appOrigin: string; storage?: FileStorage },
) {
  const app = createApp({
    sql,
    publicOrigin: options.appOrigin,
    pagesOrigin: options.origin,
    ...(options.storage ? { fileStorage: options.storage } : {}),
  });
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
