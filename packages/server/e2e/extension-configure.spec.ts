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
  const row = select.locator('../..');
  await expect(select.locator('option:checked')).toHaveText('address');
  await row.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect
    .poll(
      async () =>
        (await r.request(`/extensions/${installed.id}`, undefined, r.keys.user)).bindingChoices
          .company.fields.headquarters,
    )
    .toMatchObject({ action: 'existing', field: 'address' });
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
});
