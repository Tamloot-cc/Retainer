import { runCli } from '../src/operator/commands.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { expect, test } from './accounts-fixtures.js';

test.use({ platformAdmin: true, withMicrosoft: false });

test('a hosted viewer remains read-only across Simple and Agent and staff retains its own scope', async ({
  accounts,
  context,
  page,
}) => {
  const org = await createOrganization(accounts.owner, { name: 'Harbor Workshop' });
  const workspace = await createWorkspace(accounts.owner, {
    name: 'Workshop',
    slug: 'simple-workshop',
    organization: org.id,
    template: 'sales',
  });
  const reader = { name: 'Dana Reader', email: 'reader@workshop.test' };
  await accounts.signIn(context, reader);
  await setOrganizationMember(accounts.owner, {
    organization: org.id,
    email: reader.email,
    role: 'member',
  });
  await setWorkspaceMember(accounts.owner, {
    workspace: workspace.id,
    email: reader.email,
    role: 'viewer',
  });
  const list = `${accounts.url}/app/w/simple-workshop/o/company`;
  await page.goto(list);
  await expect(page.getByRole('heading', { name: 'Companies' })).toBeVisible();
  await page.getByRole('button', { name: /^Account: / }).click();
  await page.getByRole('menuitemradio', { name: 'Simple', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('searchbox', { name: 'Search this view' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'New company' })).toHaveCount(0);
  await page.getByRole('button', { name: /^Account: / }).click();
  await page.getByRole('menuitemradio', { name: 'Agent', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'New company' })).toHaveCount(0);

  const staff = { name: 'Riley Staff', email: 'staff@workshop.test' };
  await accounts.signIn(context, staff);
  const [user] = await accounts.owner<
    { id: string }[]
  >`select id from users where email=${staff.email}`;
  if (!user) throw new Error('Missing synthetic staff account');
  expect(
    await runCli(['platform-admin', 'grant', '--user-id', user.id, '--json'], {
      sql: accounts.owner,
      out: () => {},
      err: () => {},
    }),
  ).toBe(0);
  await page.goto(`${accounts.url}/app/staff/w/simple-workshop/o/company`);
  await expect(page.getByText('Managing Harbor Workshop / Workshop')).toBeVisible();
  await page.getByRole('button', { name: /^Account: / }).click();
  await page.getByRole('menuitemradio', { name: 'Simple', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'New company', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'New company' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'More details' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText('Managing Harbor Workshop / Workshop')).toBeVisible();
  expect(
    await accounts.owner`select 1 from workspace_members where user_id=${user.id}`,
  ).toHaveLength(0);
});
