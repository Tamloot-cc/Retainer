import { expect, test } from './fixtures.js';
import { openWorkspacePage, signIn } from './helpers.js';

test.use({ tamlootFixture: true });

test('installs Tamloot with workspace AI off and keeps a destination the admin chose not to import dismissed', async ({
  page,
  retainer: r,
}) => {
  await signIn(page, r.url, r.keys.user);
  await openWorkspacePage(page, 'Extensions');
  await page.getByRole('link', { name: /^Set up Tamloot/ }).click();
  await expect(page.getByRole('checkbox', { name: /Anthropic/ })).not.toBeChecked();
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
  expect((await r.request('/workspace/extension-ai', undefined, r.keys.user)).enabled).toBe(false);
  await r.finishConfigure(true);
  await page.goto(`${r.url}/app/extensions/${installed.id}/bindings`);
  await page.getByRole('combobox', { name: 'Create people', exact: true }).selectOption('never');
  await expect
    .poll(
      async () =>
        (await r.request(`/extensions/${installed.id}`, undefined, r.keys.user)).settings
          .createPeople,
    )
    .toBe('never');
});

test('the workspace AI switch changes the saved decision', async ({ page, retainer: r }) => {
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/settings`);
  const toggle = page.getByRole('switch', { name: /Anthropic/ });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect
    .poll(async () => (await r.request('/workspace/extension-ai', undefined, r.keys.user)).enabled)
    .toBe(true);
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect
    .poll(async () => (await r.request('/workspace/extension-ai', undefined, r.keys.user)).enabled)
    .toBe(false);
});
