import type { Locator } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { enableHebrewPreview } from './localization-helpers.js';

for (const locale of ['en', 'he'] as const) {
  for (const width of [1440, 320]) {
    const mobile = width === 320;
    const activate = (locator: Locator) => (mobile ? locator.tap() : locator.click());
    test.describe(`${locale} ${width}px`, () => {
      test.use({
        locale: locale === 'he' ? 'he-IL' : 'en-GB',
        viewport: { width, height: mobile ? 700 : 1000 },
        isMobile: mobile,
        hasTouch: mobile,
      });

      test('key sign-in validates without leaking the key and opens the real workspace', async ({
        page,
        context,
        retainer: r,
      }, info) => {
        const hebrew = locale === 'he';
        await enableHebrewPreview(context);
        await page.goto(`${r.url}/app/`);
        const input = page.getByLabel(hebrew ? 'מפתח API אישי' : 'Personal API key', {
          exact: true,
        });
        const button = page.getByRole('button', {
          name: hebrew ? 'כניסה' : 'Sign in',
          exact: true,
        });
        await expect(input).toBeVisible();
        await expect(input).toHaveAttribute('dir', 'ltr');
        if (mobile) expect((await input.boundingBox())?.height).toBeGreaterThanOrEqual(44);
        await input.fill('invalid-synthetic-key');
        await activate(button);
        await expect(
          page.getByText(
            hebrew
              ? 'מפתח ה־API אינו מוכר או שבוטל. יש להזין מפתח API אישי תקף.'
              : 'This API key is unknown or revoked. Enter a valid personal API key.',
            { exact: true },
          ),
        ).toBeVisible();
        await expect(input).toHaveValue('');
        expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(
          width,
        );
        await page.screenshot({
          path: info.outputPath(`key-error-${locale}-${mobile ? 'phone' : 'desktop'}.png`),
        });
        await input.fill(r.keys.user);
        await activate(button);
        await expect(
          page.getByRole('button', {
            name: mobile
              ? hebrew
                ? 'פתיחת הניווט'
                : 'Open navigation'
              : hebrew
                ? /^חשבון: /
                : /^Account: /,
          }),
        ).toBeVisible();
        expect(await page.evaluate('JSON.stringify(localStorage)')).not.toContain(r.keys.user);
        expect(await page.evaluate('document.cookie')).not.toContain(r.keys.user);
        await expect(page.locator('html')).toHaveAttribute('dir', hebrew ? 'rtl' : 'ltr');
      });
    });
  }
}
