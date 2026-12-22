import type {
  PageLinkDetail,
  PagePreview,
  PageSubmission,
  PageSubmissionDetail,
  PublishedPage,
  SavedPage,
} from '@retainer/shared';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createPagesApp } from '../../src/api/pages-host.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { holdLock, lockWaiters, useTestDatabase } from '../helpers/db.js';
import { INTAKE_HTML, INTAKE_PARAMETERS, pagesServer } from '../helpers/pages.js';

const db = useTestDatabase();
const APP = 'https://app.test';
const PAGES = 'https://pages.test';
const FORM = 'application/x-www-form-urlencoded';
let app: TestApp;
let serve: ReturnType<typeof pagesServer>;
let keys: Record<'editor' | 'viewer' | 'outside', string>;
let dana: string;
let noa: string;

async function api<T = any>(
  path: string,
  options: { key?: string; method?: string; body?: unknown } = {},
) {
  const response = await serve(
    new Request(`${APP}/v1${path}`, {
      method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
      headers: {
        authorization: `Bearer ${options.key ?? keys.editor}`,
        'content-type': 'application/json',
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }),
  );
  return { status: response.status, body: (await response.json()) as T };
}

async function publish(body: Record<string, unknown> = {}) {
  const { body: page } = await api<SavedPage>('/pages', {
    body: { title: 'Intake', html: INTAKE_HTML, ...body },
  });
  const done = await api<PublishedPage>(`/pages/${page.id}/publish`, { body: { revision: 1 } });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  return done.body;
}
async function issue(page: string, body: Record<string, unknown> = {}) {
  const made = await api<PageLinkDetail>(`/pages/${page}/links`, { body: { version: 1, ...body } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body as PageLinkDetail & { url: string };
}
const visit = async (url: string, init?: RequestInit) => await serve(new Request(url, init));

/** Opens a link and returns where its form posts. */
async function open(url: string) {
  const response = await visit(url);
  expect(response.status).toBe(200);
  const base = /<base href="(\/[^"]+)">/.exec(await response.text())?.[1];
  return `${PAGES}${base}submit`;
}
const send = (
  target: string,
  body: string | FormData | [string, string][],
  headers: Record<string, string> = {},
) =>
  visit(target, {
    method: 'POST',
    body: Array.isArray(body) ? new URLSearchParams(body).toString() : body,
    headers: { ...(body instanceof FormData ? {} : { 'content-type': FORM }), ...headers },
  });
const native = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' };
const inbox = async (query: string, key?: string) =>
  (
    await api<{ items: PageSubmission[]; nextCursor: string | null }>(
      `/page-submissions?${query}`,
      key ? { key } : {},
    )
  ).body;
const unavailable = { status: 404, code: 'page_unavailable' };
const refusal = async (response: Response) => ({
  status: response.status,
  code: ((await response.json()) as { error: { code: string } }).error.code,
});

beforeAll(async () => {
  app = startTestApp(db);
  serve = pagesServer(app.sql, { origin: PAGES, appOrigin: APP });
  const main = await app.setupWorkspace(
    { name: 'Clinic', template: 'clinic' },
    {
      editor: { actor: { type: 'user', id: 'desk', name: 'Desk' }, scopes: ['read', 'write'] },
      viewer: { actor: { type: 'user', id: 'viewer' }, scopes: ['read'] },
    },
  );
  const other = await app.setupWorkspace(
    { name: 'Outside', template: 'clinic' },
    { outside: { actor: { type: 'user', id: 'outside' }, scopes: ['admin'] } },
  );
  keys = { ...main.keys, ...other.keys };
  [dana, noa] = (await Promise.all(
    ['Dana Levi', 'Noa Bar'].map(async (name) => {
      const made = await app.request('/v1/objects/patient/records', {
        key: keys.editor,
        body: { values: { name } },
      });
      return made.body.id;
    }),
  )) as [string, string];
});

describe('opening a page', () => {
  it('serves an isolated document that names no secret and writes nothing', async () => {
    const page = await publish({ parameters: INTAKE_PARAMETERS });
    const link = await issue(page.id, { inputs: { patient: dana, time: '</script>10:00' } });
    const first = await visit(link.url);
    const html = await first.text();
    const target = `${PAGES}${/<base href="([^"]+)">/.exec(html)?.[1]}submit`;
    const policy = first.headers.get('content-security-policy') ?? '';
    expect(policy).toMatch(/^sandbox /);
    expect(policy).not.toContain('allow-same-origin');
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain(`connect-src ${target};`);
    expect(policy).toContain(`form-action ${target} ${PAGES}/thanks;`);
    expect(policy).toContain("frame-ancestors 'none'");
    expect(Object.fromEntries(first.headers)).toMatchObject({
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-cache',
    });
    expect(first.headers.has('set-cookie')).toBe(false);
    for (const secret of [link.url, link.url.split('/').at(-1), link.id, page.id, dana])
      expect(html).not.toContain(secret);
    expect(html.match(/<\/script>/g)).toHaveLength(2);
    expect(await open(link.url)).not.toBe(target);
    expect((await inbox(`page=${page.id}`)).items).toEqual([]);
  });

  it('gives one answer for every closed, unknown or altered link', async () => {
    const page = await publish();
    const link = await issue(page.id);
    const token = link.url.slice(`${PAGES}/p/`.length);
    const bodies = new Set<string>();
    for (const path of [
      `/p/${'A'.repeat(43)}`,
      '/p/short',
      `/p/${token}x`,
      `/preview/${token}`,
      '/v1/pages',
      '/',
    ]) {
      const response = await visit(`${PAGES}${path}`);
      expect(response.status, path).toBe(404);
      bodies.add(await response.text());
    }
    await api(`/page-links/${link.id}/revoke`, { body: {} });
    const revoked = await visit(link.url);
    expect(revoked.status).toBe(404);
    bodies.add(await revoked.text());
    expect(bodies.size).toBe(1);
    // The app host knows no public route.
    expect((await visit(`${APP}/p/${token}`)).status).toBe(404);
  });

  it('speaks Hebrew to a Hebrew browser', async () => {
    const thanks = await visit(`${PAGES}/thanks`, { headers: { 'accept-language': 'he-IL,he' } });
    expect(await thanks.text()).toContain('<html lang="he" dir="rtl">');
  });
});

describe('answers', () => {
  it('ties each answer to the link that rendered it, whatever the visitor sends', async () => {
    const page = await publish({ parameters: INTAKE_PARAMETERS });
    const links = [
      await issue(page.id, { inputs: { patient: dana, time: '10' }, label: 'Dana' }),
      await issue(page.id, { inputs: { patient: noa, time: '11' }, label: 'Noa' }),
    ] as const;
    const targets = [await open(links[0].url), await open(links[1].url)] as const;
    const forged: [string, string][] = [
      ['topic', 'כאב & <b>'],
      ['topic', 'again'],
      ['recipient', noa],
      ['actor', 'owner'],
      ['link', links[1].id],
      ['receivedAt', '2000-01-01'],
    ];
    // In reverse order, and with a query string that means nothing.
    expect((await send(targets[1], [['topic', 'Noa here']])).status).toBe(200);
    const saved = await send(`${targets[0]}?recipient=${noa}&link=${links[1].id}`, forged);
    const receipt = await saved.json();
    expect(receipt).toEqual({ ok: true, receipt: expect.stringMatching(/^[\w-]{22}$/) });

    const { items } = await inbox(`page=${page.id}`);
    expect(items.map((item) => item.link.label)).toEqual(['Dana', 'Noa']);
    const [first] = items;
    expect(JSON.stringify(receipt)).not.toContain(first?.id);
    const detail = await api<PageSubmissionDetail>(`/page-submissions/${first?.id}`, {
      key: keys.viewer,
    });
    expect(detail.body).toMatchObject({
      page: { id: page.id, title: 'Intake' },
      version: 1,
      link: { id: links[0].id, mode: 'personalized' },
      intendedRecipient: { id: dana, parameter: 'patient', record: { label: 'Dana Levi' } },
      respondentVerified: false,
      answers: forged.map(([name, value]) => ({ name, value })),
    });
    expect(first).toMatchObject({ answerCount: 6, preview: detail.body.answers.slice(0, 3) });
    const [stored] = await db.owner`
      select received_by from page_submissions where id = ${first?.id ?? ''}`;
    expect(stored?.received_by).toMatchObject({ type: 'system', id: 'pages-intake' });
    expect((await inbox(`page=${page.id}`, keys.outside)).items).toEqual([]);
    expect((await api(`/page-submissions/${first?.id}`, { key: keys.outside })).status).toBe(404);
  });

  it('answers a browser with a redirect and a script with a receipt', async () => {
    const link = await issue((await publish()).id);
    const form = new FormData();
    form.append('topic', 'multi\r\nline');
    const redirect = await send(await open(link.url), form, native);
    expect(redirect.status).toBe(303);
    expect(redirect.headers.get('location')).toBe(`${PAGES}/thanks`);
    const json = await send(await open(link.url), form, { origin: 'null' });
    expect(json.headers.get('access-control-allow-origin')).toBe('*');
    expect(json.headers.has('access-control-allow-credentials')).toBe(false);
    expect((await visit(link.url)).headers.has('access-control-allow-origin')).toBe(false);
  });

  it('refuses bad input whole, and says what to do', async () => {
    const page = await publish();
    const link = await issue(page.id);
    const target = await open(link.url);
    const file = new FormData();
    file.append('topic', 'x');
    file.append('scan', new File(['x'], 'scan.pdf'));
    const cases: [string | FormData, number][] = [
      ['', 400],
      ['a=%ZZ', 400],
      [file, 422],
      [`a=${'x'.repeat(131_072)}`, 413],
      [`a=${'x'.repeat(600_000)}`, 413],
    ];
    for (const [body, status] of cases) {
      const response = await send(target, body);
      expect(response.status).toBe(status);
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(await response.json()).toMatchObject({ error: { details: { next: 'change' } } });
      const page = await send(target, body, native);
      expect(page.status).toBe(status);
      const html = await page.text();
      expect(html).toContain('Your answers were not saved');
      expect(html).not.toContain('http-equiv');
      expect(page.headers.has('refresh')).toBe(false);
    }
    expect((await inbox(`page=${page.id}`)).items).toEqual([]);
  });

  it('rejects altered and crossed handles', async () => {
    const page = await publish();
    const [a, b] = [await open((await issue(page.id)).url), await open((await issue(page.id)).url)];
    const handle = (target: string) => target.split('/').at(-2) ?? '';
    // One link's reference with the other's attempt and code.
    const crossed = handle(a).slice(0, 21) + handle(b).slice(21);
    for (const forged of [crossed, handle(a).slice(1), `${handle(a)}A`, 'x']) {
      const response = await send(`${PAGES}/r/${forged}/submit`, 'a=1');
      expect(await refusal(response)).toEqual(unavailable);
    }
  });

  it('saves concurrent duplicates once, and a correction or another tab again', async () => {
    const page = await publish();
    const link = await issue(page.id);
    const target = await open(link.url);
    const results = await Promise.all(Array.from({ length: 12 }, () => send(target, 'a=1')));
    const receipts = await Promise.all(
      results.map((r) => r.json() as Promise<{ receipt: string }>),
    );
    expect(new Set(receipts.map((r) => r.receipt)).size).toBe(1);
    expect((await inbox(`page=${page.id}`)).items).toHaveLength(1);
    await send(target, 'a=2');
    await send(await open(link.url), 'a=1');
    expect((await inbox(`page=${page.id}`)).items).toHaveLength(3);
  });

  it('limits one link without failing its retries', async () => {
    const page = await publish();
    const link = await issue(page.id);
    const target = await open(link.url);
    await send(target, 'a=1');
    await db.owner`insert into page_submissions
        (workspace_id, page_id, version, link_id, attempt, digest, answers, received_by)
      select workspace_id, page_id, version, link_id, 'fill', n::text, answers, received_by
      from page_submissions, generate_series(1, 118) n where link_id = ${link.id}`;
    // One place is left: only one of these answers takes it, and its duplicates learn that.
    const results = await Promise.all(
      ['a=x', 'a=y', 'a=x', 'a=y', 'a=x', 'a=y'].map(async (body) => ({
        body,
        status: (await send(target, body)).status,
      })),
    );
    const saved = results.filter((result) => result.status === 200);
    expect(new Set(saved.map((result) => result.body)).size).toBe(1);
    expect(saved).toHaveLength(3);
    expect(results.filter((result) => result.status === 429)).toHaveLength(3);
    const limited = await send(target, 'a=2');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('60');
    expect((await send(target, 'a=1')).status).toBe(200);
  });

  it('limits an address before touching the database', async () => {
    const pages = createPagesApp({
      sql: app.sql,
      origin: PAGES,
      clientIp: (c) => c.req.header('x-test-ip'),
    });
    const hit = (ip: string) => pages.request(`${PAGES}/thanks`, { headers: { 'x-test-ip': ip } });
    for (let i = 0; i < 300; i++) expect((await hit('192.0.2.1')).status).toBe(200);
    const limited = await hit('192.0.2.1');
    expect(limited.status).toBe(429);
    expect(await limited.text()).toContain('open the link again');
    expect((await hit('192.0.2.2')).status).toBe(200);
  });

  it('opens pages while writes are paused, and saves the same attempt afterwards', async () => {
    const page = await publish();
    const link = await issue(page.id);
    const paused = pagesServer(db.connect({ role: RUNTIME_ROLE, readOnly: true, max: 1 }), {
      origin: PAGES,
      appOrigin: APP,
    });
    const opened = await paused(new Request(link.url));
    expect(opened.status).toBe(200);
    const base = /<base href="([^"]+)">/.exec(await opened.text())?.[1];
    const target = `${PAGES}${base}submit`;
    for (const accept of ['application/json', native.accept]) {
      const refused = await paused(
        new Request(target, {
          method: 'POST',
          body: 'a=1',
          headers: { 'content-type': FORM, accept },
        }),
      );
      expect(refused.status).toBe(503);
      expect(Object.fromEntries(refused.headers)).toMatchObject({
        'retry-after': '5',
        'cache-control': 'no-store',
        'x-retainer-maintenance': 'not-executed',
        'access-control-allow-origin': '*',
      });
      expect(await refused.text()).toContain(
        accept.includes('json') ? '"next":"retry"' : 'Go back',
      );
    }
    expect((await send(target, 'a=1')).status).toBe(200);
    expect((await inbox(`page=${page.id}`)).items).toHaveLength(1);
  });

  it('logs no capability when the database fails', async () => {
    const link = await issue((await publish()).id);
    const target = await open(link.url);
    const broken = Object.assign(() => Promise.reject(new Error(`failed at ${target}`)), {});
    const pages = createPagesApp({ sql: broken as never, origin: PAGES });
    const lines: string[] = [];
    const spies = (['log', 'error', 'warn'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args.join(' '))),
    );
    const response = await pages.request(target, {
      method: 'POST',
      body: 'a=1',
      headers: { 'content-type': FORM },
    });
    for (const spy of spies) spy.mockRestore();
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: { details: { next: 'retry' } } });
    expect(lines.join('\n')).not.toContain(target.split('/').at(-2));
  });
});

describe('closing', () => {
  it('stops at expiry, revocation, pause and deletion, and resumes on the same version', async () => {
    const page = await publish();
    const [paused, revoked, expiring] = [
      await issue(page.id),
      await issue(page.id),
      await issue(page.id, { expiresAt: '2099-01-01T00:00:00Z' }),
    ];
    const targets = {
      paused: await open(paused.url),
      revoked: await open(revoked.url),
      expiring: await open(expiring.url),
    };
    await api(`/page-links/${revoked.id}/revoke`, { body: {} });
    await db.owner`update page_links set expires_at = now() where id = ${expiring.id}`;
    for (const target of [targets.revoked, targets.expiring])
      expect(await refusal(await send(target, 'a=1'))).toEqual(unavailable);
    expect((await visit(expiring.url)).status).toBe(404);

    // A new version leaves the open page and its link on the old one.
    await api(`/pages/${page.id}`, { method: 'PATCH', body: { revision: 1, html: '<p>Two' } });
    await api(`/pages/${page.id}/publish`, { body: { revision: 2 } });
    expect((await send(targets.paused, 'a=1')).status).toBe(200);
    await api(`/pages/${page.id}/unpublish`, { body: {} });
    expect(await refusal(await send(targets.paused, 'a=2'))).toEqual(unavailable);
    const native404 = await send(targets.paused, 'a=2', native);
    expect(await native404.text()).toContain('This page is not available');
    const back = await api<PublishedPage>(`/pages/${page.id}/publish`, { body: { revision: 2 } });
    expect(back.body.resumedLinks).toEqual([{ version: 1, links: 1 }]);
    expect((await send(targets.paused, 'a=2')).status).toBe(200);
    expect((await inbox(`page=${page.id}&version=1`)).items).toHaveLength(2);
    expect((await inbox(`page=${page.id}&version=2`)).items).toHaveLength(0);

    await api(`/pages/${page.id}`, { method: 'DELETE' });
    expect(await refusal(await send(targets.paused, 'a=3'))).toEqual(unavailable);
    expect((await inbox(`page=${page.id}`)).items).toEqual([]);
    await api(`/pages/${page.id}/restore`, { body: {} });
    expect((await visit(paused.url)).status).toBe(404);
    expect((await inbox(`page=${page.id}`)).items).toHaveLength(2);
  });

  it.each([
    ['revoked', 'page_links', 'revoked_at = now()'],
    ['unpublished', 'pages', 'published = false'],
    ['deleted', 'pages', 'published = false, deleted_at = now()'],
  ])('refuses an answer waiting behind a page being %s', async (_name, table, change) => {
    const page = await publish();
    const link = await issue(page.id);
    const target = await open(link.url);
    const id = table === 'pages' ? page.id : link.id;
    const closing = await holdLock(db, (tx) =>
      tx.unsafe(`update ${table} set ${change} where id = $1`, [id]),
    );
    const waiting = send(target, 'a=1');
    await lockWaiters(db, 1);
    await closing.release();
    expect(await refusal(await waiting)).toEqual(unavailable);
    const [count] = await db.owner`
      select count(*)::int as n from page_submissions where link_id = ${link.id}`;
    expect(count?.n).toBe(0);
  });

  it('refuses an answer whose link expired while it waited', async () => {
    const page = await publish();
    const link = await issue(page.id);
    const target = await open(link.url);
    await db.owner`update page_links
      set expires_at = clock_timestamp() + interval '400 milliseconds' where id = ${link.id}`;
    const held = await holdLock(
      db,
      (tx) => tx`select 1 from pages where id = ${page.id} for update`,
    );
    const waiting = send(target, 'a=1');
    await lockWaiters(db, 1);
    await new Promise((resolve) => setTimeout(resolve, 500));
    await held.release();
    expect(await refusal(await waiting)).toEqual(unavailable);
  });

  it('counts an answer that committed before the page was deleted', async () => {
    const page = await publish();
    const link = await issue(page.id);
    const target = await open(link.url);
    const [saved, gone] = await Promise.all([
      send(target, 'a=1'),
      api(`/pages/${page.id}`, { method: 'DELETE' }),
    ]);
    expect(gone.body.affected.submissions).toBe(saved.status === 200 ? 1 : 0);
  });
});

describe('reviewing', () => {
  it('filters by page, link and record, across a merge, in a stable order', async () => {
    const person = async (name: string) =>
      (
        await app.request('/v1/objects/patient/records', {
          key: keys.editor,
          body: { values: { name } },
        })
      ).body.id as string;
    const [kept, merged] = [await person('Maya Keep'), await person('Maya Dup')];
    const page = await publish();
    const links = [
      await issue(page.id, { recipient: kept }),
      await issue(page.id, { context: [merged] }),
      await issue(page.id, { recipient: noa }),
    ];
    for (const link of links) for (const n of [1, 2]) await send(await open(link.url), `n=${n}`);
    const combined = await app.request(`/v1/records/${kept}/merge`, {
      key: keys.editor,
      body: { recordId: merged },
    });
    expect(combined.status, JSON.stringify(combined.body)).toBe(200);

    for (const id of [kept, merged]) {
      const { items } = await inbox(`record=${id}`);
      expect(items).toHaveLength(4);
      expect(items[0]?.context).toEqual([
        { id: merged, record: expect.objectContaining({ id: kept }) },
      ]);
    }
    expect((await inbox(`link=${links[2]?.id}`)).items).toHaveLength(2);
    expect((await api(`/page-submissions?recrod=${kept}`)).status).toBe(400);
    expect((await api('/page-submissions?version=1')).status).toBe(400);

    // Equal timestamps still page without gaps, repeats or drift.
    await db.owner`update page_submissions set received_at = '2026-01-01' where page_id = ${page.id}`;
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const next: string = cursor ? `&cursor=${cursor}` : '';
      const result = await inbox(`page=${page.id}&limit=2${next}`);
      seen.push(...result.items.map((item) => item.id));
      cursor = result.nextCursor;
      await send(await open(links[0]?.url ?? ''), 'late=1');
    } while (cursor);
    expect(new Set(seen).size).toBe(6);
    expect(seen).toHaveLength(6);
  });

  it('keeps an answer when its record is deleted', async () => {
    const made = await app.request('/v1/objects/patient/records', {
      key: keys.editor,
      body: { values: { name: 'Gone Soon' } },
    });
    const page = await publish();
    await send(await open((await issue(page.id, { recipient: made.body.id })).url), 'a=1');
    await db.owner`update records set deleted_at = now() where id = ${made.body.id}`;
    const { items } = await inbox(`page=${page.id}`);
    expect(items[0]?.intendedRecipient?.id).toBe(made.body.id);
    expect((await api(`/page-submissions/${items[0]?.id}`)).status).toBe(200);
  });

  it('restores a deleted answer once, and never through a retry', async () => {
    const page = await publish();
    const target = await open((await issue(page.id)).url);
    await send(target, 'a=1');
    const id = (await inbox(`page=${page.id}`)).items[0]?.id ?? '';
    expect(
      (await api(`/page-submissions/${id}`, { method: 'DELETE', key: keys.viewer })).status,
    ).toBe(403);
    const gone = await api(`/page-submissions/${id}`, { method: 'DELETE' });
    expect(gone.body.undo).toContain(`/v1/page-submissions/${id}/restore`);
    expect(await refusal(await send(target, 'a=1'))).toEqual(unavailable);
    expect((await inbox(`page=${page.id}`)).items).toEqual([]);
    expect((await inbox(`page=${page.id}&deleted=true`)).items).toMatchObject([
      { id, deleted: { deletedBy: { id: 'desk' } } },
    ]);
    const back = await Promise.all(
      [1, 2].map(() => api(`/page-submissions/${id}/restore`, { body: {} })),
    );
    expect(back.map((r) => r.status)).toEqual([200, 200]);
    expect((await send(target, 'a=1')).status).toBe(200);
    expect((await inbox(`page=${page.id}`)).items).toHaveLength(1);
    await db.owner`update page_submissions set deleted_at = now() - interval '31 days',
      deleted_by = received_by where id = ${id}`;
    expect((await api(`/page-submissions/${id}/restore`, { body: {} })).status).toBe(410);
  });
});

describe('previews', () => {
  it('shows a draft for 15 minutes and saves nothing', async () => {
    const page = await publish();
    const { body: preview } = await api<PagePreview>(`/pages/${page.id}/preview`, {
      body: { data: { name: 'Sample' } },
    });
    const shown = await visit(preview.url);
    expect(await shown.text()).toContain('Sample');
    expect(shown.headers.get('content-security-policy')).toContain(`frame-ancestors ${APP}`);
    const target = await open(preview.url);
    const json = await send(target, 'a=%3Cb%3E');
    expect(await json.json()).toEqual({
      ok: true,
      receipt: 'preview',
      preview: { saved: false, answers: [{ name: 'a', value: '<b>' }] },
    });
    const html = await (await send(target, 'a=%3Cb%3E', native)).text();
    expect(html).toContain('nothing was saved');
    expect(html).not.toContain('<b>');
    expect((await inbox(`page=${page.id}`)).items).toEqual([]);
    // A preview is no way into the real intake, nor the reverse.
    const token = preview.url.split('/').at(-1);
    expect(await refusal(await send(`${PAGES}/r/${token}/submit`, 'a=1'))).toEqual(unavailable);

    await db.owner`update page_previews set expires_at = now() where page_id = ${page.id}`;
    expect((await visit(preview.url)).status).toBe(404);
    expect(await refusal(await send(target, 'a=1'))).toEqual(unavailable);
    const { body: next } = await api<PagePreview>(`/pages/${page.id}/preview`, { body: {} });
    expect(await db.owner`select 1 from page_previews where page_id = ${page.id}`).toHaveLength(1);
    await api(`/pages/${page.id}`, { method: 'DELETE' });
    expect((await visit(next.url)).status).toBe(404);
  });
});
