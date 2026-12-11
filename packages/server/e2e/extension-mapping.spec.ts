import { browserExaMappingManifest, expect, test } from './fixtures.js';
import { openWorkspacePage, signIn } from './helpers.js';

test.use({ mappingFixture: true });

test('reviews and approves binding choices, then replans one output', async ({
  page,
  retainer: r,
}) => {
  await signIn(page, r.url, r.keys.user);
  await openWorkspacePage(page, 'Extensions');
  await page.getByRole('link', { name: 'Set up browser-enrichment', exact: true }).click();
  const screen = page.getByRole('main');
  const companies = screen.getByRole('listitem', { name: 'Companies' });
  for (const count of ['1 existing', '1 new', '1 skipped']) {
    await expect(companies.getByText(count, { exact: true })).toBeVisible();
  }
  await expect(companies.getByRole('button', { name: /^Headquarters/ })).toBeHidden();
  const fields = companies.getByText('Adjust fields', { exact: true });
  await fields.locator('..').focus();
  await page.keyboard.press('Enter');
  const description = companies.getByText(
    'Employees the provider finds, mostly from public profiles.',
  );
  await expect(description).toBeHidden();
  await companies.getByText('About these fields', { exact: true }).click();
  await expect(description).toBeVisible();
  await companies.getByRole('button', { name: /^Headquarters/ }).click();
  await page.getByRole('option', { name: 'Address', exact: true }).click();
  await expect(companies.getByText('2 existing', { exact: true })).toBeVisible();
  expect((await r.request('/extensions', undefined, r.keys.user)).installations).toHaveLength(0);
  await screen.getByRole('button', { name: 'Install', exact: true }).click();
  await expect(page).toHaveURL(/\/extensions\/[0-9a-f-]{36}$/);
  const [installed] = (await r.request('/extensions', undefined, r.keys.user)).installations;
  const details = await r.request(`/extensions/${installed.id}`, undefined, r.keys.user);
  expect(details.bindingChoices.company.fields.headquarters).toMatchObject({
    action: 'existing',
    field: 'address',
  });
});

test('keeps review and approval within reach on mobile with Exa’s full field list', async ({
  page,
  retainer: r,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/extensions/new/${browserExaMappingManifest.universalId}`);
  const companies = page.getByRole('listitem', { name: 'Companies' });
  await expect(companies.getByText('12 new')).toBeVisible();
  await expect(companies.getByRole('button', { name: /^Employee count/ })).toBeHidden();
  const install = page.getByRole('button', { name: 'Install', exact: true });
  await install.scrollIntoViewIfNeeded();
  await expect(install).toBeInViewport();
  await companies.getByText('Adjust fields', { exact: true }).click();
  await expect(companies.getByRole('button', { name: /^Employee count/ })).toBeVisible();
});

test('an agent can preview bindings but cannot approve them', async ({ retainer: r }) => {
  const body = {
    registrationId: 'c3b4d6e2-6a53-4b8c-9f1e-2d7a8b9c0e14',
    version: '1.0.0',
    settings: {},
    bindings: { company: { action: 'existing', objects: ['company'] } },
  };
  const plan = await r.request('/extensions/preview', body, r.keys.agent);
  expect(plan.bindings.company).toMatchObject({ action: 'existing', objects: ['company'] });
  await expect(
    r.request('/extensions', { ...body, planDigest: plan.planDigest }, r.keys.agent),
  ).rejects.toThrow(/forbidden/);
  expect((await r.request('/extensions', undefined, r.keys.user)).installations).toHaveLength(0);
});

test('reviews Exa destinations from a direct link while the extension is disabled', async ({
  page,
  retainer: r,
}) => {
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/extensions/new/${browserExaMappingManifest.universalId}`);
  await page.getByRole('button', { name: 'Install', exact: true }).click();
  await expect(page).toHaveURL(/\/extensions\/[0-9a-f-]{36}$/);
  const [installed] = (await r.request('/extensions', undefined, r.keys.user)).installations;
  await page.goto(`${r.url}/app/extensions/${installed.id}/bindings`);
  await expect(page.getByRole('heading', { name: 'Exa Enrichment destinations' })).toBeVisible();
  await expect(page.getByText('No pending decisions')).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Change Website', includeHidden: true }),
  ).toBeHidden();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    if (process.env.RETAINER_MAPPING_SCREENSHOTS)
      await page.screenshot({
        path: `${process.env.RETAINER_MAPPING_SCREENSHOTS}/exa-${width}.png`,
      });
  }
  await page.locator('summary').filter({ hasText: 'Companies' }).click();
  await expect(page.getByText('Enable this extension to change destinations.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Change Website', exact: true })).toBeDisabled();
  await expect(page.getByRole('link', { name: 'Back to extension' })).toHaveAttribute(
    'href',
    new RegExp(`/extensions/${installed.id}$`),
  );
});
