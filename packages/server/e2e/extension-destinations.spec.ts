import { expect, test } from './fixtures.js';
import { openWorkspacePage, signIn } from './helpers.js';
import { chooseKeyLanguage } from './localization-helpers.js';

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
  const shot = async (name: string) => {
    if (screenshots) await page.screenshot({ path: `${screenshots}/${name}.png`, fullPage: true });
  };
  const save = page.getByRole('button', { name: 'Save settings' });
  await expect(page.getByRole('radio', { name: 'All meetings, and add new people' })).toBeChecked();
  // Agreed to when it was installed: said, not asked again.
  await expect(page.getByText('Everyone in this workspace can read imported')).toBeVisible();
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  await expect(save).toBeDisabled();
  await page.getByRole('radio', { name: 'Only meetings with people you already have' }).check();
  await page.getByRole('button', { name: /^When a meeting is deleted/ }).click();
  await page.getByRole('option', { name: 'Keep what was imported' }).click();
  await shot('en-settings');
  await save.click();
  await expect(page.getByText('Settings saved.')).toBeVisible();
  expect(
    (await r.request(`/extensions/${installed.id}`, undefined, r.keys.user)).settings,
  ).toMatchObject({ createPeople: 'known_only', onSourceDelete: 'keep' });
  await r.finishConfigure(true);
  const tabs = ['overview', 'connections', 'bindings', 'settings', 'runs'];
  for (const tab of tabs) {
    await page.goto(`${r.url}/app/extensions/${installed.id}?tab=${tab}`);
    await expect(page.getByRole('heading', { name: 'Tamloot', level: 1 })).toBeVisible();
    await expect(page.getByText(/^Loading/)).toHaveCount(0);
    await shot(`en-${tab}`);
  }
  await chooseKeyLanguage(page, 'he');
  for (const tab of tabs) {
    await page.goto(`${r.url}/app/extensions/${installed.id}?tab=${tab}`);
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.getByRole('heading', { name: 'Tamloot', level: 1 })).toBeVisible();
    await expect(page.getByText(/^טוען/)).toHaveCount(0);
    if (tab === 'settings')
      await expect(
        page.getByRole('radio', { name: 'רק פגישות עם אנשים שכבר קיימים' }),
      ).toBeChecked();
    await shot(`he-${tab}`);
    await page.setViewportSize({ width: 320, height: 800 });
    expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
    await shot(`he-${tab}-phone`);
    await page.setViewportSize({ width: 1440, height: 1000 });
  }
  await chooseKeyLanguage(page, 'en');
  await page.goto(`${r.url}/app/settings`);
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  await expect(page.getByRole('switch', { name: /Anthropic/ })).toHaveCount(0);
  if (screenshots) await page.locator('main').screenshot({ path: `${screenshots}/settings.png` });
});
