import type { Locator } from '@playwright/test';
import { expect, test } from './accounts-fixtures.js';
import { enableHebrewPreview, isolatedName } from './localization-helpers.js';

test.use({ hostedOnboarding: true, withMicrosoft: false });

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
      test('provisions a workspace, renames it, opens the account menu and preserves the setup prompt', async ({
        page,
        context,
        accounts: a,
      }, info) => {
        await enableHebrewPreview(context);
        await page.addInitScript(() => {
          Object.defineProperty(navigator, 'clipboard', {
            value: {
              writeText: () => Promise.reject(new DOMException('Denied', 'NotAllowedError')),
            },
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
        await page.screenshot({
          path: info.outputPath(`first-run-${locale}-${mobile ? 'phone' : 'desktop'}.png`),
        });
        await activate(
          page.getByRole('button', {
            name: hebrew ? 'יצירת סביבת עבודה' : 'Create workspace',
            exact: true,
          }),
        );
        await expect(
          page.getByRole('heading', { name: 'My workspace', exact: true }),
        ).toBeVisible();
        await activate(
          page.getByRole('button', {
            name: hebrew ? 'שינוי שם סביבת העבודה' : 'Rename workspace',
            exact: true,
          }),
        );
        const input = page.getByRole('textbox', {
          name: hebrew ? 'שם סביבת העבודה' : 'Workspace name',
          exact: true,
        });
        if (mobile) expect((await input.boundingBox())?.height).toBeGreaterThanOrEqual(44);
        await input.fill(mixed);
        await activate(
          page.getByRole('button', { name: hebrew ? 'שמירת השם' : 'Save name', exact: true }),
        );
        await expect(page.getByRole('heading', { name: mixed, exact: true })).toBeVisible();
        const [row] = await a.owner`select id, name from workspaces`;
        expect(row?.name).toBe(mixed);
        await activate(
          page.getByRole('button', {
            name: hebrew ? 'העתקת הנחיית הגדרה' : 'Copy setup prompt',
            exact: true,
          }),
        );
        const prompt = page.getByRole('textbox', {
          name: hebrew ? 'הנחיית הגדרה' : 'Setup prompt',
          exact: true,
        });
        await expect(prompt).toHaveValue(new RegExp(`ID: ${row?.id}`));
        await expect(prompt).toHaveAttribute('dir', 'ltr');
        const summary = page.locator('summary');
        await activate(summary);
        await expect(
          page.getByRole('link', { name: hebrew ? 'החשבון שלך' : 'Your account', exact: true }),
        ).toBeVisible();
        await expect(page.getByRole('link', { name: mixed, exact: true })).toHaveAttribute(
          'aria-current',
          'page',
        );
        expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(
          width,
        );
        await page.screenshot({
          path: info.outputPath(`onboarding-${locale}-${mobile ? 'phone' : 'desktop'}.png`),
        });
        await summary.press('Enter');
        await expect(summary).toBeFocused();
        await expect(
          page.getByRole('link', { name: hebrew ? 'החשבון שלך' : 'Your account', exact: true }),
        ).not.toBeVisible();
      });
    });
  }
}
