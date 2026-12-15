import { expect, test } from './fixtures.js';
import { openWorkspacePage, signIn } from './helpers.js';

test.use({ configureAiFixture: true });

test('shows the AI access review before applying an extension update', async ({
  page,
  retainer: r,
}) => {
  const id = await r.previousConfiguration();
  await signIn(page, r.url, r.keys.user);
  await openWorkspacePage(page, 'Extensions');
  const card = page.getByRole('link', { name: /browser-configure/ });
  await expect(card.getByText('Update needs review')).toBeVisible();
  const screenshots = process.env.RETAINER_EXTENSION_AI_SCREENSHOTS;
  if (screenshots) await card.screenshot({ path: `${screenshots}/update-card.png` });
  await card.click();
  await expect(page).toHaveURL(`${r.url}/app/extensions/${id}`);
  await expect(page.getByText('Version 1.0.0', { exact: true })).toBeVisible();
  await expect(page.getByText(/Review the new AI access/)).toBeVisible();
  if (screenshots)
    await page.locator('main').screenshot({ path: `${screenshots}/update-hold.png` });
  await page.getByRole('link', { name: 'Upgrade to 2.0.0' }).click();
  await expect(page.getByText(/This extension can send workspace data to Anthropic/)).toBeVisible();
  if (screenshots)
    await page.locator('main').screenshot({ path: `${screenshots}/update-review.png` });
  const apply = page.getByRole('button', { name: 'Apply update' });
  await expect(apply).toHaveAccessibleDescription(/send workspace data to Anthropic/);
  await apply.click();
  await expect(page.getByText('Version 2.0.0', { exact: true })).toBeVisible();
});
