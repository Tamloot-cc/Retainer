import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { signIn } from './helpers.js';

async function capture(page: Page, name: string) {
  const dir = process.env.ACTION_SHOTS;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`), animations: 'disabled' });
}

test.beforeEach(async ({ page, retainer: r }) => {
  for (const name of ['Alex Morgan', 'Dana Levi', 'Jordan Lee', 'נועה כהן']) {
    await r.request('/objects/person/records', { values: { name } }, r.keys.user);
  }
  await signIn(page, r.url, r.keys.user);
});

test.describe('touch toolbar', () => {
  test.use({ hasTouch: true, isMobile: true });
  for (const width of [320, 390]) {
    test(`keeps view actions on one line at ${width}px`, async ({ page, retainer: r }) => {
      await page.setViewportSize({ width, height: 720 });
      await page.goto(`${r.url}/app/o/person`);
      await expect(page.getByRole('link', { name: 'Alex Morgan' })).toBeVisible();
      const group = page.getByRole('group', { name: 'View controls' });
      const display = group.getByRole('button', { name: 'Columns and row height' });
      const sort = group.getByRole('button', { name: 'Sort' });
      const filter = group.getByRole('button', { name: 'Filter' });
      const view = group.getByRole('button', { name: 'View: All people' });

      for (const direction of ['ltr', 'rtl']) {
        await page.locator('html').evaluate((html, dir) => (html.dir = dir), direction);
        const boxes = await Promise.all(
          [view, filter, sort, display].map((item) => item.boundingBox()),
        );
        expect(new Set(boxes.map((box) => box?.y)).size).toBe(1);
        for (const box of boxes) {
          expect(box?.height).toBeGreaterThanOrEqual(44);
          expect(box?.x).toBeGreaterThanOrEqual(0);
          expect((box?.x ?? width) + (box?.width ?? 1)).toBeLessThanOrEqual(width);
        }
        if (direction === 'ltr') await capture(page, `people-${width}`);
        if (direction === 'rtl' && width === 320) await capture(page, 'people-320-rtl');
      }

      await filter.tap();
      await expect(page.getByRole('dialog', { name: 'Add a filter' })).toBeVisible();
      await page.keyboard.press('Escape');
      await sort.tap();
      await expect(page.getByRole('dialog', { name: 'Sort records' })).toBeVisible();
      await page.keyboard.press('Escape');
      await display.tap();
      const options = page.getByRole('dialog', { name: 'Visible columns' });
      await expect(options).toBeVisible();
      await expect(options.getByRole('checkbox', { name: 'Emails' })).toBeChecked();
      await options.getByRole('button', { name: 'Expanded' }).tap();
      await expect(options.getByRole('button', { name: 'Expanded' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await capture(page, `people-${width}-display`);
    });
  }
});

test('display settings work with hover, keyboard and a narrow desktop pane', async ({
  browserName,
  page,
  retainer: r,
}) => {
  await page.goto(`${r.url}/app/o/person`);
  await expect(page.getByRole('link', { name: 'Alex Morgan' })).toBeVisible();
  const group = page.getByRole('group', { name: 'View controls' });
  const display = group.getByRole('button', { name: 'Columns and row height' });
  await capture(page, 'people-1440');
  await display.hover();
  const hint = page.getByRole('tooltip', { name: 'Columns and row height' });
  await expect(hint).toBeVisible();
  await hint.hover();
  await expect(hint).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await group.getByRole('button', { name: 'Sort' }).focus();
  // Safari's default Tab behavior skips buttons. Option+Tab includes them.
  await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
  await expect(display).toBeFocused();
  await expect(hint).toBeVisible();
  await expect(hint.locator('..')).toHaveCSS('pointer-events', 'none');
  await capture(page, 'people-1440-keyboard-tooltip');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Visible columns' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(display).toBeFocused();

  await page.setViewportSize({ width: 1040, height: 800 });
  // Constrain the content without changing the viewport's desktop breakpoints.
  await group.locator('..').evaluate((element) => (element.style.maxWidth = '320px'));
  await expect(display.locator('.lucide-ellipsis')).toBeVisible();
  await expect(group.getByRole('button', { name: 'Sort' })).toBeVisible();
  await capture(page, 'people-narrow-desktop-toolbar');

  await page.getByRole('link', { name: 'Alex Morgan' }).click();
  const sheet = page.getByRole('dialog', { name: 'Alex Morgan' });
  await sheet.evaluate((element) => (element.style.maxWidth = '320px'));
  const actions = sheet.getByRole('button', { name: 'Record actions' });
  await actions.press('Enter');
  await expect(page.getByRole('menuitem', { name: 'Delete…' })).toBeVisible();
  await capture(page, 'record-narrow-desktop-menu');
  await page.keyboard.press('Escape');
  await expect(actions).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
});

test.describe('calendar on touch', () => {
  test.use({ agentFixture: true, hasTouch: true, isMobile: true });

  test('keeps scheduling explicit and returns focus from the dialog', async ({
    page,
    retainer: r,
  }) => {
    await page.goto(`${r.url}/app/calendar`);
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 720 });
      const action = page.getByRole('button', { name: 'Schedule with agent', exact: true });
      await expect(action).toBeVisible();
      expect((await action.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      await capture(page, `calendar-${width}`);
      await action.tap();
      const dialog = page.getByRole('dialog', { name: 'Ask agent to schedule' });
      await expect(dialog.getByText(/You can edit the draft in Chat/)).toBeVisible();
      await capture(page, `calendar-${width}-dialog`);
      await dialog.getByRole('button', { name: 'Cancel' }).tap();
      await expect(dialog).toHaveCount(0);
      await expect(action).toBeFocused();
    }
  });
});
