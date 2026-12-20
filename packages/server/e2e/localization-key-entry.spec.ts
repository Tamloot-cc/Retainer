import { expect, test } from './fixtures.js';
import { enableHebrewPreview } from './localization-helpers.js';

for (const locale of ['en', 'he'] as const) {
  test.describe(locale, () => {
    test.use({
      locale: locale === 'he' ? 'he-IL' : 'en-GB',
      viewport: { width: 320, height: 700 },
      isMobile: true,
      hasTouch: true,
    });

    test('key sign-in validates without leaking the key and opens the real workspace', async ({
      page,
      context,
      retainer: r,
    }, info) => {
      const hebrew = locale === 'he';
      await enableHebrewPreview(context);
      await page.goto(`${r.url}/app/`);
      const input = page.getByLabel(hebrew ? 'מפתח API אישי' : 'Personal API key', { exact: true });
      const button = page.getByRole('button', { name: hebrew ? 'כניסה' : 'Sign in', exact: true });
      await expect(input).toBeVisible();
      await expect(input).toHaveAttribute('dir', 'ltr');
      await input.fill('invalid-synthetic-key');
      await button.tap();
      await expect(
        page.getByText(
          hebrew
            ? 'מפתח ה־API אינו מוכר או שבוטל. יש להזין מפתח API אישי תקף.'
            : 'This API key is unknown or revoked. Enter a valid personal API key.',
          { exact: true },
        ),
      ).toBeVisible();
      await expect(input).toHaveValue('');
      expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(320);
      await page.screenshot({ path: info.outputPath(`key-error-${locale}-phone.png`) });
      await input.fill(r.keys.user);
      await button.tap();
      await expect(page.getByRole('button', { name: 'Open navigation' })).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('dir', hebrew ? 'rtl' : 'ltr');
    });
  });
}
