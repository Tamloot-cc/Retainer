import { expect, test } from './fixtures.js';
import { openWorkspacePage, signIn } from './helpers.js';

test.use({ configureFixture: true });

test('installs immediately, then approves a suggested field on the active installation', async ({
  page,
  retainer: r,
}) => {
  await signIn(page, r.url, r.keys.user);
  await openWorkspacePage(page, 'Extensions');
  await page.getByRole('link', { name: 'Set up browser-configure', exact: true }).click();
  await page.getByRole('button', { name: 'Install', exact: true }).click();
  await expect(page).toHaveURL(/\/extensions\/[0-9a-f-]{36}$/);
  const [installed] = (await r.request('/extensions', undefined, r.keys.user)).installations;
  expect(installed.state).toBe('installing');
  expect(installed.grantedScopes).toEqual(['read', 'write']);
  expect(installed.waiting).toContainEqual(expect.objectContaining({ key: 'headquarters' }));
  await r.finishConfigure(true);
  await r.finishConfigure();
  await page.goto(`${r.url}/app/extensions`);
  await expect(page.getByText(/Headquarters.*waiting/)).toBeVisible();
  const select = page.getByLabel('Headquarters', { exact: true });
  // The row's actions share its label as their description.
  const labelId = `${await select.getAttribute('id')}-label`;
  await expect(select.locator('option:checked')).toHaveText('Address');
  await page
    .getByRole('button', { name: 'Approve', exact: true })
    .and(page.locator(`[aria-describedby="${labelId}"]`))
    .click();
  await expect
    .poll(
      async () =>
        (await r.request(`/extensions/${installed.id}`, undefined, r.keys.user)).bindingChoices
          .company.fields.headquarters,
    )
    .toMatchObject({ action: 'existing', field: 'address' });
  await r.finishConfigure(true);
  await page.goto(`${r.url}/app/extensions/${installed.id}/bindings`);
  await page.locator('summary').filter({ hasText: 'Companies' }).click();
  await page.getByRole('button', { name: 'Change Headquarters', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
  await page.getByRole('combobox', { name: 'Headquarters', exact: true }).selectOption('skip');
  await page.getByRole('button', { name: 'Stop importing' }).click();
  await expect
    .poll(
      async () =>
        (await r.request(`/extensions/${installed.id}`, undefined, r.keys.user)).bindingChoices
          .company.fields.headquarters,
    )
    .toMatchObject({ action: 'skip' });
});

test('upgrades automatically and shows only the destinations that need an admin', async ({
  page,
  retainer: r,
}) => {
  const id = await r.previousConfiguration();
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/extensions/${id}`);
  await expect(page.getByText(/Waiting for destinations/)).toContainText('Headquarters');
  const detail = await r.request(`/extensions/${id}`, undefined, r.keys.user);
  expect(detail.version).toBe('2.0.0');
  expect(detail.availableUpgrade).toBeUndefined();
  await page.goto(`${r.url}/app/extensions/${id}/bindings`);
  await expect(page.getByRole('heading', { name: /Needs review/ })).toBeVisible();
  await expect(page.getByLabel('Headquarters', { exact: true })).toBeVisible();
  await expect(page.getByText('Other destinations')).toBeVisible();
  if (process.env.RETAINER_MAPPING_SCREENSHOTS)
    await page.screenshot({ path: `${process.env.RETAINER_MAPPING_SCREENSHOTS}/pending.png` });
});
