import type {
  DeletedPage,
  PageDetail,
  PageLink,
  PagePreview,
  PublishedPage,
  SavedPage,
  SharedPage,
} from '@retainer/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { inWorkspace } from '../../src/db/tx.js';
import { createPage as createPageFor } from '../../src/pages/service.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import {
  INTAKE_FIELDS,
  INTAKE_HTML,
  type PagesRequest,
  pagesRequest,
  pagesServer,
} from '../helpers/pages.js';

const db = useTestDatabase();
const APP = 'https://app.test';
const PAGES = 'https://pages.test';
let app: TestApp;
let serve: ReturnType<typeof pagesServer>;
let offline: ReturnType<typeof pagesServer>;
let workspaceId: string;
let keys: Record<'owner' | 'editor' | 'agent' | 'viewer' | 'outside', string>;
let dana: string;
let appointment: string;

type Options = Partial<PagesRequest>;
const api = <T = any>(path: string, options: Options = {}, server = serve) =>
  pagesRequest<T>(server, `${APP}/v1${path}`, { key: keys.editor, ...options });
const post = <T = any>(path: string, body: unknown = {}, options: Options = {}) =>
  api<T>(path, { ...options, body });

async function record(object: string, values: Record<string, unknown>, key = keys.owner) {
  const made = await app.request(`/v1/objects/${object}/records`, { key, body: { values } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body.id as string;
}
async function draft(body: Record<string, unknown> = {}) {
  const made = await post<SavedPage>('/pages', { title: 'Intake', html: INTAKE_HTML, ...body });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body;
}
async function published(body: Record<string, unknown> = {}) {
  const { id, revision } = await draft(body);
  const done = await post<PublishedPage>(`/pages/${id}/publish`, { revision });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  return done.body;
}
const share = (page: string, body: Record<string, unknown> = {}, options: Options = {}) =>
  post<SharedPage>(`/pages/${page}/share`, body, options);
const edit = <T = SavedPage>(page: string, body: Record<string, unknown>) =>
  api<T>(`/pages/${page}`, { method: 'PATCH', body });
const rename = (id: string, name: string) =>
  app.request(`/v1/records/${id}`, {
    key: keys.owner,
    method: 'PATCH',
    body: { values: { name } },
  });
/** What a visitor of this address sees now. */
const visit = async (url: string) => {
  const response = await serve(new Request(url));
  return { status: response.status, html: await response.text() };
};

beforeAll(async () => {
  app = startTestApp(db);
  serve = pagesServer(app.sql, { origin: PAGES, appOrigin: APP });
  offline = pagesServer(app.sql, { appOrigin: APP });
  const main = await app.setupWorkspace(
    { name: 'Clinic', template: 'clinic' },
    {
      owner: { actor: { type: 'user', id: 'owner' }, scopes: ['admin'] },
      editor: { actor: { type: 'user', id: 'desk', name: 'Desk' }, scopes: ['read', 'write'] },
      agent: { actor: { type: 'agent', id: 'bot' }, scopes: ['read', 'write'] },
      viewer: { actor: { type: 'user', id: 'viewer' }, scopes: ['read'] },
    },
  );
  const other = await app.setupWorkspace(
    { name: 'Outside', template: 'clinic' },
    { outside: { actor: { type: 'user', id: 'outside' }, scopes: ['admin'] } },
  );
  workspaceId = main.workspace.id;
  keys = { ...main.keys, ...other.keys };
  await db.owner`update workspaces set settings = settings || '{"timeZone":"Asia/Jerusalem"}'
    where id = ${workspaceId}`;
  dana = await record('patient', { name: 'Dana Levi', emails: 'dana@example.test' });
  appointment = await record('appointment', {
    title: 'First visit',
    startsAt: '2027-01-12T08:00:00Z',
    status: 'scheduled',
    patient: dana,
  });
});

describe('drafts and versions', () => {
  it('publishes the reviewed revision and never changes a published version', async () => {
    const page = await draft();
    expect(page).toMatchObject({
      state: 'draft',
      revision: 1,
      version: null,
      unpublishedChanges: true,
      createdBy: { type: 'user', id: 'desk', name: 'Desk' },
      warnings: [],
    });
    const first = await post<PublishedPage>(
      `/pages/${page.id}/publish`,
      { revision: 1 },
      { key: keys.owner },
    );
    expect(first.body).toMatchObject({
      state: 'published',
      version: 1,
      unpublishedChanges: false,
      linkCount: 0,
    });
    // A lost response: publishing again makes no second copy.
    const retry = await post<PublishedPage>(`/pages/${page.id}/publish`, { revision: 1 });
    expect(retry.body.version).toBe(1);
    expect((await api<PageDetail>(`/pages/${page.id}`)).body.versions).toMatchObject([
      { version: 1, publishedBy: { id: 'owner' } },
    ]);

    const edited = await api<SavedPage>(`/pages/${page.id}`, {
      method: 'PATCH',
      body: { revision: 1, html: '<!doctype html><p>Two</p><img src="a.png">' },
    });
    expect(edited.body).toMatchObject({ revision: 2, version: 1, unpublishedChanges: true });
    expect(edited.body.warnings).toHaveLength(1);
    // Saving the same draft is no edit.
    const same = await api<SavedPage>(`/pages/${page.id}`, {
      method: 'PATCH',
      body: { revision: 2, title: 'Intake' },
    });
    expect(same.body.revision).toBe(2);
    for (const stale of [
      await api(`/pages/${page.id}`, { method: 'PATCH', body: { revision: 1, title: 'X' } }),
      await post(`/pages/${page.id}/publish`, { revision: 1 }),
    ])
      expect(stale).toMatchObject({
        status: 409,
        body: { error: { code: 'page_changed', details: { revision: 2 } } },
      });
    const old = await api<PageDetail>(`/pages/${page.id}?include=source&version=1`);
    expect(old.body.source).toMatchObject({ html: INTAKE_HTML, version: 1, revision: 1 });
    const now = await api<PageDetail>(`/pages/${page.id}?include=source`);
    expect(now.body.source).toMatchObject({ version: null, revision: 2 });
    expect((await api<PageDetail>(`/pages/${page.id}`)).body).not.toHaveProperty('source');
  });

  it('lets one of two simultaneous edits win', async () => {
    const { id } = await draft();
    const results = await Promise.all(
      ['A', 'B', 'C'].map((title) =>
        api(`/pages/${id}`, { method: 'PATCH', body: { revision: 1, title } }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
  });

  it('numbers simultaneous publishes of one revision once', async () => {
    const { id } = await draft();
    const results = await Promise.all(
      [1, 2, 3].map(() => post<PublishedPage>(`/pages/${id}/publish`, { revision: 1 })),
    );
    expect(results.map((r) => r.body.version)).toEqual([1, 1, 1]);
    expect((await api<PageDetail>(`/pages/${id}`)).body.versionCount).toBe(1);
  });

  it('creates one page per idempotency key and rejects bad sources', async () => {
    const body = { title: 'Once', html: '<p>1' };
    const headers = { 'idempotency-key': 'page-once' };
    const made = await Promise.all([1, 2, 3].map(() => post('/pages', body, { headers })));
    expect(new Set(made.map((r) => r.body.id)).size).toBe(1);
    expect((await post('/pages', { ...body, title: 'Other' }, { headers })).status).toBe(422);
    expect((await post('/pages', { title: 'Big', html: 'x'.repeat(524_289) })).status).toBe(413);
    expect((await post('/pages', { title: 'Max', html: 'x'.repeat(524_288) })).status).toBe(201);
    expect((await post('/pages', { title: 'Empty', html: ' ' })).status).toBe(422);
    const unstorable = ['a\0b', 'a\ud800'];
    for (const text of unstorable) {
      expect((await post('/pages', { title: text, html: 'x' })).status).toBe(400);
      const { id } = await draft();
      const edits = [{ oldText: 'Before', newText: text }];
      expect((await edit(id, { revision: 1, edits })).status).toBe(422);
    }
    expect((await post('/pages', { title: 'Extra', html: 'x', actor: 'me' })).status).toBe(400);
  });
});

describe('saving', () => {
  it('returns a preview of a well-filled record and opens it without a login', async () => {
    const page = await draft({ object: 'appointment', fields: ['title', 'startsAt', 'endsAt'] });
    expect(page).toMatchObject({
      object: 'appointment',
      fields: ['title', 'startsAt', 'endsAt'],
      preview: {
        record: { id: appointment, label: 'First visit' },
        data: {
          title: 'First visit',
          startsAt: '2027-01-12 10:00 GMT+02:00 (Asia/Jerusalem)',
        },
        empty: ['endsAt'],
        revision: 1,
      },
    });
    expect(page.openInRetainer).toMatch(
      new RegExp(`^https://app\\.test/app/w/[^/]+/pages/${page.id}$`),
    );
    expect(page.preview?.url).toMatch(/^https:\/\/pages\.test\/preview\/[\w-]{43}$/);
    expect((await visit(page.preview?.url ?? '')).html).toContain('First visit');
  });

  it('keeps previewing the record chosen last, until it is gone', async () => {
    const other = await record('patient', { name: 'Chosen Once' });
    const page = await draft({ ...INTAKE_FIELDS, record: other });
    expect(page.preview?.record?.id).toBe(other);
    const next = await edit(page.id, { revision: 1, title: 'Two' });
    expect(next.body.preview?.record?.id).toBe(other);
    await db.owner`update records set deleted_at = now() where id = ${other}`;
    const after = await edit(page.id, { revision: 2, title: 'Three' });
    expect(after.status).toBe(200);
    expect(after.body.preview?.record?.id).not.toBe(other);
    // Someone who only reads can look, at any record and version.
    await post(`/pages/${page.id}/publish`, { revision: 3 });
    const viewed = await post<PagePreview>(
      `/pages/${page.id}/preview`,
      { record: dana, version: 1 },
      { key: keys.viewer },
    );
    expect(viewed.body).toMatchObject({ version: 1, data: { name: 'Dana Levi' } });
    expect((await post(`/pages/${page.id}/preview`, { record: other })).status).toBe(404);
  });

  it('applies edits together or not at all', async () => {
    const page = await draft({ html: '<p>one</p><p>two</p>' });
    const refused = await edit<any>(page.id, {
      revision: 1,
      edits: [
        { oldText: 'one', newText: '1' },
        { oldText: '<p>', newText: '<b>' },
      ],
    });
    expect(refused).toMatchObject({
      status: 422,
      body: { error: { code: 'page_edit_failed', details: { edit: 1, reason: 'repeated' } } },
    });
    const saved = await edit(page.id, {
      revision: 1,
      edits: [
        { oldText: 'one', newText: '1' },
        { oldText: '<p>1</p>', newText: '<h1>1</h1>' },
      ],
      publish: true,
    });
    expect(saved.body).toMatchObject({ revision: 2, version: 1, state: 'published' });
    const { body } = await api<PageDetail>(`/pages/${page.id}?include=source&offset=4&length=6`);
    expect(body.source).toMatchObject({ html: '1</h1>', offset: 4, nextOffset: 10, length: 20 });
  });

  it('refuses fields a page cannot show, and names those it can', async () => {
    const body = { title: 'Bad', html: 'x' };
    const refused = await post('/pages', {
      ...body,
      object: 'appointment',
      fields: ['patient', 'nothing', 'title'],
    });
    expect(refused).toMatchObject({
      status: 422,
      body: { error: { code: 'invalid_page_fields' } },
    });
    const { issues } = refused.body.error.details;
    expect(issues).toHaveLength(2);
    expect(issues[0]).toMatchObject({
      field: 'patient',
      message: 'a page cannot show appointment.patient (relation)',
      allowed: expect.arrayContaining(['title', 'startsAt']),
    });
    for (const input of [
      { object: 'dragon', fields: [] },
      { object: 'patient' },
      { fields: ['name'] },
    ])
      expect(
        (await post('/pages', { ...body, ...input })).status,
        JSON.stringify(input),
      ).toBeGreaterThanOrEqual(400);
  });

  it('keeps the page’s names when a field is renamed', async () => {
    const field = { name: 'nickname', label: 'Nickname', type: 'text' };
    const change = (operations: unknown[]) =>
      app.request('/v1/schema/changes', { key: keys.owner, body: { operations } });
    expect((await change([{ op: 'create_field', object: 'patient', field }])).status).toBeLessThan(
      300,
    );
    const person = await record('patient', { name: 'Nick', nickname: 'Nicky' });
    const page = await published({ object: 'patient', fields: ['nickname'] });
    const { url } = (await share(page.id, { record: person })).body;
    const reload = () =>
      db.owner`update workspaces set schema_version = schema_version + 1 where id = ${workspaceId}`;
    // The owner of the tables stands in for an approved change.
    await db.owner`update fields set name = 'alias' where name = 'nickname'`;
    await reload();
    expect((await visit(url)).html).toContain('Nicky');
    const renamed = await edit(page.id, { revision: 1, fields: ['alias', 'name'] });
    expect(renamed.body).toMatchObject({
      fields: ['alias', 'name'],
      dataNames: { alias: 'nickname' },
      preview: { data: { nickname: expect.anything() } },
    });
    // Removed, the rest of the page still opens, and the next save says so.
    await db.owner`update fields set status = 'deprecated' where name = 'alias'`;
    await reload();
    expect((await visit(url)).status).toBe(200);
    const warned = await post<PublishedPage>(`/pages/${page.id}/publish`, { revision: 2 });
    expect(warned.body.warnings).toEqual([expect.stringContaining('"nickname" was removed')]);
  });
});

describe('links', () => {
  it('shows the record as it is now, and design changes only once published', async () => {
    const person = await record('patient', { name: 'Noa Bar' });
    const page = await draft(INTAKE_FIELDS);
    const link = await share(page.id, { record: person });
    // The first share publishes.
    expect(link.body).toMatchObject({
      status: 'active',
      data: { name: 'Noa Bar' },
      empty: [],
      unpublishedChanges: false,
      record: { id: person, record: { label: 'Noa Bar', object: 'patient' } },
      createdBy: { type: 'user', id: 'desk' },
    });
    expect(link.body.url).toMatch(/^https:\/\/pages\.test\/p\/[\w-]{43}$/);
    await rename(person, 'Noa Cohen');
    expect((await visit(link.body.url)).html).toContain('Noa Cohen');

    // A field added to the draft is not shown before it is published.
    await app.request(`/v1/records/${person}`, {
      key: keys.owner,
      method: 'PATCH',
      body: { values: { emails: 'private@example.test' } },
    });
    await edit(page.id, { revision: 1, fields: ['name', 'emails'] });
    expect((await visit(link.body.url)).html).not.toContain('private@example.test');
    const again = await share(page.id, { record: person });
    expect(again.body).toMatchObject({ url: link.body.url, unpublishedChanges: true });
    const live = await post<PublishedPage>(`/pages/${page.id}/publish`, { revision: 2 });
    expect(live.body.linkCount).toBe(1);
    expect((await visit(link.body.url)).html).toContain('private@example.test');
    await post(`/pages/${page.id}/use-version`, { version: 1 });
    expect((await visit(link.body.url)).html).not.toContain('private@example.test');
    expect((await api<PageDetail>(`/pages/${page.id}`)).body).toMatchObject({
      version: 1,
      revision: 2,
      unpublishedChanges: true,
    });
    // Publishing the draft again reuses its version.
    await post(`/pages/${page.id}/publish`, { revision: 2 });
    expect((await api<PageDetail>(`/pages/${page.id}`)).body).toMatchObject({ versionCount: 2 });
  });

  it('gives simultaneous shares one address, and hides it from lists', async () => {
    const page = await draft(INTAKE_FIELDS);
    const made = await Promise.all([1, 2, 3, 4].map(() => share(page.id, { record: dana })));
    expect(made.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(new Set(made.map((r) => r.body.url)).size).toBe(1);
    const token = made[0]?.body.url.split('/').at(-1) ?? '-';
    const listed = await api(`/pages/${page.id}/links`, { key: keys.viewer });
    expect(listed.body.items).toHaveLength(1);
    const fitting = await api(`/pages?record=${dana}`, { key: keys.viewer });
    expect(fitting.body.items.find((item: { id: string }) => item.id === page.id)).toMatchObject({
      link: { id: made[0]?.body.id, status: 'active' },
    });
    expect(JSON.stringify([listed.body, fitting.body])).not.toContain(token);
    const none = await api(`/pages?record=${appointment}`);
    expect(none.body.items.map((item: { id: string }) => item.id)).not.toContain(page.id);
  });

  it('stops a link for good, and makes a new address next time', async () => {
    const page = await draft();
    const first = await share(page.id);
    const stop = () => post<PageLink>(`/page-links/${first.body.id}/stop`, {}, { key: keys.owner });
    const stopped = await stop();
    expect(stopped.body).toMatchObject({ status: 'stopped', stoppedBy: { id: 'owner' } });
    expect((await stop()).body.stoppedAt).toBe(stopped.body.stoppedAt);
    expect((await visit(first.body.url)).status).toBe(404);
    // Copying a link from a list that is out of date never brings it back.
    const copied = await post(`/pages/${page.id}/share`, { existing: true });
    expect(copied).toMatchObject({ status: 409, body: { error: { code: 'page_link_closed' } } });
    const second = await share(page.id);
    expect(second.body.url).not.toBe(first.body.url);
    expect((await visit(second.body.url)).status).toBe(200);
    const copy = await post<SharedPage>(`/pages/${page.id}/share`, { existing: true });
    expect(copy.body.url).toBe(second.body.url);
    // Nor does it publish a page nobody has.
    const unseen = await draft();
    expect((await post(`/pages/${unseen.id}/share`, { existing: true })).status).toBe(409);
    expect((await api<PageDetail>(`/pages/${unseen.id}`)).body.state).toBe('draft');
  });

  it('follows a merge, closes with a deleted record and returns with it', async () => {
    const [kept, merged] = [
      await record('patient', { name: 'Maya Keep' }),
      await record('patient', { name: 'Maya Dup' }),
    ];
    const page = await draft(INTAKE_FIELDS);
    const [a, b] = [
      await share(page.id, { record: kept }),
      await share(page.id, { record: merged }),
    ];
    const combined = await app.request(`/v1/records/${kept}/merge`, {
      key: keys.editor,
      body: { recordId: merged },
    });
    expect(combined.status, JSON.stringify(combined.body)).toBe(200);
    for (const { body } of [a, b]) expect((await visit(body.url)).html).toContain('Maya Dup');
    for (const id of [kept, merged])
      expect((await share(page.id, { record: id })).body.url).toBe(a.body.url);

    const states = async () =>
      (await api(`/pages/${page.id}/links`)).body.items.map((link: PageLink) => link.status);
    expect(await states()).toEqual(['active', 'active']);
    // Both links go by the name the merged record has now.
    const { body: found } = await api(`/pages/${page.id}/links?query=maya%20dup`);
    expect(found.items).toHaveLength(2);
    expect((await api(`/pages/${page.id}/links?query=Keep`)).body.items).toEqual([]);
    await db.owner`update records set deleted_at = now() where id = ${kept}`;
    expect((await visit(a.body.url)).status).toBe(404);
    expect(await states()).toEqual(['paused', 'paused']);
    // Nothing opens, and there is no other record type to warn about.
    const { revision } = (await api<PageDetail>(`/pages/${page.id}`)).body;
    const live = await post<PublishedPage>(`/pages/${page.id}/publish`, { revision });
    expect(live.body).toMatchObject({ linkCount: 0, warnings: [] });
    expect((await share(page.id, { record: kept })).status).toBe(404);
    await db.owner`update records set deleted_at = null where id = ${kept}`;
    expect((await visit(a.body.url)).status).toBe(200);

    // Stopping either address closes both: they open the same person.
    expect((await post(`/page-links/${a.body.id}/stop`)).status).toBe(200);
    for (const { body } of [a, b]) expect((await visit(body.url)).status).toBe(404);
    const again = await share(page.id, { record: merged });
    expect([a.body.url, b.body.url]).not.toContain(again.body.url);
    expect((await visit(again.body.url)).status).toBe(200);
  });

  it('always lists the live version, however old', async () => {
    const { id } = await published();
    await db.owner`
      insert into page_versions (workspace_id, page_id, version, title, html, fields, object_id, revision, published_by)
      select workspace_id, page_id, n, title, html, fields, object_id, revision, published_by
      from page_versions, generate_series(2, 120) n where page_id = ${id}`;
    const { body } = await api<PageDetail>(`/pages/${id}`);
    expect(body.version).toBe(1);
    expect(body.versions.map(({ version }) => version)).toEqual([
      ...Array.from({ length: 100 }, (_, index) => 120 - index),
      1,
    ]);
  });

  it('says what a link needs', async () => {
    const filled = await draft(INTAKE_FIELDS);
    const plain = await published();
    const foreign = await record('patient', { name: 'Outside' }, keys.outside);
    for (const [page, body, status, code] of [
      [filled.id, {}, 422, 'page_record_required'],
      [filled.id, { record: appointment }, 422, 'invalid_page_record'],
      [filled.id, { record: foreign }, 404, 'not_found'],
      [plain.id, { record: dana }, 400, undefined],
    ] as const) {
      const refused = await share(page, body);
      expect(refused.status, JSON.stringify(refused.body)).toBe(status);
      if (code) expect(refused.body).toMatchObject({ error: { code } });
    }
    // Nothing was published by a refused share.
    expect((await api<PageDetail>(`/pages/${filled.id}`)).body.state).toBe('draft');
    await post(`/pages/${plain.id}/unpublish`);
    expect(await share(plain.id)).toMatchObject({
      status: 409,
      body: { error: { code: 'page_not_published' } },
    });
  });

  it('closes links that no longer fit, and warns about them', async () => {
    const page = await draft(INTAKE_FIELDS);
    const { url } = (await share(page.id, { record: dana })).body;
    const changed = await edit(page.id, {
      revision: 1,
      object: 'appointment',
      fields: ['title'],
      publish: true,
    });
    expect(changed.body.warnings).toEqual([expect.stringContaining('do not open')]);
    const [listed] = (await api(`/pages/${page.id}/links`)).body.items;
    expect(listed.status).toBe('paused');
    expect((await visit(url)).status).toBe(404);
    // Made the same for everyone, the page opens on the link again, and sharing it returns it.
    await edit(page.id, { revision: 2, object: null, publish: true });
    expect((await visit(url)).status).toBe(200);
    expect((await share(page.id, { record: dana })).body.url).toBe(url);
    expect((await share(page.id, { record: appointment })).status).toBe(400);
    const { versions } = (await api<PageDetail>(`/pages/${page.id}`)).body;
    expect(versions.map(({ object }) => object)).toEqual([null, 'appointment', 'patient']);
    await post(`/pages/${page.id}/use-version`, { version: 1 });
    expect((await visit(url)).status).toBe(200);
  });

  it('finds links by name, and counts the open ones on every page', async () => {
    const page = await draft(INTAKE_FIELDS);
    const listed = async () =>
      (await api('/pages')).body.items.find((item: { id: string }) => item.id === page.id);
    expect(await listed()).toMatchObject({ linkCount: 0, submissionCount: 0 });
    const people = ['Rina 100% Sure', 'Rina Bar', 'Gil Tal'];
    const links: SharedPage[] = [];
    for (const name of people)
      links.push((await share(page.id, { record: await record('patient', { name }) })).body);
    const names = async (query: string) =>
      (await api(`/pages/${page.id}/links?${query}`)).body.items.map(
        (link: PageLink) => link.record?.record?.label,
      );
    expect(await names('query=rina')).toEqual(['Rina Bar', 'Rina 100% Sure']);
    // A wildcard is only a character, and a blank search is none.
    expect(await names('query=%25')).toEqual(['Rina 100% Sure']);
    expect(await names('query=%20')).toHaveLength(3);
    const { body: first } = await api(`/pages/${page.id}/links?query=rina&limit=1`);
    expect(await names(`query=rina&limit=1&cursor=${first.nextCursor}`)).toEqual([
      'Rina 100% Sure',
    ]);
    expect((await api(`/pages/${page.id}/links?cursor=${first.nextCursor}`)).status).toBe(400);
    await post(`/page-links/${links[0]?.id}/stop`);
    expect(await listed()).toMatchObject({ linkCount: 2 });
    expect((await api<PageDetail>(`/pages/${page.id}`)).body.linkCount).toBe(2);
  });

  it('pages through links in a stable order', async () => {
    const page = await draft(INTAKE_FIELDS);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const person = await record('patient', { name: `Person ${i}` });
      ids.unshift((await share(page.id, { record: person })).body.id);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const next: string = cursor ? `&cursor=${cursor}` : '';
      const { body } = await api(`/pages/${page.id}/links?limit=2${next}`);
      seen.push(...body.items.map((item: { id: string }) => item.id));
      cursor = body.nextCursor;
    } while (cursor);
    expect(seen).toEqual(ids);
    const { body } = await api(`/pages/${page.id}/links?limit=2`);
    expect((await api(`/pages?cursor=${body.nextCursor}`)).body.error.code).toBe('invalid_cursor');
  });
});

describe('access', () => {
  it('needs write for every change and keeps workspaces apart', async () => {
    const page = await published();
    const link = await share(page.id);
    const writes: [string, string, unknown?][] = [
      ['POST', '/pages', { title: 'x', html: 'x' }],
      ['PATCH', `/pages/${page.id}`, { revision: 1, title: 'x' }],
      ['DELETE', `/pages/${page.id}`],
      ['POST', `/pages/${page.id}/restore`, {}],
      ['POST', `/pages/${page.id}/use-version`, { version: 1 }],
      ['POST', `/pages/${page.id}/publish`, { revision: 1 }],
      ['POST', `/pages/${page.id}/unpublish`, {}],
      ['POST', `/pages/${page.id}/share`, {}],
      ['POST', `/page-links/${link.body.id}/stop`, {}],
    ];
    for (const [method, path, body] of writes) {
      const viewer = await api(path, { key: keys.viewer, method, body });
      expect(viewer.status, `${method} ${path}`).toBe(403);
      if (path === '/pages') continue;
      const outside = await api(path, { key: keys.outside, method, body });
      expect(outside.status, `${method} ${path}`).toBe(404);
    }
    for (const path of [`/pages/${page.id}`, `/pages/${page.id}/links`]) {
      expect((await api(path, { key: keys.viewer })).status).toBe(200);
      expect((await api(path, { key: keys.outside })).status).toBe(404);
    }
    expect((await api('/pages', { key: keys.outside })).body.items).toEqual([]);
    expect((await api(`/pages/${page.id}`)).body.state).toBe('published');
  });

  it('lets an agent do all of it, with no person in between', async () => {
    const asAgent = { key: keys.agent };
    const made = await post<SavedPage>(
      '/pages',
      { title: 'By an agent', html: INTAKE_HTML, ...INTAKE_FIELDS, publish: true },
      asAgent,
    );
    expect(made.body).toMatchObject({ state: 'published', version: 1, createdBy: { id: 'bot' } });
    const link = await share(made.body.id, { record: dana }, asAgent);
    expect((await visit(link.body.url)).html).toContain('Dana Levi');
    for (const [path, body] of [
      ['use-version', { version: 1 }],
      ['unpublish', {}],
      ['publish', { revision: 1 }],
    ] as const)
      expect((await post(`/pages/${made.body.id}/${path}`, body, asAgent)).status, path).toBe(200);
  });

  it('refuses extension credentials outright', async () => {
    await expect(
      createPageFor(
        { sql: app.sql, origin: PAGES },
        {
          workspaceId,
          actor: { type: 'integration', id: 'x' },
          scopes: ['read', 'write'],
          installation: {} as never,
        },
        { title: 'x', html: 'x' },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('confines every table to its workspace in Postgres itself', async () => {
    const page = await published();
    await share(page.id);
    await post(`/pages/${page.id}/preview`);
    const [other] = await db.owner<{ id: string }[]>`
      select id from workspaces where id <> ${workspaceId} and name = 'Outside'`;
    const tables = ['pages', 'page_versions', 'page_links', 'page_previews', 'page_submissions'];
    for (const table of tables) {
      expect(await app.sql`select 1 from ${app.sql(table)}`).toHaveLength(0);
      const seen = await inWorkspace(
        app.sql,
        other?.id ?? '',
        (tx) => tx`select 1 from ${tx(table)}`,
      );
      expect(seen, table).toHaveLength(0);
    }
    await expect(
      inWorkspace(
        app.sql,
        workspaceId,
        (tx) => tx`update page_versions set html = 'x' where page_id = ${page.id}`,
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('deletion', () => {
  it('hides a page, restores it unpublished, and stops at 30 days', async () => {
    const page = await published();
    const link = await share(page.id);
    const gone = await api<DeletedPage>(`/pages/${page.id}`, { method: 'DELETE' });
    expect(gone.body).toMatchObject({ affected: { links: 1, submissions: 0 } });
    expect(Date.parse(gone.body.restoreBy) - Date.parse(gone.body.deletedAt)).toBe(30 * 86_400_000);
    const again = await api<DeletedPage>(`/pages/${page.id}`, { method: 'DELETE' });
    expect(again.body.deletedAt).toBe(gone.body.deletedAt);
    for (const path of [`/pages/${page.id}`, `/pages/${page.id}/links`])
      expect((await api(path)).status).toBe(404);
    const listed = async (query = '') =>
      (await api(`/pages${query}`)).body.items.map((item: { id: string }) => item.id);
    expect(await listed()).not.toContain(page.id);
    expect(await listed('?deleted=true')).toContain(page.id);

    const back = await post<PageDetail>(`/pages/${page.id}/restore`);
    expect(back.body).toMatchObject({ id: page.id, state: 'unpublished', version: 1 });
    expect((await api(`/pages/${page.id}/links`)).body.items).toMatchObject([
      { id: link.body.id, status: 'paused' },
    ]);

    await api(`/pages/${page.id}`, { method: 'DELETE' });
    await db.owner`update pages set deleted_at = now() - interval '30 days 1 second' where id = ${page.id}`;
    expect((await post(`/pages/${page.id}/restore`)).body.error.code).toBe('restore_expired');
    expect(await listed('?deleted=true')).not.toContain(page.id);
  });
});

describe('two hosts', () => {
  it('serves the app and pages on their own names only', async () => {
    const status = async (url: string, headers: Record<string, string> = {}) =>
      (await serve(new Request(url, { headers }))).status;
    expect(await status(`${APP}/health`)).toBe(200);
    expect(await status(`${PAGES}/thanks`)).toBe(200);
    for (const path of ['/p/x', '/preview/x', '/thanks'])
      expect(await status(`${APP}${path}`), path).toBe(404);
    // Cookies ignore the port, and a name may end in a dot: neither reaches the app.
    for (const host of [PAGES, `${PAGES}:8443`, 'https://pages.test.', 'https://PAGES.TEST'])
      for (const path of ['/health', '/v1/me', '/mcp', '/app/', '/account'])
        expect(await status(`${host}${path}`), `${host}${path}`).toBe(404);
    // A forwarded name decides nothing.
    expect(await status(`${APP}/health`, { 'x-forwarded-host': 'pages.test' })).toBe(200);
  });
});

describe('without a Pages origin', () => {
  it('keeps drafts working and explains what is missing', async () => {
    const page = await published();
    const [link] = await db.owner`insert into page_links
        (workspace_id, page_id, token, submit_ref, submit_key, created_by)
      values (${workspaceId}, ${page.id}, 't', 'r', 'k', '{"type":"user","id":"o"}')
      returning id`;
    for (const [path, body] of [
      [`/pages/${page.id}/preview`, {}],
      [`/pages/${page.id}/publish`, { revision: 1 }],
      [`/pages/${page.id}/share`, {}],
    ] as const) {
      const refused = await api(path, { body }, offline);
      expect(refused).toMatchObject({
        status: 422,
        body: { error: { code: 'pages_not_configured' } },
      });
      expect(refused.body.error.message).toContain('RETAINER_PAGES_ORIGIN');
    }
    expect(await api('/pages', { body: { title: 'x', html: 'x' } }, offline)).toMatchObject({
      status: 201,
      body: { preview: null },
    });
    expect((await api('/page-submissions', {}, offline)).status).toBe(200);
    expect((await api(`/page-links/${link?.id}/stop`, { body: {} }, offline)).status).toBe(200);
  });

  it('tells the web app whether Pages is set up, and serves no page', async () => {
    const available = async (server: typeof serve) =>
      (await api('/me', {}, server)).body.pagesAvailable;
    expect(await available(serve)).toBe(true);
    expect(await available(offline)).toBeUndefined();
    for (const host of [APP, PAGES])
      for (const path of ['/p/x', '/preview/x', '/thanks'])
        expect((await offline(new Request(`${host}${path}`))).status).toBe(404);
  });

  it('accepts only a separate, secure origin', () => {
    const config = (RETAINER_PAGES_ORIGIN: string) =>
      loadConfig({
        DATABASE_URL: db.url,
        RETAINER_PUBLIC_ORIGIN: 'https://app.test',
        RETAINER_PAGES_ORIGIN,
      }).RETAINER_PAGES_ORIGIN;
    expect(config('')).toBeUndefined();
    expect(config('https://pages.test/')).toBe('https://pages.test');
    expect(config('http://pages.localhost:8787')).toBe('http://pages.localhost:8787');
    // Without a public origin the app is on localhost, so Pages can't take that name.
    expect(() =>
      loadConfig({ DATABASE_URL: db.url, RETAINER_PAGES_ORIGIN: 'http://localhost:8787' }),
    ).toThrow('RETAINER_PAGES_ORIGIN');
    for (const bad of [
      'https://app.test',
      'https://app.test:8443',
      'https://app.test.',
      'http://pages.test',
      'https://pages.test/x',
    ])
      expect(() => config(bad), bad).toThrow('RETAINER_PAGES_ORIGIN');
  });
});
