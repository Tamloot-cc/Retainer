import type {
  DeletedPage,
  PageDetail,
  PageLinkDetail,
  PagePreview,
  PublishedPage,
  SavedPage,
} from '@retainer/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { inWorkspace } from '../../src/db/tx.js';
import { createPage as createPageFor } from '../../src/pages/service.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import {
  INTAKE_HTML,
  INTAKE_PARAMETERS,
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
      unpublishedEdits: true,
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
      unpublishedEdits: false,
      resumedLinks: [],
      versions: [{ version: 1, publishedBy: { id: 'owner' } }],
    });
    // A lost response: publishing again makes no second copy.
    const retry = await post<PublishedPage>(`/pages/${page.id}/publish`, { revision: 1 });
    expect(retry.body.versions).toEqual(first.body.versions);

    const edited = await api<SavedPage>(`/pages/${page.id}`, {
      method: 'PATCH',
      body: { revision: 1, html: '<!doctype html><p>Two</p><img src="a.png">' },
    });
    expect(edited.body).toMatchObject({ revision: 2, version: 1, unpublishedEdits: true });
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
      await post(`/pages/${page.id}/preview`, { revision: 1 }),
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
    expect(results.map((r) => r.body.versionCount)).toEqual([1, 1, 1]);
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
      const parameters = [{ key: 'a', label: text, type: 'text' }];
      expect((await post('/pages', { title: 'P', html: 'x', parameters })).status).toBe(400);
      const { id } = await published();
      const label = { version: 1, label: text };
      expect((await post(`/pages/${id}/links`, label)).status).toBe(400);
      const inputs = { version: 1, inputs: { a: [text] } };
      expect((await post(`/pages/${id}/links`, inputs)).status).toBe(422);
    }
    expect((await post('/pages', { title: 'Extra', html: 'x', actor: 'me' })).status).toBe(400);
  });
});

describe('personalization', () => {
  it('stores stable field identities and shows names back', async () => {
    const page = await draft({ parameters: INTAKE_PARAMETERS });
    const { body } = await api<PageDetail>(`/pages/${page.id}?include=source`);
    expect(body.source?.parameters).toEqual([
      { ...INTAKE_PARAMETERS[0], object: 'patient', required: true },
      INTAKE_PARAMETERS[1],
    ]);
    const [row] = await db.owner`select parameters from pages where id = ${page.id}`;
    expect(row?.parameters[0]).toMatchObject({
      objectId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    const refused = await post('/pages', {
      title: 'Bad',
      html: 'x',
      parameters: [
        { ...INTAKE_PARAMETERS[0], object: 'dragon' },
        {
          key: 'visit',
          label: 'Visit',
          type: 'record',
          object: 'appointment',
          fields: { who: 'patient', what: 'nothing' },
        },
      ],
    });
    expect(refused).toMatchObject({
      status: 422,
      body: { error: { code: 'invalid_page_parameters' } },
    });
    const { issues } = refused.body.error.details;
    expect(issues).toHaveLength(3);
    expect(issues[1]).toMatchObject({
      input: 'visit',
      field: 'patient',
      message: 'a page cannot show appointment.patient (relation)',
      allowed: expect.arrayContaining(['title', 'startsAt']),
    });
  });

  it('issues exactly the reviewed data, and keeps it when the record changes', async () => {
    const person = await record('patient', { name: 'Noa Bar', emails: 'noa@example.test' });
    const page = await published({
      parameters: [
        ...INTAKE_PARAMETERS,
        {
          key: 'visit',
          label: 'Visit',
          type: 'record',
          object: 'appointment',
          fields: { when: 'startsAt', state: 'status', ends: 'endsAt' },
        },
      ],
    });
    const inputs = { patient: person, time: '10:00', visit: appointment };
    const data = {
      name: 'Noa Bar',
      time: '10:00',
      when: '2027-01-12 10:00 GMT+02:00 (Asia/Jerusalem)',
      state: 'Scheduled',
    };
    const preview = await post<PagePreview>(`/pages/${page.id}/preview`, { version: 1, inputs });
    expect(preview.body).toMatchObject({ data, version: 1 });
    expect(preview.body.url).toMatch(/^https:\/\/pages\.test\/preview\/[\w-]{43}$/);

    const link = await post<PageLinkDetail>(`/pages/${page.id}/links`, {
      version: 1,
      inputs,
      label: 'Front desk',
      expiresAt: '2099-01-01T00:00:00Z',
    });
    expect(link.status, JSON.stringify(link.body)).toBe(201);
    expect(link.body).toMatchObject({
      data,
      mode: 'personalized',
      status: 'active',
      label: 'Front desk',
      createdBy: { type: 'user', id: 'desk' },
      recipient: {
        id: person,
        parameter: 'patient',
        record: { id: person, label: 'Noa Bar', object: 'patient' },
      },
      context: [{ id: appointment, parameter: 'visit' }],
    });
    expect(link.body.data).toEqual(data);
    await app.request(`/v1/records/${person}`, {
      key: keys.owner,
      method: 'PATCH',
      body: { values: { name: 'Noa Cohen' } },
    });
    expect((await api<PageLinkDetail>(`/page-links/${link.body.id}`)).body.data).toEqual(data);
  });

  it('reports every bad input at once and issues nothing', async () => {
    const page = await published({
      parameters: [
        ...INTAKE_PARAMETERS,
        { key: 'count', label: 'Count', type: 'number', required: true },
        { key: 'ok', label: 'OK', type: 'boolean', required: true },
        { key: 'day', label: 'Day', type: 'date' },
      ],
    });
    const refused = await post(`/pages/${page.id}/links`, {
      version: 1,
      inputs: { patient: appointment, time: '', count: '4', day: '2027-02-30', extra: 1 },
      recipient: dana,
    });
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.issues.map((i: { input: string }) => i.input).sort()).toEqual(
      ['count', 'day', 'extra', 'ok', 'patient', 'recipient', 'time'],
    );
    const foreign = await record('patient', { name: 'Outside' }, keys.outside);
    const isolated = await post(`/pages/${page.id}/links`, {
      version: 1,
      inputs: { patient: foreign, time: '1', count: 0, ok: false },
    });
    expect(isolated.status).toBe(422);
    const good = await post<PageLinkDetail>(`/pages/${page.id}/links`, {
      version: 1,
      inputs: { patient: dana, time: '1', count: 0, ok: false },
    });
    expect(good.body.data).toEqual({ name: 'Dana Levi', time: '1', count: 0, ok: false });
    const [links] =
      await db.owner`select count(*)::int as n from page_links where page_id = ${page.id}`;
    expect(links?.n).toBe(1);
  });

  it('takes any JSON object, a recipient and context without a declaration', async () => {
    const page = await published();
    const inputs = { report: { rows: [1, null, { a: '</script>' }] } };
    const link = await post<PageLinkDetail>(`/pages/${page.id}/links`, {
      version: 1,
      inputs,
      recipient: dana,
      context: [appointment, dana],
    });
    expect(link.body).toMatchObject({ data: inputs, recipient: { id: dana } });
    expect(link.body.context.map((c) => c.id)).toEqual([appointment]);
    const open = await post<PageLinkDetail>(`/pages/${page.id}/links`, { version: 1 });
    expect(open.body).toMatchObject({ data: {}, mode: 'public', recipient: null, context: [] });
    const heavy = { version: 1, inputs: { a: 'x'.repeat(33_000) } };
    expect((await post(`/pages/${page.id}/links`, heavy)).status).toBe(413);
  });

  it('refuses to publish or issue once a mapped field is gone', async () => {
    const field = { name: 'nickname', label: 'Nickname', type: 'text' };
    const change = (operations: unknown[]) =>
      app.request('/v1/schema/changes', { key: keys.owner, body: { operations } });
    const added = await change([{ op: 'create_field', object: 'patient', field }]);
    expect(added.status, JSON.stringify(added.body)).toBeLessThan(300);
    const page = await published({
      parameters: [{ ...INTAKE_PARAMETERS[0], fields: { nick: 'nickname' } }],
    });
    // The owner of the tables stands in for an approved destructive change.
    await db.owner`update fields set status = 'deprecated' where name = 'nickname'`;
    await db.owner`update workspaces set schema_version = schema_version + 1 where id = ${workspaceId}`;
    for (const result of [
      await post(`/pages/${page.id}/links`, { version: 1, inputs: { patient: dana } }),
      await post(`/pages/${page.id}/publish`, { revision: 1 }),
    ])
      expect(result).toMatchObject({
        status: 422,
        body: { error: { code: 'invalid_page_parameters' } },
      });
  });
});

describe('links', () => {
  it('returns the same link for one key and hides addresses by default', async () => {
    const page = await published();
    const headers = { 'idempotency-key': 'link-once' };
    const made = await Promise.all(
      [1, 2, 3].map(() =>
        post<PageLinkDetail>(`/pages/${page.id}/links`, { version: 1 }, { headers }),
      ),
    );
    const [link] = made.map((r) => r.body);
    if (!link) throw new Error('no link');
    expect(new Set(made.map((r) => r.body.url)).size).toBe(1);
    expect(link.url).toMatch(/^https:\/\/pages\.test\/p\/[\w-]{43}$/);
    const token = link.url?.split('/').at(-1) ?? '';

    const listed = await api(`/pages/${page.id}/links`, { key: keys.viewer });
    expect(listed.body.items).toHaveLength(1);
    const plain = await api(`/page-links/${link.id}`, { key: keys.viewer });
    expect(JSON.stringify([listed.body, plain.body])).not.toContain(token);
    expect((await api(`/page-links/${link.id}?include=url`, { key: keys.viewer })).status).toBe(
      403,
    );
    expect((await api(`/page-links/${link.id}?include=url`)).body.url).toBe(link.url);
    const stored = await db.owner`select result from idempotency_keys where key = 'link-once'`;
    expect(stored[0]?.result).toEqual({ id: link.id });

    const revoked = await post<PageLinkDetail>(`/page-links/${link.id}/revoke`, undefined, {
      key: keys.owner,
    });
    expect(revoked.body).toMatchObject({ status: 'revoked', revokedBy: { id: 'owner' } });
    // A replay reads the link as it is now.
    const replay = await post(`/pages/${page.id}/links`, { version: 1 }, { headers });
    expect(replay.body).toMatchObject({ id: link.id, status: 'revoked' });
    expect(replay.body).not.toHaveProperty('url');
    const again = await post<PageLinkDetail>(`/page-links/${link.id}/revoke`);
    expect(again.body.revokedAt).toBe(revoked.body.revokedAt);
  });

  it('refuses superseded versions, paused pages and past expiries', async () => {
    const page = await published();
    await api(`/pages/${page.id}`, { method: 'PATCH', body: { revision: 1, title: 'Two' } });
    await post(`/pages/${page.id}/publish`, { revision: 2 });
    expect(await post(`/pages/${page.id}/links`, { version: 1 })).toMatchObject({
      status: 409,
      body: { error: { code: 'page_version_superseded', details: { version: 2 } } },
    });
    const past = { version: 2, expiresAt: '2020-01-01T00:00:00Z' };
    expect((await post(`/pages/${page.id}/links`, past)).status).toBe(400);
    await post(`/pages/${page.id}/unpublish`);
    expect(await post(`/pages/${page.id}/links`, { version: 2 })).toMatchObject({
      status: 409,
      body: { error: { code: 'page_not_published' } },
    });
  });

  it('refuses a link whose records changed since it was reviewed', async () => {
    const noa = await record('patient', { name: 'Noa Bar' });
    const page = await published({ parameters: INTAKE_PARAMETERS });
    const input = { version: 1, inputs: { patient: noa, time: '10:00' } };
    const review = async () =>
      (await post(`/pages/${page.id}/preview`, input)).body.data as Record<string, unknown>;
    const reviewed = await review();
    await app.request(`/v1/records/${noa}`, {
      method: 'PATCH',
      key: keys.owner,
      body: { values: { name: 'Noa Barak' } },
    });
    expect(await post(`/pages/${page.id}/links`, { ...input, reviewed })).toMatchObject({
      status: 409,
      body: { error: { code: 'page_data_changed' } },
    });
    expect((await api(`/pages/${page.id}/links`)).body.items).toEqual([]);
    const fresh = await review();
    expect(fresh).not.toEqual(reviewed);
    expect(await post(`/pages/${page.id}/links`, { ...input, reviewed: fresh })).toMatchObject({
      status: 201,
      body: { data: fresh },
    });
  });

  it('pages through links in a stable order', async () => {
    const page = await published();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++)
      ids.unshift((await post(`/pages/${page.id}/links`, { version: 1 })).body.id);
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
    const link = await post<PageLinkDetail>(`/pages/${page.id}/links`, { version: 1 });
    const writes: [string, string, unknown?][] = [
      ['POST', '/pages', { title: 'x', html: 'x' }],
      ['PATCH', `/pages/${page.id}`, { revision: 1, title: 'x' }],
      ['DELETE', `/pages/${page.id}`],
      ['POST', `/pages/${page.id}/restore`, {}],
      ['POST', `/pages/${page.id}/preview`, {}],
      ['POST', `/pages/${page.id}/publish`, { revision: 1 }],
      ['POST', `/pages/${page.id}/unpublish`, {}],
      ['POST', `/pages/${page.id}/links`, { version: 1 }],
      ['POST', `/page-links/${link.body.id}/revoke`, {}],
    ];
    for (const [method, path, body] of writes) {
      const viewer = await api(path, { key: keys.viewer, method, body });
      expect(viewer.status, `${method} ${path}`).toBe(403);
      if (path === '/pages') continue;
      const outside = await api(path, { key: keys.outside, method, body });
      expect(outside.status, `${method} ${path}`).toBe(404);
    }
    for (const path of [
      `/pages/${page.id}`,
      `/pages/${page.id}/links`,
      `/page-links/${link.body.id}`,
    ]) {
      expect((await api(path, { key: keys.viewer })).status).toBe(200);
      expect((await api(path, { key: keys.outside })).status).toBe(404);
    }
    expect((await api('/pages', { key: keys.outside })).body.items).toEqual([]);
    expect((await api(`/pages/${page.id}`)).body.state).toBe('published');
  });

  it('leaves going public to people when no person stands behind an agent', async () => {
    const page = await published();
    const link = await post<PageLinkDetail>(`/pages/${page.id}/links`, { version: 1 });
    const asAgent = { key: keys.agent };
    for (const refused of [
      await post(`/pages/${page.id}/publish`, { revision: 1 }, asAgent),
      await post(`/pages/${page.id}/links`, { version: 1 }, asAgent),
      await api(`/page-links/${link.body.id}?include=url`, asAgent),
    ])
      expect(refused).toMatchObject({ status: 403, body: { error: { code: 'trust_required' } } });
    // Everything that can be undone, or that closes a page, stays ordinary.
    const edit = { ...asAgent, method: 'PATCH', body: { revision: 1, title: 'By an agent' } };
    for (const allowed of [
      await api(`/pages/${page.id}`, edit),
      await post(`/pages/${page.id}/preview`, {}, asAgent),
      await post(`/page-links/${link.body.id}/revoke`, {}, asAgent),
      await post(`/pages/${page.id}/unpublish`, {}, asAgent),
      await api(`/pages/${page.id}`, { ...asAgent, method: 'DELETE' }),
      await post(`/pages/${page.id}/restore`, {}, asAgent),
    ])
      expect(allowed.status, JSON.stringify(allowed.body)).toBeLessThan(300);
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
    await post(`/pages/${page.id}/links`, { version: 1, recipient: dana });
    await post(`/pages/${page.id}/preview`);
    const [other] = await db.owner<{ id: string }[]>`
      select id from workspaces where id <> ${workspaceId} and name = 'Outside'`;
    const tables = [
      'pages',
      'page_versions',
      'page_links',
      'page_link_records',
      'page_previews',
      'page_submissions',
    ];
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
    const link = await post<PageLinkDetail>(`/pages/${page.id}/links`, { version: 1 });
    const gone = await api<DeletedPage>(`/pages/${page.id}`, { method: 'DELETE' });
    expect(gone.body).toMatchObject({ affected: { links: 1, submissions: 0 } });
    expect(Date.parse(gone.body.restoreBy) - Date.parse(gone.body.deletedAt)).toBe(30 * 86_400_000);
    const again = await api<DeletedPage>(`/pages/${page.id}`, { method: 'DELETE' });
    expect(again.body.deletedAt).toBe(gone.body.deletedAt);
    for (const path of [
      `/pages/${page.id}`,
      `/pages/${page.id}/links`,
      `/page-links/${link.body.id}`,
    ])
      expect((await api(path)).status).toBe(404);
    const listed = async (query = '') =>
      (await api(`/pages${query}`)).body.items.map((item: { id: string }) => item.id);
    expect(await listed()).not.toContain(page.id);
    expect(await listed('?deleted=true')).toContain(page.id);

    const back = await post<PageDetail>(`/pages/${page.id}/restore`);
    expect(back.body).toMatchObject({ id: page.id, state: 'unpublished', version: 1 });
    expect((await api(`/page-links/${link.body.id}`)).body.status).toBe('paused');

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
        (workspace_id, page_id, version, token, submit_ref, submit_key, data, created_by)
      values (${workspaceId}, ${page.id}, 1, 't', 'r', 'k', '{}', '{"type":"user","id":"o"}')
      returning id`;
    for (const [path, body] of [
      [`/pages/${page.id}/preview`, {}],
      [`/pages/${page.id}/publish`, { revision: 1 }],
      [`/pages/${page.id}/links`, { version: 1 }],
    ] as const) {
      const refused = await api(path, { body }, offline);
      expect(refused).toMatchObject({
        status: 422,
        body: { error: { code: 'pages_not_configured' } },
      });
      expect(refused.body.error.message).toContain('RETAINER_PAGES_ORIGIN');
    }
    expect((await api('/pages', { body: { title: 'x', html: 'x' } }, offline)).status).toBe(201);
    expect((await api('/page-submissions', {}, offline)).status).toBe(200);
    expect((await api(`/page-links/${link?.id}/revoke`, { body: {} }, offline)).status).toBe(200);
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
