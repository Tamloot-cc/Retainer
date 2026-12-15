import { runCli } from '../src/operator/commands.js';
import { createOrganization } from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { expect, test } from './accounts-fixtures.js';

test.use({ platformAdmin: true, hostedOnboarding: true, withMicrosoft: false });

test('manages a staff workspace while another organization stays open', async ({
  page,
  context,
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

  await expect(second.getByText('Managing Beta / Sales')).toBeVisible();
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
  await expect(second.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
  await expect(second.getByRole('link', { name: 'Activity', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  );
});
