import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { signIn } from './helpers.js';
import { isolatedName } from './localization-helpers.js';

const reference = (page: Page) => page.getByRole('dialog', { name: 'Keyboard shortcuts' });
const keys = (page: Page) => page.keyboard;
const shots = process.env.RETAINER_SHORTCUT_SCREENSHOTS;

async function screenshot(page: Page, name: string) {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`), animations: 'disabled' });
}

async function setPlatform(page: Page, platform: string) {
  await page.addInitScript((value) => {
    Object.defineProperty(navigator, 'platform', { value });
  }, platform);
}

test('Mac help describes the active list and preserves selection, typing and focus', async ({
  page,
  retainer: r,
}) => {
  await setPlatform(page, 'MacIntel');
  for (const name of ['Alex Morgan', 'Dana Levi']) {
    await r.request('/objects/person/records', { values: { name } });
  }
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/o/person`);
  const people = page.getByRole('table');
  await expect(people.getByRole('link', { name: 'Alex Morgan' })).toBeVisible();
  await keys(page).press('j');
  const first = people.getByRole('link', { name: 'Alex Morgan' });
  const second = people.getByRole('link', { name: 'Dana Levi' });
  await expect(first).toBeFocused();
  await keys(page).press('j');
  await expect(second).toBeFocused();
  await keys(page).press('k');
  await expect(first).toBeFocused();

  await keys(page).press('?');
  const help = reference(page);
  const search = help.getByRole('searchbox', { name: 'Search shortcuts' });
  await expect(search).toBeFocused();
  await expect(help.getByText('People', { exact: true })).toBeVisible();
  await expect(help.getByText('Next / previous record')).toBeVisible();
  await expect(help.getByText(`New ${isolatedName('Person')}`)).toBeVisible();
  await expect(help.locator('kbd').filter({ hasText: '⌘' }).first()).toBeVisible();
  await screenshot(page, 'desktop-mac-list-shortcuts');
  await search.fill('workspace cmd k');
  await expect(help.getByText('Search workspace')).toBeVisible();
  await expect(help.getByText(`New ${isolatedName('Person')}`)).toHaveCount(0);
  await search.fill('no such shortcut');
  await expect(help.getByText('No matching shortcuts.')).toBeVisible();
  await keys(page).press('Escape');
  await expect(first).toBeFocused();

  await keys(page).press('x');
  await expect(
    people.getByRole('checkbox', { name: 'Select \u2068Alex Morgan\u2069' }),
  ).toBeChecked();
  await keys(page).press('x');
  await expect(
    people.getByRole('checkbox', { name: 'Select \u2068Alex Morgan\u2069' }),
  ).not.toBeChecked();
  await keys(page).press('Enter');
  const sheet = page.getByRole('dialog', { name: 'Alex Morgan' });
  await expect(sheet).toBeVisible();
  await keys(page).press('c');
  await expect(page.getByRole('dialog', { name: `New ${isolatedName('Person')}` })).toHaveCount(0);
  await keys(page).press('?');
  await expect(search).toBeFocused();
  await expect(help.getByText('Save field edit')).toBeVisible();
  await expect(help.getByText(`New ${isolatedName('Person')}`)).toHaveCount(0);
  await keys(page).press('Escape');
  await expect(sheet).toBeFocused();
  await keys(page).press('Escape');
  await expect(first).toBeFocused();

  await keys(page).press('/');
  const listSearch = page.getByRole('searchbox', { name: 'Search this view' });
  await expect(listSearch).toBeFocused();
  await listSearch.pressSequentially('cjk?');
  await expect(listSearch).toHaveValue('cjk?');
  await expect(help).toHaveCount(0);
  await listSearch.fill('No matching name');
  await expect(
    page.getByText(`No ${isolatedName('People')} match “${isolatedName('No matching name')}”`),
  ).toBeVisible();
  await listSearch.fill('Dana');
  await expect(second).toBeVisible();
  await expect(first).toHaveCount(0);
  await listSearch.clear();
  await listSearch.press('Escape');
  await expect(page.getByRole('button', { name: 'Search this view' })).toBeFocused();
  await expect(first).toBeVisible();

  await keys(page).press('c');
  const create = page.getByRole('dialog', { name: `New ${isolatedName('Person')}` });
  const firstName = create.getByLabel('First name');
  await expect(firstName).toBeFocused();
  await firstName.fill('Noa');
  await create.getByLabel('Last name').fill('Peretz');
  const title = create.getByRole('button', { name: /^Job title/ });
  await title.click();
  const titleField = create.getByRole('textbox', { name: 'Job title' });
  await titleField.fill('Product lead');
  await titleField.press('Escape');
  await expect(create).toBeVisible();
  await expect(title).toBeFocused();
  await firstName.press('Meta+Enter');
  await expect(page.getByRole('dialog', { name: 'Noa Peretz' })).toBeVisible();
  await expect(
    page.getByRole('dialog', { name: 'Noa Peretz' }).getByText('Product lead'),
  ).toBeVisible();
});

test('keeps keyboard-focused rows below the sticky column header', async ({
  page,
  retainer: r,
}) => {
  for (let n = 0; n < 18; n++) {
    await r.request('/objects/person/records', { values: { name: `Keyboard person ${n}` } });
  }
  await page.setViewportSize({ width: 1280, height: 460 });
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/o/person`);
  const table = page.getByRole('table');
  const rows = table.locator('tbody tr');
  await expect(rows).toHaveCount(18);
  await keys(page).press('k');
  await expect(rows.last().getByRole('link').first()).toBeFocused();
  for (let n = 0; n < 12; n++) await keys(page).press('k');
  const focused = rows.nth(5);
  await expect(focused.getByRole('link').first()).toBeFocused();
  const rowBox = await focused.boundingBox();
  const headerBox = await table.getByRole('columnheader').nth(1).boundingBox();
  if (!rowBox || !headerBox) throw new Error('Expected a visible focused row and column header');
  expect(rowBox.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height);
});

test('submits a new task while its date field has focus', async ({ page, retainer: r }) => {
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/o/task`);
  await page.getByRole('button', { name: `New ${isolatedName('Task')}`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `New ${isolatedName('Task')}`, exact: true });
  await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill('Check shifted dates');
  await dialog.getByRole('button', { name: 'Due date', exact: true }).click();
  const date = dialog.getByLabel('Due date', { exact: true }).and(dialog.locator('input'));
  await date.fill('2030-06-21');
  await date.press('ControlOrMeta+Enter');
  await expect(page.getByRole('dialog', { name: 'Check shifted dates' })).toBeVisible();
});

test('Calendar keys and its menu use the active period and yield to the date picker', async ({
  page,
  retainer: r,
}) => {
  await setPlatform(page, 'Linux x86_64');
  await page.clock.setFixedTime(new Date('2026-12-09T12:00:00Z'));
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/calendar`);
  const view = page.getByRole('button', { name: /^Calendar view:/ });
  const date = page.getByRole('button', { name: /choose a date$/ });
  const today = await date.getAttribute('aria-label');
  await expect(view).toHaveAccessibleName('Calendar view: Week');
  await view.press('Enter');
  const menu = page.getByRole('menu', { name: 'Calendar view' });
  await expect(menu.getByRole('menuitemradio', { name: 'Week' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(menu.getByRole('menuitem', { name: 'Next week' }).locator('kbd')).toHaveText('J');
  await screenshot(page, 'desktop-calendar-menu');
  await keys(page).press('d');
  await expect(menu).toHaveCount(0);
  await expect(view).toHaveAccessibleName('Calendar view: Day');
  await expect(view).toBeFocused();
  const day = await date.getAttribute('aria-label');
  await keys(page).press('j');
  await expect(date).not.toHaveAccessibleName(day ?? '');
  await keys(page).press('k');
  await expect(date).toHaveAccessibleName(day ?? '');
  await keys(page).press('m');
  await expect(view).toHaveAccessibleName('Calendar view: Month');
  await keys(page).press('j');
  await keys(page).press('w');
  await keys(page).press('t');
  await expect(date).toHaveAccessibleName(today ?? '');

  await date.click();
  await keys(page).press('d');
  await keys(page).press('?');
  await expect(reference(page)).toHaveCount(0);
  await expect(view).toHaveAccessibleName('Calendar view: Week');
  await keys(page).press('Escape');
  await expect(date).toBeFocused();
  await keys(page).press('?');
  await expect(reference(page).getByText('Next week')).toBeVisible();
  await expect(reference(page).getByText(`New ${isolatedName('Person')}`)).toHaveCount(0);
  await expect(reference(page).locator('kbd').filter({ hasText: 'Ctrl' }).first()).toBeVisible();
  await screenshot(page, 'desktop-ctrl-calendar-shortcuts');
  await keys(page).press('Escape');
  await date.press('Control+k');
  const command = page.getByRole('dialog', { name: 'Search and commands' });
  await expect(command.getByRole('combobox')).toBeFocused();
  await keys(page).press('Control+k');
  await expect(command).toHaveCount(0);
  await expect(date).toBeFocused();
});

test.describe('touch', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('changes calendar views and opens the reference from navigation', async ({
    page,
    retainer: r,
  }) => {
    await setPlatform(page, 'iPhone');
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/calendar`);
    const view = page.getByRole('button', { name: /^Calendar view:/ });
    await expect(view).toHaveAccessibleName('Calendar view: Agenda');
    await view.tap();
    const menu = page.getByRole('menu', { name: 'Calendar view' });
    await expect(menu).toBeInViewport({ ratio: 1 });
    await expect(menu.getByRole('menuitemradio', { name: 'Agenda' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await screenshot(page, 'mobile-calendar-menu');
    await menu.getByRole('menuitemradio', { name: 'Day' }).tap();
    await expect(view).toHaveAccessibleName('Calendar view: Day');
    const navigation = page.getByRole('button', { name: 'Open navigation' });
    await navigation.tap();
    await page.getByRole('button', { name: /^Account:/ }).tap();
    await page.getByRole('menuitem', { name: 'Keyboard shortcuts' }).tap();
    const help = reference(page);
    await expect(help).toBeVisible();
    await expect(help.getByText('Toggle desktop sidebar')).toHaveCount(0);
    await screenshot(page, 'mobile-shortcuts');
    await help.getByRole('button', { name: 'Close' }).tap();
    await expect(help).toHaveCount(0);
    await expect(navigation).toBeFocused();
  });
});

test.describe('chat', () => {
  test.use({ agentFixture: true });

  test('shows both send keys and keeps Shift+Enter and composition in the draft', async ({
    page,
    retainer: r,
  }) => {
    await setPlatform(page, 'MacIntel');
    r.anthropic?.enqueue({
      blocks: [{ type: 'text', text: 'Here is the follow-up.' }],
      stopReason: 'end_turn',
    });
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/chat`);
    const message = page.getByRole('textbox', { name: 'Message' });
    await message.fill('Summarize my last call with Alex.');
    await message.press('Shift+Enter');
    await expect(message).toHaveValue('Summarize my last call with Alex.\n');
    await message.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    await expect(message).toHaveValue('Summarize my last call with Alex.\n');
    const send = page.getByRole('button', { name: 'Send', exact: true });
    await send.hover();
    const tooltip = page.getByRole('tooltip').filter({ hasText: 'Send message' });
    await expect(tooltip.locator('kbd')).toHaveText(['Enter', '⌘', 'Enter']);
    await screenshot(page, 'desktop-mac-chat-tooltip');
    await page.mouse.move(0, 0);
    await message.press('Tab');
    await expect(send).toBeFocused();
    await expect(tooltip.locator('kbd')).toHaveText(['Enter', '⌘', 'Enter']);
    await message.press('Meta+Enter');
    await expect(
      page.getByRole('region', { name: 'Messages' }).getByText('Here is the follow-up.'),
    ).toBeVisible();
    expect(r.anthropic?.requests).toHaveLength(1);
  });
});
