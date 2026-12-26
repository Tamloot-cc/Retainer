import { expect, test } from './fixtures.js';
import { openWorkspacePage, signIn } from './helpers.js';

test.use({ tamlootFixture: true });

test('discloses model access before install and keeps a skipped destination dismissed', async ({
  page,
  retainer: r,
}) => {
  await signIn(page, r.url, r.keys.user);
  await openWorkspacePage(page, 'Extensions');
  await page.getByRole('link', { name: /^Set up Tamloot/ }).click();
  await expect(page.getByText(/This extension can send workspace data to Anthropic/)).toBeVisible();
  await expect(page.getByRole('checkbox', { name: /Anthropic/ })).toHaveCount(0);
  const screenshots = process.env.RETAINER_EXTENSION_AI_SCREENSHOTS;
  if (screenshots) {
    await page.locator('main').screenshot({ path: `${screenshots}/install.png` });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('main').screenshot({ path: `${screenshots}/install-mobile.png` });
    await page.setViewportSize({ width: 1440, height: 1000 });
  }
  await page.getByText('Allow members to share Tamloot meetings').click();
  const tasks = page.getByRole('listitem', { name: 'Tasks' });
  await tasks.getByRole('button', { name: /^Where tasks go/ }).click();
  await page.getByRole('option', { name: 'Don’t import' }).click();
  await page.getByRole('button', { name: 'Install', exact: true }).click();
  await expect(page).toHaveURL(/\/extensions\/[0-9a-f-]{36}$/);
  const [installed] = (await r.request('/extensions', undefined, r.keys.user)).installations;
  // "Don't import" is a decision, not a postponement: nothing waits for it.
  expect(installed.waiting).not.toContainEqual(
    expect.objectContaining({ kind: 'binding', key: 'task' }),
  );
  expect(
    (await r.request(`/extensions/${installed.id}`, undefined, r.keys.user)).bindingChoices.task,
  ).toEqual({ action: 'skip' });
  await r.finishConfigure(true);
  await page.goto(`${r.url}/app/extensions/${installed.id}?tab=settings`);
  await expect(page.getByText('Only import meetings with someone already')).toBeVisible();
  await page.getByRole('button', { name: /^Create people/ }).click();
  await page.getByRole('option', { name: 'Never' }).click();
  await expect
    .poll(
      async () =>
        (await r.request(`/extensions/${installed.id}`, undefined, r.keys.user)).settings
          .createPeople,
    )
    .toBe('never');
  await page.goto(`${r.url}/app/settings`);
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  await expect(page.getByRole('switch', { name: /Anthropic/ })).toHaveCount(0);
  if (screenshots) await page.locator('main').screenshot({ path: `${screenshots}/settings.png` });
});
