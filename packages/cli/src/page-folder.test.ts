import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RetainerClient } from '@retainer/sdk';
import { expect, it, onTestFinished } from 'vitest';
import { pullPage } from './page-folder.js';

it('never pulls over a local change to page.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'retainer-page-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const source = { title: 'Plan', html: '<p>', object: 'patient', fields: ['name'], files: [] };
  let revision = 1;
  const api = {
    page: async () => ({ id: 'p1', revision, ...source, source }),
  } as unknown as RetainerClient;
  await pullPage(api, 'p1', dir, {});

  const file = join(dir, 'page.json');
  const local = { ...JSON.parse(await readFile(file, 'utf8')), fields: ['name', 'price'] };
  await writeFile(file, JSON.stringify(local));
  revision = 2;
  await expect(pullPage(api, 'p1', dir, {})).rejects.toThrow('has other values for fields than');
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(local);

  await pullPage(api, 'p1', dir, { force: true });
  expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ revision: 2, fields: ['name'] });
});

it('pulls a page from a server that knows no page files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'retainer-page-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const source = { title: 'Plan', html: '<p>', object: null, fields: [] };
  const api = {
    page: async () => ({ id: 'p1', revision: 1, ...source, source }),
  } as unknown as RetainerClient;
  await pullPage(api, 'p1', dir, {});
  expect(await readFile(join(dir, 'index.html'), 'utf8')).toBe('<p>');
});
