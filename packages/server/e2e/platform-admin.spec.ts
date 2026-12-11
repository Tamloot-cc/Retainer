import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { runCli } from '../src/operator/commands.js';
import { createOrganization, setOrganizationMember } from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { expect, test } from './accounts-fixtures.js';

test.use({ platformAdmin: true, hostedOnboarding: true, withMicrosoft: false });

test('authors and approves from a staff review link while another organization stays open', async ({
  page,
  context,
  browser,
  accounts,
}) => {
  const { url, owner, anthropic } = accounts;
  if (!anthropic) throw new Error('The staff authoring test needs the model fixture');
  async function sales(name: string) {
    const org = await createOrganization(owner, { name });
    return createWorkspace(owner, {
      name: 'Sales',
      slug: `${name.toLowerCase()}-sales`,
      organization: org.id,
      template: 'sales',
    });
  }
  const acme = await sales('Acme');
  const email = 'staff@example.test';
  await accounts.signIn(context, { email, name: 'Riley Staff' });
  const [staff] = await owner<{ id: string }[]>`select id from users where email=${email}`;
  if (!staff) throw new Error('Sign-in did not create the staff account');
  let grantOutput = '';
  expect(
    await runCli(['platform-admin', 'grant', '--user-id', staff.id, '--json'], {
      sql: owner,
      out: (line) => {
        grantOutput += line;
      },
      err: (line) => {
        throw new Error(line);
      },
    }),
  ).toBe(0);
  const { grantId } = JSON.parse(grantOutput);
  const beta = await sales('Beta');
  await page.goto(`${url}/app/`);
  await expect(page.getByRole('heading', { name: 'Manage workspaces' })).toBeVisible();
  const search = page.getByRole('searchbox', { name: 'Organization or workspace name' });
  await search.fill('Sales');
  await search.press('Enter');
  await expect(page.getByRole('link', { name: /Acme \/ Sales/ })).toBeVisible();
  const betaHref = await page.getByRole('link', { name: /Beta \/ Sales/ }).getAttribute('href');
  await page.getByRole('link', { name: /Acme \/ Sales/ }).click();
  await expect(page.getByText('Managing Acme / Sales')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to workspaces' })).toHaveAttribute(
    'href',
    '/app/staff/workspaces',
  );
  const second = await context.newPage();
  await second.goto(`${url}${betaHref}`);
  await expect(second.getByText('Managing Beta / Sales')).toBeVisible();

  const headers = (workspace: string) => ({
    'x-retainer-workspace': workspace,
    'x-retainer-platform-admin': String(grantId),
    'x-retainer-client': 'web',
  });
  const created = await context.request.post(`${url}/v1/objects/company/records`, {
    headers: headers(acme.id),
    data: { values: { name: 'Acme account' } },
  });
  expect(created.status()).toBe(201);
  const { id: companyId } = await created.json();
  expect(
    (
      await context.request.get(`${url}/v1/records/${companyId}`, { headers: headers(beta.id) })
    ).status(),
  ).toBe(404);

  await page.getByRole('button', { name: 'Workspace', exact: true }).click();
  await page.getByRole('link', { name: 'Routines', exact: true }).click();
  await page.getByRole('link', { name: 'New routine' }).click();
  async function ask(target: Page, name: string, input: object, message: string) {
    anthropic?.enqueue({
      blocks: [{ type: 'tool_use', id: `toolu_${randomUUID().replaceAll('-', '')}`, name, input }],
      stopReason: 'tool_use',
    });
    anthropic?.enqueue({ blocks: [{ type: 'text', text: 'Done.' }], stopReason: 'end_turn' });
    const stream = target.waitForResponse((response) => response.url().endsWith('/stream'));
    await target.getByRole('textbox', { name: 'Message' }).fill(message);
    await target.getByRole('button', { name: 'Send', exact: true }).click();
    const text = await (await stream).text();
    const line = text
      .split('\n')
      .find((line) => line.startsWith('data: ') && line.includes('tool-output-available'));
    expect(line, text).toBeTruthy();
    return JSON.parse(line?.slice(6) ?? '{}').output;
  }
  const checked = await ask(
    page,
    'validate_routine',
    {
      manifest: {
        when: { kind: 'manual', object: 'company', label: 'Review' },
        uses: { tools: [], model: false },
      },
      code: 'export async function main({ record }: RoutineContext<"company">) { return record.id; }',
      wait: 0,
    },
    'Build and check a company review.',
  );
  expect(checked.sourceId).toBeTruthy();
  expect(await accounts.runRoutines()).toEqual({ executed: 1 });
  const preview = await ask(
    page,
    'preview_routine',
    { sourceId: checked.sourceId },
    'Dry-run the company review.',
  );
  expect(preview.previewId).toBeTruthy();
  expect(await accounts.runRoutines()).toEqual({ executed: 1 });
  const artifact = await ask(
    page,
    'prepare_build',
    {
      feature: 'routine',
      definition: {
        sourceId: checked.sourceId,
        previewId: preview.previewId,
        name: 'Review a company',
        description: 'Reviews a company.',
        summary: 'Reads the selected company.',
        report: { verdict: 'full', gaps: [] },
      },
    },
    'Prepare the draft.',
  );
  expect(artifact.previewPath).toBe(`/app/staff/builds/${acme.id}/${artifact.draftId}`);
  const chatPath = new URL(page.url()).pathname;
  await expect(page.getByRole('heading', { name: 'Review a company' })).toBeVisible();
  await expect
    .poll(async () => {
      const [activity] = await owner`select actor_id from feature_activity
      where workspace_id=${acme.id} and event='preview' and feature='routine'`;
      return activity?.actor_id;
    })
    .toBe(`staff:${staff.id}`);

  const review = await context.newPage();
  await review.goto(`${url}${artifact.previewPath}`);
  await expect(review).toHaveURL(
    new RegExp(`/app/staff/w/acme-sales/builds/${acme.id}/${artifact.draftId}$`),
  );
  await expect(review.getByText('Managing Acme / Sales')).toBeVisible();
  await expect(review.getByRole('heading', { name: 'Review a company' })).toBeVisible();
  await review.reload();
  await expect(review.getByText('Managing Acme / Sales')).toBeVisible();
  await review.getByRole('button', { name: 'Propose', exact: true }).click();
  await review.getByRole('link', { name: 'Review and approve' }).click();
  await review.setViewportSize({ width: 390, height: 844 });
  await review.getByRole('button', { name: /Approve version 1/ }).click();
  await review.getByRole('dialog').getByRole('button', { name: 'Approve version 1' }).click();
  await expect(review.getByText('Approved by Riley Staff')).toBeVisible();
  const routinePath = new URL(review.url()).pathname;
  const routineId = routinePath.split('/').at(-1);
  expect(
    await owner`select approved_by, built_by from routine_versions where routine_id=${routineId ?? ''}`,
  ).toEqual([
    {
      approved_by: expect.objectContaining({ id: staff.id, type: 'user' }),
      built_by: expect.objectContaining({ type: 'agent' }),
    },
  ]);

  await page.goto(`${url}${chatPath}`);
  await ask(
    page,
    'prepare_routine_run',
    { routineId, recordIds: [companyId] },
    'Run the review for Acme.',
  );
  await page.getByRole('button', { name: 'Run routine', exact: true }).click();
  const runLink = page.getByRole('link', { name: 'Open run', exact: true });
  await expect(runLink).toBeVisible();
  expect(await accounts.runRoutines()).toEqual({ executed: 1 });
  expect(
    await owner`select status, initiated_by from routine_runs where routine_id=${routineId ?? ''} and mode='run'`,
  ).toEqual([
    { status: 'succeeded', initiated_by: expect.objectContaining({ id: staff.id, type: 'user' }) },
  ]);
  await second.getByRole('button', { name: 'Workspace', exact: true }).click();
  await second.getByRole('link', { name: 'Routines', exact: true }).click();
  await expect(second.getByText('Managing Beta / Sales')).toBeVisible();
  await expect(second.getByText('Review a company')).toHaveCount(0);

  const customer = await browser.newContext();
  try {
    const email = 'acme-admin@example.test';
    await accounts.signIn(customer, { email, name: 'Acme Admin' });
    await setOrganizationMember(owner, { organization: acme.organizationId, email, role: 'owner' });
    const member = await customer.newPage();
    await member.goto(`${url}${routinePath.replace('/staff', '')}`);
    await expect(member.getByText('Approved by Riley Staff')).toBeVisible();
    const chat = chatPath.split('/').at(-1);
    expect(
      (
        await customer.request.get(`${url}/v1/agent/chats/${chat}`, {
          headers: { 'x-retainer-workspace': acme.id },
        })
      ).status(),
    ).toBe(404);
  } finally {
    await customer.close();
  }
  expect(await owner`select 1 from organization_members where user_id=${staff.id}`).toHaveLength(0);
  expect(await owner`select 1 from workspace_members where user_id=${staff.id}`).toHaveLength(0);

  await createWorkspace(owner, {
    name: 'Empty setup',
    slug: 'empty-setup',
    organization: beta.organizationId,
  });
  await second.goto(`${url}/app/staff/w/empty-setup`);
  await expect(second.getByRole('heading', { name: 'Empty setup' })).toBeVisible();
  await expect(second.getByRole('button', { name: 'Copy setup prompt' })).toHaveCount(0);
  const template = second.getByLabel('Template');
  await expect(template.locator('option[value="sales"]')).toBeAttached();
  await template.selectOption('sales');
  await second.getByRole('button', { name: 'Propose template' }).click();
  await second.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(second.getByText('Your workspace, at a glance.')).toBeVisible();
});
