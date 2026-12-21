import { runCli } from '../src/operator/commands.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { expect, test } from './accounts-fixtures.js';
import { selectViewLevel } from './helpers.js';
import { isolatedName } from './localization-helpers.js';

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
  await expect(
    page.getByRole('heading', { name: 'Companies', level: 1, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: `No ${isolatedName('Companies')} yet`, exact: true }),
  ).toBeVisible();
  await selectViewLevel(page, 'Simple');
  await expect(page.getByRole('searchbox', { name: 'Search this view' })).toBeVisible();
  await expect(page.getByRole('button', { name: `New ${isolatedName('Company')}` })).toHaveCount(0);
  await selectViewLevel(page, 'Agent');
  await expect(page.getByRole('button', { name: `New ${isolatedName('Company')}` })).toHaveCount(0);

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
  await selectViewLevel(page, 'Simple');
  await page.getByRole('button', { name: `New ${isolatedName('Company')}`, exact: true }).click();
  await expect(page.getByRole('dialog', { name: `New ${isolatedName('Company')}` })).toBeVisible();
  await expect(page.getByRole('button', { name: 'More details' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText('Managing Harbor Workshop / Workshop')).toBeVisible();
  expect(
    await accounts.owner`select 1 from workspace_members where user_id=${user.id}`,
  ).toHaveLength(0);
});

test('an admin selects the Simple sidebar for members on desktop and phone', async ({
  accounts,
  context,
  page,
}) => {
  const admin = { name: 'Clinic Admin', email: 'admin@sidebar.test' };
  const reader = { name: 'Clinic Reception', email: 'reception@sidebar.test' };
  const org = await createOrganization(accounts.owner, { name: 'Clinic' });
  const workspace = await createWorkspace(accounts.owner, {
    name: 'Clinic',
    slug: 'sidebar-clinic',
    organization: org.id,
    template: 'clinic',
  });
  await accounts.signIn(context, admin);
  await setOrganizationMember(accounts.owner, {
    organization: org.id,
    email: admin.email,
    role: 'owner',
  });
  await page.goto(`${accounts.url}/app/w/sidebar-clinic/settings`);
  const patients = page.getByRole('checkbox', { name: 'Patients', exact: true });
  await expect(patients).toBeChecked();
  await expect(patients).toBeDisabled();
  await page.getByRole('checkbox', { name: 'Calendar', exact: true }).uncheck();
  await page.getByRole('checkbox', { name: 'Tasks', exact: true }).uncheck();
  await page.getByRole('button', { name: 'Save sidebar' }).click();
  await expect(page.getByRole('button', { name: 'Save sidebar' })).toBeDisabled();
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
  await page.goto(`${accounts.url}/app/w/sidebar-clinic/settings`);
  await selectViewLevel(page, 'Simple');
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(nav.getByRole('link', { name: 'Patients' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Calendar' })).toHaveCount(0);
  await expect(nav.getByRole('link', { name: 'Tasks' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Simple view sidebar' })).toHaveCount(0);

  // A slow or failed layout read should leave the ordinary navigation usable.
  const path = '**/v1/workspace/simple-sidebar';
  let finishRead: () => void = () => {};
  const pendingRead = new Promise<void>((resolve) => {
    finishRead = resolve;
  });
  await page.route(path, async (route) => {
    await pendingRead;
    await route.fulfill({
      status: 403,
      json: { error: { code: 'forbidden', message: 'Unavailable' } },
    });
  });
  await page.reload();
  try {
    await expect(nav.getByRole('link', { name: 'Calendar' })).toBeVisible();
    const failedRead = page.waitForResponse(
      (response) =>
        response.url().endsWith('/v1/workspace/simple-sidebar') && response.status() === 403,
    );
    finishRead();
    await failedRead;
    await expect(nav.getByRole('link', { name: 'Calendar' })).toBeVisible();
  } finally {
    finishRead();
    await page.unroute(path);
  }
  await page.reload();
  await expect(nav.getByRole('link', { name: 'Patients' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Calendar' })).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await expect(nav.getByRole('link', { name: 'Patients' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Calendar' })).toHaveCount(0);
});
