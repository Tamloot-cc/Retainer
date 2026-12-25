import { expect, test } from './accounts-fixtures.js';

// Settings → Memory and "This agent works for me" (personal memory spec 4.3,
// 4.8): an agent key that works for its creator writes both memories, and
// the person reviews and removes them, one fact at a time, in the browser.

test('a person gives an agent their memory, then reviews and removes it', async ({
  page,
  context,
  accounts: a,
}) => {
  await a.signIn(context, { email: 'noa@example.test', name: 'Noa' });
  await page.goto(`${a.url}/app/`);
  await page.getByLabel('Name your workspace').fill('Memory');
  await page.getByLabel('Template').selectOption('starter');
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page).toHaveURL(/\/app\/w\/memory-/);
  const settings = `${page.url()}settings`;

  await page.goto(`${settings}?tab=connections`);
  await page.getByRole('button', { name: 'Create key' }).click();
  await page.getByRole('textbox', { name: 'Name' }).fill('My assistant');
  await page.getByRole('checkbox', { name: 'This agent works for me' }).check();
  await page.getByRole('dialog').getByRole('button', { name: 'Create key' }).click();
  const key = (await page.locator('code').filter({ hasText: 'rtn_' }).textContent())?.trim() ?? '';
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByText('Works for Noa')).toBeVisible();

  const remember = (profile: string, text: string) =>
    fetch(`${a.url}/v1/records/${profile}/facts`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
  expect((await remember('me', 'Noa prefers short emails')).status).toBe(201);
  expect((await remember('workspace', 'Deals over $50k need the CFO')).status).toBe(201);

  await page.goto(`${settings}?tab=memory`);
  const about = (name: string) => page.getByRole('list', { name });
  await expect(about('About this workspace')).toContainText('Deals over $50k need the CFO');
  await expect(about('About you')).toContainText('Noa prefers short emails');
  await page.getByRole('button', { name: /^About .*About you/ }).click();
  await expect(page.getByRole('tooltip')).toContainText('Only you and your agents see this.');
  await page.keyboard.press('Escape');

  // Row actions show on hover, over the time.
  await about('About this workspace').getByRole('listitem').hover();
  await about('About this workspace').getByRole('button', { name: 'Remove' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByText('Agents add what they learn about this team here.')).toBeVisible();

  // Personal facts go one at a time too: there is no "Clear all".
  await expect(page.getByRole('button', { name: 'Clear all' })).toHaveCount(0);
  await about('About you').getByRole('listitem').hover();
  await about('About you').getByRole('button', { name: 'Remove' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByText('Agents that work for you add what they learn')).toBeVisible();
  const left = await fetch(`${a.url}/v1/records/me/facts`, {
    headers: { authorization: `Bearer ${key}` },
  });
  expect(await left.json()).toMatchObject({ profile: 'me', facts: [] });
});
