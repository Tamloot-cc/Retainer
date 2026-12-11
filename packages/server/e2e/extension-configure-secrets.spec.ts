import { expect, test } from './fixtures.js';
import { signIn } from './helpers.js';

test.use({ configureSecretFixture: true });
test('resumes a stopped upgrade with the requested provider key', async ({ page, retainer: r }) => {
  const id = await r.previousConfiguration();
  const detail = await r.request(`/extensions/${id}`, undefined, r.keys.user);
  expect(detail.availableUpgrade).toMatchObject({
    reason: 'input_required',
    inputKeys: ['providerKey'],
  });
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/extensions/${id}/upgrade`);
  await page.getByLabel('Provider key (required)').fill('target-key');
  await page.getByRole('button', { name: 'Apply update' }).click();
  await expect(page).toHaveURL(new RegExp(`/extensions/${id}$`));
  const upgraded = await r.request(`/extensions/${id}`, undefined, r.keys.user);
  expect(upgraded.version).toBe('2.0.0');
  expect(upgraded.secrets.providerKey).toBe(true);
});
