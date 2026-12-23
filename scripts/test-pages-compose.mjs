#!/usr/bin/env node
// The Pages steps of docs/self-hosting.md in disposable Compose: a clean install, a saved answer,
// a restart, then the same install without a Pages address. Never touches other projects.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { RetainerClient } from '../packages/sdk/dist/index.js';

const exec = promisify(execFile);
const root = process.cwd();
const project = `retainer-pages-${randomUUID().slice(0, 8)}`;
const temporary = mkdtempSync(resolve(tmpdir(), 'retainer-pages-compose-'));
const freePort = async () => {
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  assert(address && typeof address !== 'string');
  await new Promise((r) => server.close(r));
  return address.port;
};
const port = await freePort();
const pgPort = await freePort();
// One port, two hostnames, as the guide's single-computer setup.
const app = `http://127.0.0.1:${port}`;
const pages = `http://localhost:${port}`;
const override = resolve(temporary, 'ports.yml');
writeFileSync(
  override,
  `services:\n  postgres:\n    ports: !override ["127.0.0.1:${pgPort}:5432"]\n  retainer:\n    image: retainer:files-review\n    ports: !override ["127.0.0.1:${port}:8787"]\n`,
  { mode: 0o600 },
);
const compose = async (pagesOrigin, ...args) =>
  (
    await exec(
      'docker',
      [
        'compose',
        '-p',
        project,
        '-f',
        resolve(root, 'docker/compose.yml'),
        '-f',
        override,
        ...args,
      ],
      {
        cwd: root,
        env: { ...process.env, RETAINER_PUBLIC_ORIGIN: app, RETAINER_PAGES_ORIGIN: pagesOrigin },
        maxBuffer: 4 * 1024 * 1024,
      },
    )
  ).stdout;
const up = async (pagesOrigin) => {
  await compose(pagesOrigin, 'up', '-d', '--no-build', '--wait', '--wait-timeout', '120');
  for (let n = 0; n < 200; n++) {
    if (
      await fetch(`${app}/health`).then(
        (r) => r.ok,
        () => false,
      )
    )
      return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('The server did not start');
};
// Node resolves localhost to ::1 first on some hosts, where the port isn't published.
const visit = async (path, init = {}) => {
  const { request } = await import('node:http');
  return new Promise((done, fail) => {
    const outgoing = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: init.method ?? 'GET',
        headers: { host: `localhost:${port}`, ...init.headers },
      },
      async (response) => {
        let text = '';
        for await (const chunk of response) text += chunk;
        done({ status: response.statusCode, headers: response.headers, text });
      },
    );
    outgoing.on('error', fail);
    outgoing.end(init.body);
  });
};

try {
  await up(pages);
  const { key } = JSON.parse(
    await compose(
      pages,
      ...['exec', '-T', 'retainer', 'retainer-ops', 'key', 'create', '--workspace', 'default'],
      ...['--name', 'Pages', '--actor', 'user:pages', '--scopes', 'admin', '--json'],
    ),
  );
  const sdk = new RetainerClient({ baseUrl: app, apiKey: key });
  const template = await sdk.applyTemplate('clinic');
  if (template.status === 'proposed') await sdk.decideSchemaChange(template.change.id, 'approve');
  assert.equal((await sdk.me()).pagesAvailable, true);

  // The guide's own document and inputs.
  const guide = readFileSync(resolve(root, 'docs/pages.md'), 'utf8');
  const html = guide.match(/```html\n([\s\S]*?)```/)?.[1];
  const parameters = JSON.parse(guide.match(/```json\n([\s\S]*?)```/)?.[1] ?? '');
  assert(html);
  const dana = await sdk.createRecord('patient', { values: { name: 'Dana Levi' } });
  const page = await sdk.createPage({ title: 'Patient intake', html, parameters });
  const { version } = await sdk.publishPage(page.id, page.revision);
  const link = await sdk.createPageLink(page.id, {
    version,
    inputs: { patient: dana.id, time: '10:00' },
  });
  assert(link.url.startsWith(`${pages}/p/`));

  const { pathname } = new URL(link.url);
  const opened = await visit(pathname);
  assert.equal(opened.status, 200);
  assert.match(opened.text, /Dana Levi/);
  const handle = opened.text.match(/<base href="[^"]*(\/r\/[^"]+\/)">/)?.[1];
  assert(handle, 'the document must name its submission address');
  const send = () =>
    visit(`${handle}submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html' },
      body: new URLSearchParams({ topic: 'My knee' }).toString(),
    });
  assert.equal((await send()).status, 303);
  // Each host refuses the other's routes.
  assert.equal((await visit('/app/')).status, 404);
  assert.equal((await fetch(new URL(pathname, app))).status, 404);

  await compose(pages, 'restart', 'retainer');
  await up(pages);
  const answers = async () => {
    const { items } = await sdk.pageSubmissions({ page: page.id });
    assert.equal(items.length, 1);
    const saved = await sdk.pageSubmission(items[0].id);
    assert.equal(saved.intendedRecipient.id, dana.id);
    assert.deepEqual(saved.answers, [{ name: 'topic', value: 'My knee' }]);
  };
  await answers();
  // A tab opened before the restart can retry, and it saves nothing twice.
  assert.equal((await send()).status, 303);
  await answers();

  await up('');
  assert.equal((await fetch(`${app}/app/`)).status, 200);
  assert(!(await sdk.me()).pagesAvailable);
  await answers();
  assert.equal((await visit(pathname)).status, 404);
  await sdk.createPage({ title: 'Still a draft', html });
  await assert.rejects(
    sdk.publishPage(page.id, page.revision),
    (error) => error.code === 'pages_not_configured',
  );
  console.log(
    JSON.stringify({
      status: 'passed',
      guideExample: true,
      answerSurvivesRestart: true,
      retryAfterRestart: true,
      withoutPagesAddress: true,
    }),
  );
} finally {
  await compose(pages, 'down', '--volumes', '--remove-orphans', '--timeout', '30').catch(() => {});
  rmSync(temporary, { recursive: true, force: true });
}
