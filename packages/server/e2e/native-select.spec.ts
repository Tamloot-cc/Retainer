import type { Locator } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { openWorkspacePage, signIn } from './helpers.js';
import { chooseKeyLanguage } from './localization-helpers.js';

/** The chevron sits 8–12 px from the trailing border, centred, with 8 px clear of the label. */
async function expectInsetChevron(select: Locator, dir: 'ltr' | 'rtl') {
  await expect(select).toHaveCSS('appearance', 'none');
  const { inset, offCentre, clearance } = await select.evaluate((element, direction) => {
    const icon = element.parentElement?.querySelector('svg');
    if (!icon) throw new Error('The select has no chevron.');
    const box = element.getBoundingClientRect();
    const arrow = icon.getBoundingClientRect();
    const inset = direction === 'rtl' ? arrow.left - box.left : box.right - arrow.right;
    const padding = Number.parseFloat(
      element.ownerDocument.defaultView?.getComputedStyle(element).paddingInlineEnd ?? '0',
    );
    return {
      inset,
      offCentre: Math.abs(arrow.top + arrow.height / 2 - (box.top + box.height / 2)),
      clearance: padding - inset - arrow.width,
    };
  }, dir);
  expect(inset).toBeGreaterThanOrEqual(8);
  expect(inset).toBeLessThanOrEqual(12.5);
  expect(offCentre).toBeLessThanOrEqual(1);
  expect(clearance).toBeGreaterThanOrEqual(8);
}

test.describe('native selects', () => {
  test.use({ hasTouch: true });

  test('keep the chevron off the border in both reading directions and on a phone', async ({
    page,
    retainer: r,
  }) => {
    await signIn(page, r.url, r.keys.user);
    await openWorkspacePage(page, 'Schema');
    await page
      .getByRole('navigation', { name: 'Records' })
      .getByRole('button', { name: /^Tasks/ })
      .click();
    const schema = page.url();
    for (const { dir, open, start } of [
      { dir: 'ltr', open: 'Show on calendar', start: 'Start' },
      { dir: 'rtl', open: 'הצגה בלוח השנה', start: 'התחלה' },
    ] as const) {
      await page.setViewportSize({ width: 1440, height: 1000 });
      if (dir === 'rtl') {
        await chooseKeyLanguage(page, 'he');
        await page.goto(schema);
      }
      await page.getByRole('button', { name: open }).click();
      const select = page.getByRole('combobox', { name: start, exact: true });
      await expectInsetChevron(select, dir);
      await page.setViewportSize({ width: 320, height: 700 });
      await expectInsetChevron(select, dir);
      const fits = await select.evaluate((element) => {
        const field = element.parentElement?.parentElement?.getBoundingClientRect();
        const box = element.getBoundingClientRect();
        return !!field && box.left >= field.left - 1 && box.right <= field.right + 1;
      });
      expect(fits).toBe(true);
    }
  });
});
