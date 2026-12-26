import { expect, test } from './fixtures.js';
import { checkPhone, chooseKeyLanguage } from './localization-helpers.js';

test.describe('key settings', () => {
  test.use({
    viewport: { width: 1440, height: 850 },
    locale: 'en-GB',
  });
  test('switches the mounted sidebar form through the real language menu', async ({
    page,
    context,
    retainer: r,
  }, info) => {
    await page.goto(`${r.url}/app/`);
    await page.getByLabel('Personal API key', { exact: true }).fill(r.keys.user);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('button', { name: /^Account: / })).toBeVisible();
    await page.getByRole('link', { name: 'Settings', exact: true }).click();
    const form = page.getByRole('form', { name: 'Simple view sidebar' });
    await expect(form).toBeVisible();
    const mounted = await form.evaluateHandle((node) => node);
    const calendar = form.getByRole('checkbox', { name: 'Calendar', exact: true });
    const before = await calendar.isChecked();
    await calendar.setChecked(!before);
    await page.screenshot({
      path: info.outputPath('key-settings-en.png'),
      fullPage: true,
    });
    await checkPhone(page, info, 'key-settings-en');
    await chooseKeyLanguage(page, 'he');
    const heForm = page.getByRole('form', { name: 'סרגל הצד בתצוגה הפשוטה' });
    await expect(heForm).toBeVisible();
    expect(await heForm.evaluate((node, prev) => node === prev, mounted)).toBe(true);
    expect(await heForm.getByRole('checkbox', { name: 'לוח שנה', exact: true }).isChecked()).toBe(
      !before,
    );
    await expect(heForm.getByRole('button', { name: 'שמירת סרגל הצד' })).toBeEnabled();
    const request = page.waitForRequest(
      (r) => r.url().endsWith('/v1/workspace/simple-sidebar') && r.method() === 'PUT',
    );
    await heForm.getByRole('button', { name: 'שמירת סרגל הצד' }).click();
    expect((await request).postDataJSON().tools.includes('calendar')).toBe(!before);
    await expect(heForm.getByText('סרגל הצד נשמר.')).toBeVisible();
    expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(1440);
    await page.screenshot({
      path: info.outputPath('key-settings-he.png'),
      fullPage: true,
    });
    await checkPhone(page, info, 'key-settings-he');
  });
});
