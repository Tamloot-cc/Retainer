import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expect } from './fixtures.js';
import { isolatedName } from './localization-helpers.js';

export async function refreshVisiblePage(page: Page) {
  await page.evaluate("window.dispatchEvent(new Event('visibilitychange'))");
}

/** Fill in and submit the sign-in form that is already on screen. */
export async function submitKey(page: Page, key: string) {
  await page.getByLabel('Personal API key').fill(key);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

export async function signIn(page: Page, url: string, key: string) {
  await page.goto(`${url}/app/`);
  await submitKey(page, key);
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
}

/** Choose a level of the View control in the account menu. */
export async function selectViewLevel(
  page: Page,
  level: 'Simple' | 'Standard' | 'Developer' | 'Agent',
) {
  await page.getByRole('button', { name: /^Account: / }).click();
  await page.getByRole('menuitemradio', { name: level, exact: true }).click();
  await page.keyboard.press('Escape');
}

/** Save a screenshot of a Simple screen when `RETAINER_SIMPLE_OPERATIONS_SHOTS` names a folder. */
export async function captureSimple(page: Page, name: string, size: 'phone' | 'desktop') {
  const directory = process.env.RETAINER_SIMPLE_OPERATIONS_SHOTS;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.screenshot({
    path: join(directory, `${name}-${size}.png`),
    animations: 'disabled',
  });
}

/** Sign out from the account menu at the foot of the sidebar. */
export async function signOut(page: Page) {
  await page.getByRole('button', { name: /^Account: / }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
}

export async function expandSidebarSection(page: Page, name: 'Records' | 'Events') {
  const trigger = page.getByRole('navigation', { name: 'Main navigation' }).getByRole('button', {
    name,
    exact: true,
  });
  if ((await trigger.count()) === 0) return;
  await expect(trigger).toBeVisible();
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click();
}

export async function openRecordType(page: Page, name: string) {
  // One menu at a time: in the icon rail, opening Activity closes Records.
  await expandSidebarSection(page, 'Records');
  const link = (group: 'Records' | 'Events') =>
    page.getByRole('group', { name: group }).getByRole('link', { name, exact: true });
  const records = link('Records');
  await expect(page.getByRole('group', { name: 'Records' })).toBeVisible();
  if (await records.count()) return records.click();
  await expandSidebarSection(page, 'Events');
  await link('Events').click();
}

export async function openWorkspacePage(page: Page, name: string) {
  if (name === 'Schema' || name === 'Extensions') {
    await page
      .getByRole('navigation', { name: 'Main navigation' })
      .getByRole('link', { name: 'Settings', exact: true })
      .click();
    await page
      .getByRole('navigation', { name: 'Settings sections' })
      .getByRole('button', { name, exact: true })
      .click();
    return;
  }
  await page.getByRole('link', { name, exact: true }).click();
}

export async function selectCalendarView(page: Page, view: 'Day' | 'Week' | 'Month' | 'Agenda') {
  await page.getByRole('button', { name: /^Calendar view:/ }).click();
  await page.getByRole('menuitemradio', { name: view, exact: true }).click();
}

/** Open an info button, by what it is about, and check what it says. */
export async function expectHint(scope: Page | Locator, label: string, text: string) {
  await scope.getByRole('button', { name: `About ${isolatedName(label)}`, exact: true }).click();
  const page = 'page' in scope ? scope.page() : scope;
  await expect(page.getByRole('tooltip')).toContainText(text);
  await page.keyboard.press('Escape');
}
