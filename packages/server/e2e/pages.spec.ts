import { randomBytes } from 'node:crypto';
import { type ServerType, serve } from '@hono/node-server';
import { test as base, expect } from '@playwright/test';
import type {
  PageLinkDetail,
  PagePreview,
  PageSubmission,
  PageSubmissionDetail,
  PublishedPage,
  SavedPage,
} from '@retainer/shared';
import postgres from 'postgres';
import { createApp } from '../src/api/app.js';
import { createApiKey } from '../src/auth/keys.js';
import { createSql, RUNTIME_ROLE } from '../src/db/client.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { INTAKE_HTML, INTAKE_PARAMETERS, pagesServer } from '../test/helpers/pages.js';

type Link = PageLinkDetail & { url: string };
type Harness = {
  app: string;
  pages: string;
  api: <T>(path: string, body?: unknown) => Promise<T>;
  patient: (name: string) => Promise<string>;
  publish: (html: string, parameters?: unknown[]) => Promise<PublishedPage>;
  link: (page: string, body?: Record<string, unknown>) => Promise<Link>;
  answers: (page: string) => Promise<PageSubmissionDetail[]>;
  /** Serves `html` as a page of the app's own origin. */
  appPage: (html: string) => void;
};

/**
 * Pages in a real browser on two origins of one listener: the app on
 * 127.0.0.1 and author HTML on localhost. No server registers these routes
 * yet, so this file has its own fixture and doesn't need the built web app.
 */
const test = base.extend<{ retainer: Harness }>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the destructured argument.
  retainer: async ({}, use) => {
    const url = process.env.DATABASE_URL;
    const template = process.env.RETAINER_BROWSER_TEMPLATE;
    if (!url || !template) throw new Error('Missing test database setup');
    const name = `retainer_pages_${randomBytes(6).toString('hex')}`;
    const admin = postgres(url, { max: 1, onnotice: false });
    for (let attempt = 0; ; attempt++) {
      try {
        await admin.unsafe(`create database "${name}" template "${template}"`);
        break;
      } catch (error) {
        if ((error as { code?: string }).code !== '55006' || attempt >= 50) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    const database = new URL(url);
    database.pathname = `/${name}`;
    const owner = createSql(database.toString(), { max: 2 });
    const sql = createSql(database.toString(), { role: RUNTIME_ROLE, max: 5 });
    let server: ServerType | undefined;
    try {
      let appHtml = '';
      let handle: ReturnType<typeof pagesServer> = () => new Response(null, { status: 503 });
      const listening = serve({
        fetch: (request) =>
          new URL(request.url).pathname === '/frame'
            ? new Response(appHtml, { headers: { 'content-type': 'text/html' } })
            : handle(request),
        port: 0,
        hostname: '127.0.0.1',
      });
      server = listening;
      await new Promise<void>((resolve) => listening.once('listening', () => resolve()));
      const address = listening.address();
      if (!address || typeof address === 'string') throw new Error('No listening address');
      const app = `http://127.0.0.1:${address.port}`;
      const pages = `http://localhost:${address.port}`;
      handle = pagesServer(sql, { origin: pages, appOrigin: app });

      const workspace = await createWorkspace(owner, { name: 'Clinic', template: 'clinic' });
      const { key } = await createApiKey(owner, {
        workspace: workspace.id,
        name: 'editor',
        actor: { type: 'user', id: 'desk', name: 'Desk' },
        scopes: ['read', 'write'],
      });
      const api = async <T>(path: string, body?: unknown): Promise<T> => {
        const response = await fetch(`${app}/v1${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const json = await response.json();
        if (!response.ok) throw new Error(`${path}: ${JSON.stringify(json)}`);
        return json as T;
      };
      const crm = createApp({ sql });
      await use({
        app,
        pages,
        api,
        patient: async (patient) => {
          const response = await crm.request('/v1/objects/patient/records', {
            method: 'POST',
            headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
            body: JSON.stringify({ values: { name: patient } }),
          });
          return ((await response.json()) as { id: string }).id;
        },
        publish: async (html, parameters) => {
          const { id } = await api<SavedPage>('/pages', { title: 'Intake', html, parameters });
          return api<PublishedPage>(`/pages/${id}/publish`, { revision: 1 });
        },
        link: (page, body) => api<Link>(`/pages/${page}/links`, { version: 1, ...body }),
        answers: async (page) => {
          const { items } = await api<{ items: PageSubmission[] }>(
            `/page-submissions?page=${page}`,
          );
          return Promise.all(
            items.map((item) => api<PageSubmissionDetail>(`/page-submissions/${item.id}`)),
          );
        },
        appPage: (html) => {
          appHtml = html;
        },
      });
    } finally {
      const closing = server;
      if (closing) {
        if ('closeAllConnections' in closing) closing.closeAllConnections();
        await new Promise((resolve) => closing.close(resolve));
      }
      await Promise.all([sql.end(), owner.end()]);
      await admin.unsafe(`drop database if exists "${name}" with (force)`);
      await admin.end();
    }
  },
});

test('two personalized tabs each answer for their own recipient', async ({ retainer, context }) => {
  const page = await retainer.publish(INTAKE_HTML, INTAKE_PARAMETERS);
  const [dana, noa] = [await retainer.patient('Dana Levi'), await retainer.patient('Noa Bar')];
  const links = [
    await retainer.link(page.id, { inputs: { patient: dana, time: '10:00' } }),
    await retainer.link(page.id, { inputs: { patient: noa, time: '11:00' } }),
  ] as const;
  const [first, second] = [await context.newPage(), await context.newPage()];
  await first.goto(links[0].url);
  await second.goto(`${links[1].url}?recipient=${dana}`);
  await expect(first.getByText('Hi Dana Levi, your appointment is at 10:00.')).toBeVisible();
  // Forge what a hostile visitor could: an extra attribution field.
  await second.evaluate(`(() => {
    const field = document.createElement('input');
    field.name = 'recipient';
    field.value = ${JSON.stringify(dana)};
    document.querySelector('form').append(field);
  })()`);
  await second.getByRole('textbox').first().fill('שלום & <Noa>');
  await second.getByRole('button', { name: 'Send' }).click();
  await expect(second.getByRole('heading', { name: 'Thank you' })).toBeVisible();
  expect(second.url()).toBe(`${retainer.pages}/thanks`);
  await first.getByRole('textbox').fill('Dana here');
  await first.getByRole('button', { name: 'Send' }).click();
  await expect(first.getByRole('heading', { name: 'Thank you' })).toBeVisible();

  const answers = await retainer.answers(page.id);
  expect(answers.map((a) => [a.intendedRecipient?.id, a.answers])).toEqual([
    [dana, [{ name: 'topic', value: 'Dana here' }]],
    [
      noa,
      [
        { name: 'topic', value: 'שלום & <Noa>' },
        { name: 'recipient', value: dana },
      ],
    ],
  ]);

  // Back offers the filled form again, and a correction is a second answer.
  await first.goBack();
  await first.getByRole('textbox').fill('Corrected');
  await first.getByRole('button', { name: 'Send' }).click();
  await expect(first.getByRole('heading', { name: 'Thank you' })).toBeVisible();
  expect(await retainer.answers(page.id)).toHaveLength(3);
});

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false });
  test('an ordinary form still submits', async ({ retainer, page }) => {
    const { id } = await retainer.publish(INTAKE_HTML);
    await page.goto((await retainer.link(id)).url);
    await page.getByRole('textbox').fill('No script');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.getByRole('heading', { name: 'Thank you' })).toBeVisible();
    expect((await retainer.answers(id))[0]?.answers).toEqual([
      { name: 'topic', value: 'No script' },
    ]);
  });
});

test('a refused native answer explains itself and Back keeps the text', async ({
  retainer,
  page,
}) => {
  const { id } = await retainer.publish(INTAKE_HTML);
  await page.goto((await retainer.link(id)).url);
  const long = 'x'.repeat(131_072);
  await page.getByRole('textbox').fill(long);
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByRole('heading', { name: 'Your answers were not saved' })).toBeVisible();
  await page.getByRole('button', { name: 'Go back' }).click();
  await expect(page.getByRole('textbox')).toHaveValue(long);
  await page.getByRole('textbox').fill('Shorter');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByRole('heading', { name: 'Thank you' })).toBeVisible();
});

test('scripts may send answers and nothing else', async ({ retainer, page, context }) => {
  const script = `<!doctype html><title>Report</title><a href="#end">Jump</a><p id="out"></p>
    <form action="submit" method="post"><input name="a" value="1"><button>Send</button></form>
    <div style="height:3000px"></div><p id="end">End</p>
    <script>
      const attempt = async (name, run) => {
        try { return [name, await run()]; } catch { return [name, 'refused']; }
      };
      const post = (url, body) => fetch(url, { method: 'POST', body }).then((r) => r.status);
      (async () => {
        const form = new FormData(); form.append('a', '1'); form.append('a', '2');
        const results = [
          await attempt('origin', () => self.origin),
          await attempt('storage', () => localStorage.length),
          await attempt('cookie', () => document.cookie),
          await attempt('app', () => post(${JSON.stringify('APP')} + '/v1/pages', '{}')),
          await attempt('home', () => fetch('/thanks').then((r) => r.status)),
          await attempt('other', () => post(location.origin + '/r/x/submit', new URLSearchParams('a=1'))),
          await attempt('submit', () => fetch('submit', { method: 'POST', body: form }).then((r) => r.json())),
          await attempt('again', () => fetch('submit', { method: 'POST', body: form }).then((r) => r.json())),
        ];
        document.querySelector('#out').textContent = JSON.stringify(Object.fromEntries(results));
      })();
    </script>`.replace('"APP"', JSON.stringify(retainer.app));
  await context.addCookies([{ name: 'session', value: 'secret', url: retainer.pages }]);
  const { id } = await retainer.publish(script);
  await page.goto((await retainer.link(id)).url);
  await expect(page.locator('#out')).not.toBeEmpty();
  const out = JSON.parse((await page.locator('#out').textContent()) ?? '');
  expect(out).toMatchObject({
    origin: 'null',
    storage: 'refused',
    cookie: 'refused',
    app: 'refused',
    home: 'refused',
    other: 'refused',
    submit: { ok: true, receipt: expect.any(String) },
  });
  expect(out.again).toEqual(out.submit);
  const answers = await retainer.answers(id);
  expect(answers.map((a) => a.answers)).toEqual([
    [
      { name: 'a', value: '1' },
      { name: 'a', value: '2' },
    ],
  ]);
  // The injected base must not send fragment links away from the page.
  const before = page.url();
  await page.getByRole('link', { name: 'Jump' }).click();
  await expect(page.locator('#end')).toBeInViewport();
  expect(page.url().split('#')[0]).toBe(before);
});

test('a preview runs framed in the app and saves nothing', async ({ retainer, page }) => {
  const { id } = await retainer.publish(INTAKE_HTML);
  const preview = await retainer.api<PagePreview>(`/pages/${id}/preview`, {
    data: { name: 'Sample', time: 'noon' },
  });
  const frameWith = (url: string) =>
    `<!doctype html><iframe title="Preview" src="${url}" width="600" height="400"></iframe>`;
  retainer.appPage(frameWith(preview.url));
  await page.goto(`${retainer.app}/frame`);
  const frame = page.frameLocator('iframe');
  await expect(frame.getByText('Hi Sample, your appointment is at noon.')).toBeVisible();
  await frame.getByRole('textbox').fill('<b>try</b>');
  await frame.getByRole('button', { name: 'Send' }).click();
  await expect(frame.getByRole('heading', { name: 'Preview: nothing was saved' })).toBeVisible();
  await expect(frame.getByText('<b>try</b>')).toBeVisible();
  expect(await retainer.answers(id)).toEqual([]);

  // A visitor's link cannot be framed, not even by the app.
  retainer.appPage(frameWith((await retainer.link(id)).url));
  const refused = page.waitForEvent('console', (message) =>
    message.text().includes('frame-ancestors'),
  );
  await page.goto(`${retainer.app}/frame`);
  await refused;
  await expect(frame.getByRole('textbox')).toHaveCount(0);
});

test('a preview tells the app what a script would have sent', async ({ retainer, page }) => {
  const { id } = await retainer.publish(
    `<!doctype html><button>Go</button><script>
      document.querySelector('button').onclick = () =>
        fetch('submit', { method: 'POST', body: new URLSearchParams({ a: '1' }) });
    </script>`,
  );
  const preview = await retainer.api<PagePreview>(`/pages/${id}/preview`, {});
  retainer.appPage(`<!doctype html><iframe src="${preview.url}"></iframe><p></p><script>
    addEventListener('message', (event) => {
      document.querySelector('p').textContent = event.origin + JSON.stringify(event.data);
    });
  </script>`);
  await page.goto(`${retainer.app}/frame`);
  await page.frameLocator('iframe').getByRole('button').click();
  await expect(page.locator('p')).toContainText('retainer:page-preview');
  await expect(page.locator('p')).toContainText('"answers":[{"name":"a","value":"1"}]');
  expect(await retainer.answers(id)).toEqual([]);
});
