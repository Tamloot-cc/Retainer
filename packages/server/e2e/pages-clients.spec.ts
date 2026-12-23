import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { RetainerClient } from '@retainer/sdk';
import type { PageSubmissionDetail, SavedPage } from '@retainer/shared';
import { createApiKey } from '../src/auth/keys.js';
import { callTool } from '../test/helpers/app.js';
import { INTAKE_HTML, INTAKE_PARAMETERS } from '../test/helpers/pages.js';
import { expect, test } from './accounts-fixtures.js';

const invocation = promisify(execFile);
const bin = fileURLToPath(new URL('../../cli/dist/index.js', import.meta.url));

test.use({ pagesFixture: true });

/** The acceptance workflow of docs/specs/pages.md §10, one client after another. */
test('MCP drafts, the CLI publishes, the web app shares, a visitor answers, all read the same', async ({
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
    const visit = await mcp('upsert_record', {
      object: 'appointment',
      values: { title: 'First visit', startsAt: '2027-01-12T08:00:00Z', patient: patient.id },
    });

    // Draft through MCP. The agent has no person behind it, so it can't go public.
    const draft = await mcp<SavedPage>('create_page', {
      title: 'Appointment intake',
      html: INTAKE_HTML,
      parameters: INTAKE_PARAMETERS,
    });
    const alone = await callTool<any>(agent, 'publish_page', { id: draft.id, revision: 1 });
    expect(alone).toMatchObject({ isError: true, body: { error: { code: 'trust_required' } } });

    // Edit through the CLI. Publishing waits for the person's trust, then acts at once.
    const file = join(directory, 'intake.html');
    await writeFile(file, INTAKE_HTML.replace('Before your visit', 'Before we meet'));
    const edited = await cli<SavedPage>(
      'page',
      'update',
      draft.id,
      '--revision',
      '1',
      '--file',
      file,
    );
    expect(edited).toMatchObject({ revision: 2, state: 'draft' });
    const publish = ['page', 'publish', draft.id, '--revision', '2', '--workspace', workspace.slug];
    const refused = await invocation(
      process.execPath,
      [bin, '--server', accounts.url, ...publish],
      { env: { ...process.env, XDG_CONFIG_HOME: directory } },
    ).catch((error: { code: number; stdout: string; stderr: string }) => error);
    expect(`${refused.stdout}${refused.stderr}`).toContain('trust_required');
    await accounts.owner`update cli_logins set trusted_at = now()`;
    expect((await run(publish)).result).toMatchObject({ state: 'published', version: 1 });

    // Share from the web app, seeing exactly what the visitor will.
    await page.goto(`${home}/pages/${draft.id}`);
    await page.getByRole('button', { name: 'Create link' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: /^Patient/ }).click();
    await page.getByRole('option', { name: 'Dana Levi' }).click();
    await dialog.getByLabel('Appointment time', { exact: true }).fill('10:00');
    await dialog.getByRole('button', { name: /^Related records/ }).click();
    await page.getByRole('combobox', { name: /Related records/ }).fill('First visit');
    await page.getByRole('option', { name: /First visit/ }).click();
    await page.keyboard.press('Escape');
    await dialog.getByRole('button', { name: 'Check link' }).click();
    await expect(dialog.locator('dd')).toHaveText(['Dana Levi', '10:00']);
    await dialog.getByRole('button', { name: 'Create link' }).click();
    const url = await dialog.getByLabel('Link address').inputValue();
    await dialog.getByRole('button', { name: 'Done' }).click();

    // A visitor with no Retainer account answers.
    const outside = await browser.newContext();
    const visitor = await outside.newPage();
    await visitor.goto(url);
    await expect(visitor.getByRole('heading', { name: 'Before we meet' })).toBeVisible();
    await expect(visitor.getByText('Hi Dana Levi, your appointment is at 10:00.')).toBeVisible();
    await visitor.getByRole('textbox').fill('הברך & <b>me</b>');
    await visitor.getByRole('button', { name: 'Send' }).click();
    await expect(visitor.getByRole('heading', { name: 'Thank you' })).toBeVisible();
    await outside.close();

    // Every client reads the same answer.
    const [summary] = (await sdk.pageSubmissions({ record: patient.id })).items;
    if (!summary) throw new Error('no answer');
    const expected = await sdk.pageSubmission(summary.id);
    expect(expected).toMatchObject({
      version: 1,
      intendedRecipient: { id: patient.id, parameter: 'patient' },
      context: [{ id: visit.id }],
      respondentVerified: false,
      answers: [{ name: 'topic', value: 'הברך & <b>me</b>' }],
    } satisfies Partial<Record<keyof PageSubmissionDetail, unknown>>);
    expect(await mcp('get_page_submission', { id: summary.id })).toEqual(expected);
    expect(await cli('page', 'submission', summary.id)).toEqual(expected);
    expect((await cli('page', 'submissions', '--page', draft.id)).items).toEqual([summary]);
    expect((await mcp('list_page_submissions', { page: draft.id })).items).toEqual([summary]);

    // The undo each deletion returns runs as it is.
    for (const target of [
      ['delete-submission', summary.id],
      ['delete', draft.id],
    ] as const) {
      const { undo } = await cli<{ undo: string }>('page', ...target);
      const [, ...command] = undo.replaceAll("'", '').split(' ');
      await run(command);
    }
    await cli('page', 'publish', draft.id, '--revision', '2');
    expect(await cli('page', 'submission', summary.id)).toEqual(expected);
    await page.getByRole('button', { name: /^Answers/ }).click();
    await page.getByRole('link', { name: /הברך/ }).click();
    const answers = page.getByRole('dialog');
    await expect(answers.locator('dd')).toHaveText(['הברך & <b>me</b>']);
    await expect(answers.getByRole('link', { name: 'Dana Levi' })).toBeVisible();
    await expect(answers.getByRole('link', { name: 'First visit' })).toBeVisible();
  } finally {
    await agent.close();
    await rm(directory, { recursive: true, force: true });
  }
});
