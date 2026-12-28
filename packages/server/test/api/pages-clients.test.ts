import { RetainerClient } from '@retainer/sdk';
import type { PageSubmissionDetail, SavedPage, SharedPage } from '@retainer/shared';
import { beforeAll, expect, it } from 'vitest';
import { withPagesHost } from '../../src/api/pages-host.js';
import { type McpTestClient, startTestApp, type TestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { INTAKE_FIELDS, INTAKE_HTML } from '../helpers/pages.js';

// One page through MCP, the SDK and REST: the same rules and answers in each (docs/specs/pages-agent-first.md §5).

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

  // One save makes the page, once however often it retries, and shows it filled.
  const input = {
    title: 'Appointment intake',
    html: INTAKE_HTML,
    ...INTAKE_FIELDS,
    idempotencyKey: 'intake',
  };
  const draft = await ok(agent.call<SavedPage>('save_page', input));
  expect((await ok(agent.call<SavedPage>('save_page', input))).id).toBe(draft.id);
  expect(draft).toMatchObject({
    state: 'draft',
    revision: 1,
    warnings: [],
    openInRetainer: expect.stringContaining(`/pages/${draft.id}`),
    preview: { data: { name: 'Dana Levi' }, record: { id: dana }, empty: [] },
  });
  expect(await (await visit(draft.preview?.url ?? '')).text()).toContain('Before your visit');
  const edits = [{ oldText: 'Before your visit', newText: 'Before we meet' }];
  const edited = await ok(agent.call<SavedPage>('save_page', { id: draft.id, revision: 1, edits }));
  expect(edited).toMatchObject({ revision: 2, state: 'draft' });
  expect(await code(agent.call('save_page', { id: draft.id, revision: 1, title: 'x' }))).toBe(
    'page_changed',
  );

  // The agent shares it itself: nothing waits for a person.
  const link = await ok(agent.call<SharedPage>('share_page', { id: draft.id, record: dana }));
  expect(link).toMatchObject({ status: 'active', data: { name: 'Dana Levi' } });
  expect((await sdk.sharePage(draft.id, { record: dana })).url).toBe(link.url);
  const more = await ok(
    agent.call<SavedPage>('save_page', {
      id: draft.id,
      revision: 2,
      title: 'Before your visit',
      publish: true,
    }),
  );
  expect(more).toMatchObject({ state: 'published', version: 2, unpublishedChanges: false });

  const seen = await ok(
    reader.call<any>('get_page', { id: draft.id, source: true, links: true, record: dana }),
  );
  expect(seen.links).toEqual([expect.objectContaining({ id: link.id, status: 'active' })]);
  for (const [linksQuery, count] of [
    ['levi', 1],
    ['nobody', 0],
  ] as const) {
    const found = await ok(reader.call<any>('get_page', { id: draft.id, linksQuery }));
    expect(found.links).toHaveLength(count);
    expect((await viewer.pageLinks(draft.id, { query: linksQuery })).items).toHaveLength(count);
  }
  expect(seen.source.html).toContain('Before we meet');
  expect(seen.preview.data).toEqual({ name: 'Dana Levi' });
  const forDana = await ok(reader.call<any>('list_pages', { record: dana }));
  expect(forDana.items[0]).toMatchObject({ id: draft.id, link: { id: link.id } });
  expect(JSON.stringify([seen, forDana])).not.toContain('/p/');
  expect(await code(reader.call('share_page', { id: draft.id, record: dana }))).toBe('forbidden');

  const html = await (await visit(link.url)).text();
  const base = /<base href="([^"]+)"/.exec(html)?.[1];
  const sent = await visit(`${PAGES}${base}submit`, {
    method: 'POST',
    body: new URLSearchParams([
      ['topic', 'ברך <b>'],
      ['topic', 'Second'],
    ]),
  });
  expect(sent.status).toBe(200);

  const { items } = await ok(reader.call<any>('list_page_answers', { record: dana }));
  expect(items).toHaveLength(1);
  const viaMcp = await ok(
    reader.call<PageSubmissionDetail>('list_page_answers', { id: items[0].id }),
  );
  expect(await viewer.pageSubmission(items[0].id)).toEqual(viaMcp);
  expect(viaMcp).toMatchObject({
    version: 2,
    record: { id: dana, record: { label: 'Dana Levi' } },
    data: { name: 'Dana Levi' },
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
  // An answer goes and comes back through the undo it returns.
  const gone = await ok(
    agent.call<any>('change_page', { action: 'delete_answer', answer: items[0].id }),
  );
  expect(gone.undo).toContain('restore_answer');
  await ok(agent.call('change_page', { action: 'restore_answer', answer: items[0].id }));
  expect((await sdk.pageSubmissions({ page: draft.id })).items).toHaveLength(1);
});

it('deletes, restores and closes through every client, and refuses a reader', async () => {
  const page = await sdk.createPage({ title: 'Survey', html: INTAKE_HTML }, 'survey');
  expect((await sdk.createPage({ title: 'Survey', html: INTAKE_HTML }, 'survey')).id).toBe(page.id);
  const link = await sdk.sharePage(page.id);
  const change = (input: Record<string, unknown>) => ok(agent.call<any>('change_page', input));
  await change({ action: 'unpublish', id: page.id });
  expect((await visit(link.url)).status).toBe(404);
  expect((await sdk.publishPage(page.id, 1)).linkCount).toBe(1);
  await sdk.updatePage(page.id, { revision: 1, title: 'Two', publish: true });
  expect(await change({ action: 'use_version', id: page.id, version: 1 })).toMatchObject({
    version: 1,
    unpublishedChanges: true,
  });
  await change({ action: 'stop_link', link: link.id });
  expect((await sdk.pageLinks(page.id)).items[0]).toMatchObject({ status: 'stopped' });
  await sdk.sharePage(page.id);

  const removed = await change({ action: 'delete', id: page.id });
  expect(removed).toMatchObject({ affected: { links: 1, submissions: 0 } });
  expect(removed.undo).toContain(`action restore and id ${page.id}`);
  expect((await sdk.pages({ deleted: true })).items.map((item) => item.id)).toContain(page.id);
  expect(await change({ action: 'restore', id: page.id })).toMatchObject({ state: 'unpublished' });

  for (const [tool, input] of [
    ['save_page', { title: 'x', html: 'x' }],
    ['save_page', { id: page.id, revision: 1, title: 'x' }],
    ['publish_page', { id: page.id, revision: 1 }],
    ['share_page', { id: page.id }],
    ['change_page', { action: 'unpublish', id: page.id }],
    ['change_page', { action: 'delete', id: page.id }],
    ['change_page', { action: 'stop_link', link: link.id }],
    ['change_page', { action: 'delete_answer', answer: page.id }],
  ] as const)
    expect(await code(reader.call(tool, input)), JSON.stringify([tool, input])).toBe('forbidden');
});

it('says what a save needs before it reaches the page', async () => {
  for (const input of [
    { title: 'x' },
    { title: 'x', html: 'x', revision: 1 },
    { id: dana, title: 'x' },
    { id: dana, revision: 1, html: 'x', edits: [{ oldText: 'a', newText: 'b' }] },
    { id: dana, revision: 1, title: 'x', idempotencyKey: 'k' },
  ])
    expect((await agent.call('save_page', input)).isError, JSON.stringify(input)).toBe(true);
});

it('lets an agent read every link, page by page', async () => {
  const page = await ok(
    agent.call<SavedPage>('save_page', { title: 'Many', html: '<p>', ...INTAKE_FIELDS }),
  );
  const patients = await Promise.all(
    Array.from({ length: 51 }, (_, index) =>
      sdk.createRecord('patient', { values: { name: `Patient ${index}` } }),
    ),
  );
  for (const { id: record } of patients) await sdk.sharePage(page.id, { record });
  const first = await ok(agent.call<any>('get_page', { id: page.id, links: true }));
  const rest = await ok(
    agent.call<any>('get_page', { id: page.id, linksCursor: first.nextLinksCursor }),
  );
  expect(rest.nextLinksCursor).toBeNull();
  const ids = [...first.links, ...rest.links].map((link) => link.id);
  expect([first.links.length, new Set(ids).size]).toEqual([50, 51]);
});
