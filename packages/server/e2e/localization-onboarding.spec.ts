import { expect, test } from './accounts-fixtures.js';
import { enableHebrewPreview, isolatedName } from './localization-helpers.js';

test.use({ hostedOnboarding: true, withMicrosoft: false });

for (const locale of ['en', 'he'] as const) {
  test.describe(locale, () => {
    test.use({
      locale: locale === 'he' ? 'he-IL' : 'en-GB',
      viewport: { width: 320, height: 700 },
      isMobile: true,
      hasTouch: true,
    });
    test('provisions a workspace, renames it, opens the account menu and preserves the setup prompt', async ({
      page,
      context,
      accounts: a,
    }, info) => {
      await enableHebrewPreview(context);
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', {
          value: { writeText: () => Promise.reject(new DOMException('Denied', 'NotAllowedError')) },
        });
      });
      const hebrew = locale === 'he';
      const mixed = 'דנה Levi · Acme Q4';
      await a.signIn(context, { sub: 'onboarding', email: 'dana@example.test', name: mixed });
      await page.goto(`${a.url}/app/`);
      await expect(
        page.getByRole('heading', {
          name: `${hebrew ? 'איזה כיף שהגעת, ' : 'Welcome, '}${isolatedName('דנה')}`,
          exact: true,
        }),
      ).toBeVisible();
      const template = page.getByRole('combobox', {
        name: hebrew ? 'תבנית' : 'Template',
        exact: true,
      });
      await expect(template).toHaveValue('');
      await expect(template.locator('option[value=""]')).toHaveText(
        hebrew ? 'סביבת עבודה ריקה' : 'Empty workspace',
      );
      await page
        .getByRole('button', {
          name: hebrew ? 'יצירת סביבת עבודה' : 'Create workspace',
          exact: true,
        })
        .tap();
      await expect(page.getByRole('heading', { name: 'My workspace', exact: true })).toBeVisible();
      await page
        .getByRole('button', {
          name: hebrew ? 'שינוי שם סביבת העבודה' : 'Rename workspace',
          exact: true,
        })
        .tap();
      const input = page.getByRole('textbox', {
        name: hebrew ? 'שם סביבת העבודה' : 'Workspace name',
        exact: true,
      });
      await input.fill(mixed);
      await page
        .getByRole('button', { name: hebrew ? 'שמירת השם' : 'Save name', exact: true })
        .tap();
      await expect(page.getByRole('heading', { name: mixed, exact: true })).toBeVisible();
      const [row] = await a.owner`select id, name from workspaces`;
      expect(row?.name).toBe(mixed);
      await page
        .getByRole('button', {
          name: hebrew ? 'העתקת הנחיית הגדרה' : 'Copy setup prompt',
          exact: true,
        })
        .tap();
      const prompt = page.getByRole('textbox', {
        name: hebrew ? 'הנחיית הגדרה' : 'Setup prompt',
        exact: true,
      });
      await expect(prompt).toHaveValue(new RegExp(`ID: ${row?.id}`));
      await expect(prompt).toHaveAttribute('dir', 'ltr');
      const summary = page.locator('summary');
      await summary.tap();
      await expect(
        page.getByRole('link', { name: hebrew ? 'החשבון שלך' : 'Your account', exact: true }),
      ).toBeVisible();
      await expect(page.getByRole('link', { name: mixed, exact: true })).toHaveAttribute(
        'aria-current',
        'page',
      );
      expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(320);
      await page.screenshot({ path: info.outputPath(`onboarding-${locale}-phone.png`) });
      await summary.press('Enter');
      await expect(summary).toBeFocused();
      await expect(
        page.getByRole('link', { name: hebrew ? 'החשבון שלך' : 'Your account', exact: true }),
      ).not.toBeVisible();
    });
  });
}
