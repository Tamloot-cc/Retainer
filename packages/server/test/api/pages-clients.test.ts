import { RetainerClient } from '@retainer/sdk';
import type { PageLinkDetail, PageSubmissionDetail, SavedPage } from '@retainer/shared';
import { beforeAll, expect, it } from 'vitest';
import { withPagesHost } from '../../src/api/pages-host.js';
import { type McpTestClient, startTestApp, type TestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { INTAKE_HTML, INTAKE_PARAMETERS } from '../helpers/pages.js';

// One page through MCP, the SDK and REST: the same rules and answers in each (docs/specs/pages.md §8).

const db = useTestDatabase();
const PAGES = 'https://pages.test';
let app: TestApp;
let visit: (url: string, init?: RequestInit) => Promise<Response>;
let person: McpTestClient;
let agent: McpTestClient;
let reader: McpTestClient;
let sdk: RetainerClient;
let viewer: RetainerClient;
let dana: string;

beforeAll(async () => {
  app = startTestApp(db, { publicOrigin: 'http://retainer.test', pagesOrigin: PAGES });
  const serve = withPagesHost(app.app.fetch, { origin: PAGES, sql: app.sql });
  visit = async (url, init) => serve(new Request(url, init));
  const { keys } = await app.setupWorkspace(
    { name: 'Clinic', template: 'clinic' },
    {
      person: { actor: { type: 'user', id: 'desk', name: 'Desk' }, scopes: ['read', 'write'] },
      agent: { actor: { type: 'agent', id: 'bot', name: 'Bot' }, scopes: ['read', 'write'] },
      reader: { actor: { type: 'agent', id: 'reader' }, scopes: ['read'] },
    },
  );
  [person, agent, reader] = await Promise.all([
    app.mcpClient(keys.person),
    app.mcpClient(keys.agent),
    app.mcpClient(keys.reader),
  ]);
  const client = (apiKey: string) =>
    new RetainerClient({
      baseUrl: 'http://retainer.test',
      apiKey,
      fetch: app.inProcessFetch as typeof fetch,
    });
  sdk = client(keys.person);
  viewer = client(keys.reader);
  dana = (await sdk.createRecord('patient', { values: { name: 'Dana Levi' } })).id;
  return () => Promise.all([person.close(), agent.close(), reader.close()]);
});

const ok = async <T>(call: Promise<{ isError: boolean; body: T }>) => {
  const { isError, body } = await call;
  expect(isError, JSON.stringify(body)).toBe(false);
  return body;
};
const code = async (call: Promise<{ isError: boolean; body: any }>) => {
  const { isError, body } = await call;
  expect(isError, JSON.stringify(body)).toBe(true);
  return body.error?.code;
};

it('runs the guide’s example from an agent’s draft to an answer every client reads', async () => {
  const guide = await ok(agent.call<string>('get_guide', { name: 'pages' }));
  expect(guide).toContain(INTAKE_HTML);

  // The agent drafts, once, however often it retries.
  const input = {
    title: 'Appointment intake',
    html: INTAKE_HTML,
    parameters: INTAKE_PARAMETERS,
    idempotencyKey: 'intake',
  };
  const draft = await ok(agent.call<SavedPage>('create_page', input));
  expect((await ok(agent.call<SavedPage>('create_page', input))).id).toBe(draft.id);
  expect(draft).toMatchObject({ state: 'draft', revision: 1, warnings: [] });
  const edited = await ok(
    agent.call<SavedPage>('update_page', { id: draft.id, revision: 1, title: 'Before your visit' }),
  );
  expect(edited).toMatchObject({ revision: 2, state: 'draft' });
  expect(await code(agent.call('update_page', { id: draft.id, revision: 1, title: 'x' }))).toBe(
    'page_changed',
  );

  const inputs = { patient: dana, time: '10:00' };
  const preview = await ok(agent.call<any>('preview_page', { id: draft.id, inputs }));
  expect(preview.data).toEqual({ name: 'Dana Levi', time: '10:00' });
  expect(await (await visit(preview.url)).text()).toContain('Before your visit');

  // Nobody stands behind this agent, so going public is a person's.
  expect(await code(agent.call('publish_page', { id: draft.id, revision: 2 }))).toBe(
    'trust_required',
  );
  const published = await ok(person.call<any>('publish_page', { id: draft.id, revision: 2 }));
  expect(published).toMatchObject({ state: 'published', version: 1, resumedLinks: [] });
  const issue = { pageId: draft.id, version: 1, inputs, idempotencyKey: 'dana' };
  expect(await code(agent.call('create_page_link', issue))).toBe('trust_required');
  const link = await ok(person.call<PageLinkDetail>('create_page_link', issue));
  expect((await ok(person.call<PageLinkDetail>('create_page_link', issue))).url).toBe(link.url);
  expect(link).toMatchObject({ mode: 'personalized', data: preview.data });

  const listed = await ok(reader.call<any>('list_page_links', { pageId: draft.id }));
  expect(listed.items).toEqual([expect.objectContaining({ id: link.id, status: 'active' })]);
  expect(JSON.stringify(listed)).not.toContain('/p/');
  expect(await code(reader.call('get_page_link', { id: link.id, includeUrl: true }))).toBe(
    'forbidden',
  );
  expect((await sdk.pageLink(link.id, { url: true })).url).toBe(link.url);

  const html = await (await visit(link.url ?? '')).text();
  const base = /<base href="([^"]+)"/.exec(html)?.[1];
  const sent = await visit(`${PAGES}${base}submit`, {
    method: 'POST',
    body: new URLSearchParams([
      ['topic', 'ברך <b>'],
      ['topic', 'Second'],
    ]),
  });
  expect(sent.status).toBe(200);

  const { items } = await ok(reader.call<any>('list_page_submissions', { record: dana }));
  expect(items).toHaveLength(1);
  const viaMcp = await ok(
    reader.call<PageSubmissionDetail>('get_page_submission', { id: items[0].id }),
  );
  expect(await viewer.pageSubmission(items[0].id)).toEqual(viaMcp);
  expect(viaMcp).toMatchObject({
    version: 1,
    intendedRecipient: { id: dana, record: { label: 'Dana Levi' } },
    respondentVerified: false,
    answers: [
      { name: 'topic', value: 'ברך <b>' },
      { name: 'topic', value: 'Second' },
    ],
  });
  expect((await viewer.pages()).items).toEqual((await ok(reader.call<any>('list_pages'))).items);
  expect(await viewer.page(draft.id, { source: true })).toEqual(
    await ok(reader.call('get_page', { id: draft.id, source: true })),
  );
});

it('deletes, restores and closes through every client, and refuses a reader', async () => {
  const page = await sdk.createPage({ title: 'Survey', html: INTAKE_HTML }, 'survey');
  expect((await sdk.createPage({ title: 'Survey', html: INTAKE_HTML }, 'survey')).id).toBe(page.id);
  await sdk.publishPage(page.id, 1);
  const link = await sdk.createPageLink(page.id, { version: 1 });
  await ok(agent.call('unpublish_page', { id: page.id }));
  expect((await visit(link.url ?? '')).status).toBe(404);
  expect((await sdk.publishPage(page.id, 1)).resumedLinks).toEqual([{ version: 1, links: 1 }]);
  await ok(agent.call('revoke_page_link', { id: link.id }));
  expect((await sdk.pageLinks(page.id)).items[0]).toMatchObject({ status: 'revoked' });

  const removed = await ok(agent.call<any>('delete_page', { id: page.id }));
  expect(removed).toMatchObject({ affected: { links: 1, submissions: 0 } });
  expect(removed.undo).toContain(`restore_page with id ${page.id}`);
  expect((await sdk.pages({ deleted: true })).items.map((item) => item.id)).toContain(page.id);
  expect(await ok(agent.call('restore_page', { id: page.id }))).toMatchObject({
    state: 'unpublished',
  });

  for (const [tool, input] of [
    ['create_page', { title: 'x', html: 'x' }],
    ['update_page', { id: page.id, revision: 1, title: 'x' }],
    ['preview_page', { id: page.id }],
    ['publish_page', { id: page.id, revision: 1 }],
    ['unpublish_page', { id: page.id }],
    ['delete_page', { id: page.id }],
    ['restore_page', { id: page.id }],
    ['create_page_link', { pageId: page.id, version: 1 }],
    ['revoke_page_link', { id: link.id }],
    ['delete_page_submission', { id: page.id }],
    ['restore_page_submission', { id: page.id }],
  ] as const)
    expect(await code(reader.call(tool, input)), tool).toBe('forbidden');
});
