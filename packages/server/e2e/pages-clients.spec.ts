import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { RetainerClient } from '@retainer/sdk';
import type { PageSubmissionDetail, SavedPage, SharedPage } from '@retainer/shared';
import { createApiKey } from '../src/auth/keys.js';
import { callTool } from '../test/helpers/app.js';
import { INTAKE_FIELDS, INTAKE_HTML } from '../test/helpers/pages.js';
import { expect, test } from './accounts-fixtures.js';

const invocation = promisify(execFile);
const bin = fileURLToPath(new URL('../../cli/dist/index.js', import.meta.url));

test.use({ pagesFixture: true });

/** The acceptance workflow of docs/specs/pages-agent-first.md §9, one client after another. */
test('MCP makes a page, the CLI edits it, the web app publishes, a visitor answers, all read the same', async ({
  page,
  context,
  browser,
  accounts,
}) => {
  test.slow();
  const directory = await mkdtemp(join(tmpdir(), 'retainer-pages-clients-'));
  const agent = new Client({ name: 'pages-clients', version: '1' });
  try {
    await accounts.signIn(context, { email: 'desk@example.test', name: 'Noa Desk' });
    await page.goto(`${accounts.url}/app/`);
    await page.getByLabel('Name your workspace').fill('Clinic');
    await page.getByLabel('Template').selectOption('clinic');
    await page.getByRole('button', { name: 'Create workspace' }).click();
    await expect(page).toHaveURL(/\/app\/w\/clinic-/, { timeout: 15_000 });
    const home = page.url().replace(/\/$/, '');
    const [workspace] = await accounts.owner<
      { id: string; slug: string }[]
    >`select id, slug from workspaces`;
    if (!workspace) throw new Error('no workspace');
    const key = async (type: 'agent' | 'user', id: string) =>
      (
        await createApiKey(accounts.owner, {
          workspace: workspace.id,
          name: id,
          actor: { type, id },
          scopes: type === 'agent' ? ['read', 'write'] : ['read'],
        })
      ).key;
    const sdk = new RetainerClient({
      baseUrl: accounts.url,
      apiKey: await key('user', 'reports'),
    });

    const run = async <T = any>(args: string[], exit = 0): Promise<T> => {
      const result = await invocation(process.execPath, [bin, '--server', accounts.url, ...args], {
        env: { ...process.env, BROWSER: '/usr/bin/true', XDG_CONFIG_HOME: directory },
        timeout: 12_000,
      }).then(
        ({ stdout }) => ({ code: 0, stdout }),
        (error: { code: number; stdout: string }) => error,
      );
      expect(result.code, result.stdout).toBe(exit);
      return JSON.parse(result.stdout) as T;
    };
    const cli = async <T = any>(...args: string[]) =>
      (await run<{ result: T }>([...args, '--workspace', workspace.slug])).result;
    const login = await run<{ id: string; url: string }>(['login'], 6);
    await page.goto(login.url);
    const trust = page.getByRole('switch', { name: /act for me/i });
    if (await trust.isChecked()) await trust.uncheck();
    await page.getByRole('button', { name: 'Allow connection' }).click();
    await expect(page.getByRole('heading', { name: 'Retainer CLI is connected' })).toBeVisible();
    await run(['wait', login.id]);

    await agent.connect(
      new StreamableHTTPClientTransport(new URL(`${accounts.url}/mcp`), {
        authProvider: { token: async () => key('agent', 'drafter') },
      }),
    );
    const mcp = async <T = any>(name: string, args: Record<string, unknown> = {}) => {
      const { isError, body } = await callTool<any>(agent, name, args);
      expect(isError, JSON.stringify(body)).toBe(false);
      return body as T;
    };
    const patient = await mcp('upsert_record', {
      object: 'patient',
      values: { name: 'Dana Levi' },
    });

    // The agent makes, checks and shares it. Nothing waits for a person.
    const draft = await mcp<SavedPage>('save_page', {
      title: 'Appointment intake',
      html: INTAKE_HTML,
      ...INTAKE_FIELDS,
    });
    expect(draft.preview).toMatchObject({ data: { name: 'Dana Levi' }, empty: [] });
    const { url } = await mcp<SharedPage>('share_page', { id: draft.id, record: patient.id });

    // Another agent edits it as a folder, with the CLI and no person's trust.
    const folder = join(directory, 'intake');
    await cli('page', 'pull', draft.id, folder);
    const file = join(folder, 'index.html');
    const html = await readFile(file, 'utf8');
    expect(html).toBe(INTAKE_HTML);
    await writeFile(file, html.replace('Before your visit', 'Before we meet'));
    const pushed = await cli<SavedPage>('page', 'push', folder);
    expect(pushed).toMatchObject({ revision: 2, unpublishedChanges: true });
    expect(await cli('page', 'share', draft.id, '--record', patient.id)).toMatchObject({ url });

    // A person sees the change in the web app and makes it live.
    await page.goto(`${home}/pages/${draft.id}`);
    await expect(page.getByText('Shared with 1', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'Review draft' }).click();
    const frame = page.frameLocator('iframe[title="Appointment intake"]');
    await expect(frame.getByRole('heading', { name: 'Before we meet' })).toBeVisible();
    await expect(frame.getByText('Hi Dana Levi')).toBeVisible();
    await page.getByRole('button', { name: 'Publish changes' }).click();
    await expect(page.getByText(/1 link shows it now/)).toBeVisible();

    // A visitor with no Retainer account answers.
    const outside = await browser.newContext();
    const visitor = await outside.newPage();
    await visitor.goto(url);
    await expect(visitor.getByRole('heading', { name: 'Before we meet' })).toBeVisible();
    await expect(visitor.getByText('Hi Dana Levi')).toBeVisible();
    await visitor.getByRole('textbox').fill('הברך & <b>me</b>');
    await visitor.getByRole('button', { name: 'Send' }).click();
    await expect(visitor.getByRole('heading', { name: 'Thank you' })).toBeVisible();
    await outside.close();

    // Every client reads the same answer.
    const [summary] = (await sdk.pageSubmissions({ record: patient.id })).items;
    if (!summary) throw new Error('no answer');
    const expected = await sdk.pageSubmission(summary.id);
    expect(expected).toMatchObject({
      version: 2,
      record: { id: patient.id },
      data: { name: 'Dana Levi' },
      respondentVerified: false,
      answers: [{ name: 'topic', value: 'הברך & <b>me</b>' }],
    } satisfies Partial<Record<keyof PageSubmissionDetail, unknown>>);
    expect(await mcp('list_page_answers', { id: summary.id })).toEqual(expected);
    expect(await cli('page', 'answer', summary.id)).toEqual(expected);
    expect((await cli('page', 'answers', '--page', draft.id)).items).toEqual([summary]);
    expect((await mcp('list_page_answers', { page: draft.id })).items).toEqual([summary]);

    // The undo each deletion returns runs as it is.
    for (const target of [
      ['answer', summary.id, '--delete'],
      ['delete', draft.id],
    ] as const) {
      const { undo } = await cli<{ undo: string }>('page', ...target);
      const [, ...command] = undo.replaceAll("'", '').split(' ');
      await run(command);
    }
    await cli('page', 'publish', draft.id, '--revision', '2');
    expect(await cli('page', 'answer', summary.id)).toEqual(expected);
    await page.goto(`${home}/pages/${draft.id}`);
    await page.getByRole('button', { name: /^Answers/ }).click();
    await page.getByRole('button', { name: /הברך/ }).click();
    const answers = page.getByRole('dialog');
    await expect(answers.locator('dd').first()).toHaveText('הברך & <b>me</b>');
    await expect(answers.getByRole('link', { name: 'Dana Levi' })).toBeVisible();
  } finally {
    await agent.close();
    await rm(directory, { recursive: true, force: true });
  }
});
