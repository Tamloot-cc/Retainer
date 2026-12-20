import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from './fixtures.js';
import { selectViewLevel, signIn } from './helpers.js';

test.use({ agentFixture: true, workspaceTemplate: 'sales' });

test('Simple keeps saved dashboard data and Chat starters while direct configuration is available in Standard', async ({
  page,
  retainer: r,
}) => {
  await r.request('/objects/company/records', { values: { name: 'Harbor Workshop' } }, r.keys.user);
  const dashboard = await r.request(
    '/dashboards',
    {
      name: 'Workshop snapshot',
      program: [
        'root = Dashboard("Workshop snapshot", [Metric("Companies tracked", companies.total)])',
        'companies = Query("aggregate_records", {object: "company"}, {total: 0})',
      ].join('\n'),
    },
    r.keys.user,
  );
  await signIn(page, r.url, r.keys.user);
  await selectViewLevel(page, 'Simple');
  await page.goto(`${r.url}/app/dashboards/${dashboard.id}`);
  await expect(
    page.getByRole('region', { name: 'Companies tracked' }).getByText('1', { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Dashboard actions' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Edit with agent' })).toBeVisible();
  const shots = process.env.RETAINER_SIMPLE_OPERATIONS_SHOTS;
  if (shots) {
    await mkdir(shots, { recursive: true });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.screenshot({
        path: join(shots, `simple-dashboard-${width === 390 ? 'phone' : 'desktop'}.png`),
        animations: 'disabled',
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  await page.keyboard.press('ControlOrMeta+.');
  await page.getByRole('button', { name: 'Dashboard actions' }).click();
  await expect(page.getByRole('menuitem', { name: 'Rename', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.goto(`${r.url}/app/chat?new=dashboard`);
  const message = page.getByRole('textbox', { name: 'Message' });
  await message.fill('Show me records by month');
  for (let cycle = 0; cycle < 3; cycle++) await page.keyboard.press('ControlOrMeta+.');
  await expect(message).toHaveValue('Show me records by month');
  await page.getByRole('button', { name: /^Account: / }).click();
  await expect(page.getByRole('menuitemradio', { name: 'Simple', exact: true })).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  expect(r.anthropic?.requests).toHaveLength(0);
  if (shots) {
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.screenshot({
        path: join(shots, `simple-chat-draft-${width === 390 ? 'phone' : 'desktop'}.png`),
        animations: 'disabled',
      });
    }
  }
});
