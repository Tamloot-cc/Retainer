import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RetainerClient } from '@retainer/sdk';
import type { SavedPage } from '@retainer/shared';
import { beforeAll, expect, it, onTestFinished } from 'vitest';
import { pullPage, pushPage } from '../../../cli/src/page-folder.js';
import { createFileServer, LocalFileStorage } from '../../src/file-storage/local.js';
import { FileMaintenance } from '../../src/worker/files.js';
import { type McpTestClient, startTestApp, type TestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { pagesServer } from '../helpers/pages.js';

// Files beside a page (docs/specs/pages-agent-first.md §7), on the real file service.

const db = useTestDatabase();
const APP = 'http://retainer.test';
const PAGES = 'https://pages.test';
const LOGO = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
const HTML = '<!doctype html><link rel="stylesheet" href="look.css"><img src="logo.svg">';
let app: TestApp;
let storage: LocalFileStorage;
let serve: ReturnType<typeof pagesServer>;
let keys: Record<'person' | 'agent' | 'other', string>;
let agent: McpTestClient;

const visit = (url: string) => serve(new Request(url));
const client = (apiKey: string, server = serve) =>
  new RetainerClient({
    baseUrl: APP,
    apiKey,
    fetch: (async (input, init) => server(new Request(input, init))) as typeof fetch,
  });
const read = async (response: Response) => Buffer.from(await response.arrayBuffer()).toString();

async function upload(sdk: RetainerClient, name: string, bytes: Buffer, mediaType = 'text/plain') {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const { id, upload } = await sdk.createFileIntent(
    { name, mediaType, bytes: bytes.length, sha256 },
    randomUUID(),
  );
  const { url, headers } = upload;
  const sent = await fetch(url, { method: 'PUT', headers, body: new Uint8Array(bytes) });
  expect(sent.status).toBe(201);
  await sdk.finalizeFile(id);
  return id;
}
const folder = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'retainer-page-files-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
/** Where a visitor's page loads its files from. */
const baseOf = async (url: string) => {
  const html = await read(await visit(url));
  return PAGES + (/<base href="([^"]+)">/.exec(html)?.[1] ?? '');
};

beforeAll(async () => {
  const directory = await mkdtemp(join(tmpdir(), 'retainer-page-storage-'));
  const key = randomBytes(32);
  const server = createFileServer({ directory, key });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('file service address missing');
  storage = new LocalFileStorage(`http://127.0.0.1:${address.port}`, key);
  app = startTestApp(db, { publicOrigin: APP, pagesOrigin: PAGES, fileStorage: storage });
  serve = pagesServer(app.sql, { origin: PAGES, appOrigin: APP, storage });
  ({ keys } = await app.setupWorkspace(
    { name: 'Clinic', template: 'clinic' },
    {
      person: { actor: { type: 'user', id: 'desk' }, scopes: ['read', 'write'] },
      agent: { actor: { type: 'agent', id: 'bot' }, scopes: ['read', 'write'] },
      other: { actor: { type: 'agent', id: 'other' }, scopes: ['read', 'write'] },
    },
  ));
  agent = await app.mcpClient(keys.agent);
  return async () => {
    await agent.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  };
});

it('serves an agent’s files with the version each visitor opened', async () => {
  const sdk = client(keys.agent);
  const html = await upload(sdk, 'page.html', Buffer.from(HTML), 'text/html');
  const logo = await upload(sdk, 'any name.svg', LOGO);
  const look = await upload(sdk, 'look.css', Buffer.from('p{color:red}'));
  const made = await agent.call<SavedPage>('save_page', {
    title: 'Plan',
    file: html,
    files: [
      { name: 'logo.svg', file: logo },
      { name: 'look.css', file: look },
    ],
    publish: true,
  });
  expect(made.isError, JSON.stringify(made.body)).toBe(false);
  expect(made.body).toMatchObject({
    warnings: [],
    files: [
      { name: 'logo.svg', file: logo, bytes: LOGO.length },
      { name: 'look.css', file: look },
    ],
  });
  const { id, preview } = made.body;
  const { url } = await sdk.sharePage(id);
  const page = await visit(url);
  const base = await baseOf(url);
  expect(page.headers.get('content-security-policy')).toMatch(
    /script-src 'unsafe-inline' https:\/\/pages\.test\/r\/[^/]+\/;/,
  );

  const image = await visit(`${base}logo.svg`);
  expect(image.status).toBe(200);
  expect(image.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8');
  expect(image.headers.get('content-security-policy')).toContain('sandbox');
  expect(image.headers.get('access-control-allow-origin')).toBe('*');
  expect(await read(image)).toBe(LOGO.toString());
  expect(await read(await visit(`${preview?.url}/look.css`))).toBe('p{color:red}');
  for (const name of ['page.html', 'nothing.png', 'submit'])
    expect((await visit(`${base}${name}`)).status, name).toBe(404);

  // A redesign moves the page and its files together, and an open visit keeps its own.
  const blue = await upload(sdk, 'look.css', Buffer.from('p{color:blue}'));
  const changed = await sdk.updatePage(id, {
    revision: 1,
    files: [{ name: 'look.css', file: blue }],
    publish: true,
  });
  expect(changed).toMatchObject({ revision: 2, warnings: [expect.stringContaining('logo.svg')] });
  expect(await read(await visit(`${base}look.css`))).toBe('p{color:red}');
  expect(await read(await visit(`${await baseOf(url)}look.css`))).toBe('p{color:blue}');
  await sdk.makePageVersionLive(id, 1);
  expect(await read(await visit(`${await baseOf(url)}look.css`))).toBe('p{color:red}');

  const link = (await sdk.pageLinks(id)).items[0];
  await sdk.stopPageLink(link?.id ?? '');
  expect((await visit(`${base}logo.svg`)).status).toBe(404);
});

it('takes only finished uploads the caller may use, within the limits', async () => {
  const sdk = client(keys.agent);
  const other = client(keys.other);
  const logo = await upload(sdk, 'logo.svg', LOGO);
  const files = [{ name: 'logo.svg', file: logo }];
  const page = { title: 'Plan', html: '<p>' };
  await expect(other.createPage({ ...page, files })).rejects.toMatchObject({
    code: 'invalid_files',
  });
  const made = await sdk.createPage({ ...page, files });
  // Whoever edits the page may keep what it has.
  expect((await other.updatePage(made.id, { revision: 1, title: 'New', files })).files).toEqual(
    made.files,
  );
  for (const name of ['a/logo.svg', '../logo.svg', 'index.html', 'logo', '.svg', 'submit'])
    await expect(
      sdk.createPage({ ...page, files: [{ name, file: logo }] }),
      name,
    ).rejects.toMatchObject({ status: 400 });
  await expect(
    sdk.createPage({ ...page, files: [...files, { name: 'Logo.svg', file: logo }] }),
  ).rejects.toMatchObject({
    status: 400,
  });
  await expect(sdk.createPage({ title: 'Plan' })).rejects.toMatchObject({ status: 400 });
  const large = await upload(sdk, 'big.png', Buffer.alloc(4 * 1024 * 1024 + 1, 1));
  await expect(
    sdk.createPage({ ...page, files: [{ name: 'big.png', file: large }] }),
  ).rejects.toMatchObject({ code: 'page_too_large' });

  const bare = client(keys.agent, pagesServer(app.sql, { origin: PAGES, appOrigin: APP }));
  await expect(bare.createPage({ ...page, files })).rejects.toMatchObject({
    code: 'storage_unavailable',
  });
  expect((await bare.createPage(page)).files).toEqual([]);
});

it('keeps a file while a draft or version uses it, and collects it after', async () => {
  const sdk = client(keys.agent);
  const [kept, dropped] = [
    await upload(sdk, 'a.css', Buffer.from('a{}')),
    await upload(sdk, 'b.css', Buffer.from('b{}')),
  ];
  const { id } = await sdk.createPage({
    title: 'Plan',
    html: '<p>',
    files: [{ name: 'a.css', file: kept }],
    publish: true,
  });
  const { preview } = await sdk.updatePage(id, {
    revision: 1,
    files: [{ name: 'b.css', file: dropped }],
  });
  await db.owner`update files set expires_at = clock_timestamp() - interval '1 hour'
    where id in (${kept}, ${dropped})`;
  await sdk.updatePage(id, { revision: 2, files: [] });
  const maintenance = new FileMaintenance(
    app.sql,
    db.connect({ role: 'retainer_executor' }),
    storage,
  );
  // The earlier preview is still open, with the file it shows.
  expect(await maintenance.tick()).toEqual({ erased: 0, failed: 0 });
  expect(await read(await visit(`${preview?.url}/b.css`))).toBe('b{}');
  await db.owner`update files set expires_at = expires_at - interval '15 minutes' where id = ${dropped}`;
  expect(await maintenance.tick()).toEqual({ erased: 1, failed: 0 });
  const states = await db.owner`select id, state from files where id in (${kept}, ${dropped})`;
  expect(new Map(states.map((row) => [row.id, row.state]))).toEqual(
    new Map([
      [kept, 'ready'],
      [dropped, 'erased'],
    ]),
  );
});

it('moves a folder with its files through the CLI', async () => {
  const sdk = client(keys.agent);
  const dir = await folder();
  const put = (name: string, content: string) => writeFile(join(dir, name), content);
  await put('page.json', JSON.stringify({ title: 'Plan' }));
  await put('index.html', HTML);
  await put('logo.svg', LOGO.toString());
  await put('look.css', 'p{}');
  await put('notes.txt', 'mine');
  await put('.env', 'secret');
  const pushed = await pushPage(sdk, dir, { publish: true });
  expect(pushed).toMatchObject({ warnings: [], skipped: ['notes.txt'] });
  expect(pushed.files.map(({ name }) => name)).toEqual(['logo.svg', 'look.css']);

  // Only what changed is uploaded again.
  await put('look.css', 'p{color:red}');
  const again = await pushPage(sdk, dir, {});
  expect(again.files[0]).toEqual(pushed.files[0]);
  expect(again.files[1]?.file).not.toBe(pushed.files[1]?.file);

  const copy = await folder();
  await pullPage(sdk, pushed.id, copy, {});
  expect(await readFile(join(copy, 'look.css'), 'utf8')).toBe('p{color:red}');
  await writeFile(join(copy, 'look.css'), 'local');
  await expect(pullPage(sdk, pushed.id, copy, {})).rejects.toThrow('look.css is different');
  await pullPage(sdk, pushed.id, copy, { version: 1, force: true });
  expect(await readFile(join(copy, 'look.css'), 'utf8')).toBe('p{}');

  // The next push would publish a file the page does not have, so pull says so.
  await writeFile(join(copy, 'private.png'), 'mine');
  await expect(pullPage(sdk, pushed.id, copy, { version: 1 })).rejects.toThrow('private.png');
  expect(await pullPage(sdk, pushed.id, copy, { version: 1, force: true })).toMatchObject({
    extra: ['private.png'],
  });
});

it('pulls nothing when a file changes under it', async () => {
  const sdk = client(keys.agent);
  const make = async (css: string) => [
    { name: 'look.css', file: await upload(sdk, 'look.css', Buffer.from(css)) },
  ];
  const { id } = await sdk.createPage({ title: 'Plan', html: '<p>', files: await make('p{}') });
  const { pageFile } = sdk;
  sdk.pageFile = async (...input) => {
    await sdk.updatePage(id, { revision: 1, files: await make('b{}') });
    return pageFile.apply(sdk, input);
  };
  const dir = await folder();
  await expect(pullPage(sdk, id, dir, {})).rejects.toThrow('changed while');
  await expect(readFile(join(dir, 'index.html'))).rejects.toThrow('ENOENT');
});

it('makes one page when a push is sent again after its answer was lost', async () => {
  const sdk = client(keys.agent);
  const files = async () => [{ name: 'logo.svg', file: await upload(sdk, 'logo.svg', LOGO) }];
  const page = { title: 'Once', html: '<p>' };
  const first = await sdk.createPage({ ...page, files: await files() }, 'same');
  const second = await sdk.createPage({ ...page, files: await files() }, 'same');
  expect(second.id).toBe(first.id);
});
