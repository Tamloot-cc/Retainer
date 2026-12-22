import { browserInboxManifest, expect, test } from './fixtures.js';
import { signIn } from './helpers.js';
import { chooseKeyLanguage } from './localization-helpers.js';

test.use({ inboxFixture: true });
const install = `/app/extensions/new/${browserInboxManifest.universalId}`;

test('chooses the workspace email address by keyboard and keeps it on reinstall', async ({
  page,
  retainer: r,
}) => {
  await signIn(page, r.url, r.keys.user);
  await page.goto(r.url + install);
  const field = page.getByLabel('Email address (required)');
  const form = page.locator('form', { has: field });
  const status = form.getByRole('status');
  await field.focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Billing');
  await expect(status).toHaveText('Not available');
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await page.keyboard.type('..x');
  await expect(status).toContainText('Use 3 to 64 characters');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Dana.Clinic');
  await expect(status).toHaveText('Available');
  await expect(form.getByText('This address can’t be changed later.')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/extensions\/[0-9a-f-]{36}$/);

  const address = 'dana.clinic@inbox.example.com';
  await expect(page.getByText(address, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy email address' })).toBeVisible();
  const [installed] = (await r.request('/extensions', undefined, r.keys.user)).installations;
  expect(installed.settings.address).toBe(address);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByLabel(/Email address/)).toHaveCount(0);

  // A member without admin sees the address too.
  expect(
    (await r.request(`/extensions/${installed.id}`, undefined, r.keys.reader)).settings,
  ).toEqual(installed.settings);

  await r.request(`/extensions/${installed.id}/uninstall`, {}, r.keys.user);
  await expect
    .poll(
      async () => (await r.request(`/extensions/${installed.id}`, undefined, r.keys.user)).state,
    )
    .toBe('uninstalled');
  await page.goto(r.url + install);
  await expect(page.getByText(address, { exact: true })).toBeVisible();
  await expect(page.getByText(/It can’t be changed/)).toBeVisible();
  await expect(page.getByRole('textbox')).toHaveCount(0);
  await page.getByRole('button', { name: 'Install', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/extensions/${installed.id}$`));
});

test('keeps the address left to right in Hebrew', async ({ page, retainer: r }) => {
  await signIn(page, r.url, r.keys.user);
  await chooseKeyLanguage(page, 'he');
  await page.goto(r.url + install);
  const field = page.getByLabel('כתובת אימייל (חובה)');
  await field.fill('dana-clinic');
  await expect(page.locator('form').getByRole('status')).toHaveText('זמין');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  const name = await field.boundingBox();
  const domain = await page.getByText('@inbox.example.com', { exact: true }).boundingBox();
  if (!name || !domain) throw new Error('missing address');
  // The domain follows the name on its right, as in an address.
  expect(domain.x).toBeGreaterThanOrEqual(name.x + name.width);
  await page.getByRole('button', { name: 'התקנה', exact: true }).click();
  const shown = page.getByText('dana-clinic@inbox.example.com', { exact: true });
  await expect(shown).toBeVisible();
  await expect(shown).toHaveCSS('direction', 'ltr');
});
