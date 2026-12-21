import { expect, test } from './fixtures.js';
import { signIn } from './helpers.js';
import { chooseKeyLanguage, enableHebrewPreview, isolatedName } from './localization-helpers.js';

for (const width of [1440, 320]) {
  test.describe(`workspace navigation at ${width}px`, () => {
    test.use({
      initialView: 'off',
      locale: 'en-GB',
      viewport: { width, height: 850 },
      hasTouch: width === 320,
      isMobile: width === 320,
    });

    test('changes navigation, view and shortcut labels without changing stored preferences', async ({
      page,
      context,
      retainer: r,
    }, info) => {
      await r.request(
        '/objects/company/records',
        { values: { name: 'דנה Levi · Acme Q4' } },
        r.keys.user,
      );
      await enableHebrewPreview(context);
      await signIn(page, r.url, r.keys.user);
      const mobile = width === 320;
      if (mobile) await page.getByRole('button', { name: 'Open navigation' }).tap();
      const initialNav = await page
        .getByRole('navigation', { name: 'Main navigation' })
        .evaluateHandle((node) => node);
      await expect(
        page
          .getByRole('group', { name: 'Records' })
          .getByRole('link', { name: 'Companies', exact: true }),
      ).toBeVisible();
      for (const locale of ['en', 'he'] as const) {
        const he = locale === 'he';
        if (he) await chooseKeyLanguage(page, 'he');
        const nav = page.getByRole('navigation', {
          name: he ? 'ניווט ראשי' : 'Main navigation',
          exact: true,
        });
        await expect(nav).toBeVisible();
        if (!mobile)
          expect(await nav.evaluate((node, previous) => node === previous, initialNav)).toBe(true);
        await expect(
          nav.getByRole('link', { name: he ? 'אוטומציות' : 'Automations', exact: true }),
        ).toBeVisible();
        await expect(
          nav
            .getByRole('group', { name: he ? 'רשומות' : 'Records' })
            .getByRole('link', { name: 'Companies', exact: true }),
        ).toBeVisible();
        await page.screenshot({ path: info.outputPath(`navigation-${locale}-${width}.png`) });
        const account = page.getByRole('button', { name: he ? /^חשבון: / : /^Account: / });
        await account.click();
        const menu = page.getByRole('menu', {
          name: `${he ? 'חשבון' : 'Account'}: ${isolatedName('dana')}`,
          exact: true,
        });
        await expect(menu).toBeVisible();
        await expect(
          menu.getByRole('menuitemradio', { name: he ? 'רגילה' : 'Standard', exact: true }),
        ).toHaveAttribute('aria-checked', 'true');
        await page.screenshot({ path: info.outputPath(`account-menu-${locale}-${width}.png`) });
        await menu.getByRole('menuitemradio', { name: he ? 'סוכן' : 'Agent', exact: true }).click();
        await expect(
          menu.getByRole('menuitemradio', { name: he ? 'סוכן' : 'Agent', exact: true }),
        ).toHaveAttribute('aria-checked', 'true');
        expect(
          await page.evaluate(() =>
            Object.entries(localStorage)
              .filter(([k]) => k.startsWith('retainer:view-level:v2:'))
              .map(([, v]) => v),
          ),
        ).toContain('agent');
        await page.keyboard.press('Escape');
        if (mobile) await page.keyboard.press('Escape');
        const leave = page.getByRole('button', {
          name: he ? 'יציאה מתצוגת סוכן' : 'Leave Agent view',
          exact: true,
        });
        await expect(leave).toBeVisible();
        await page.screenshot({ path: info.outputPath(`view-badge-${locale}-${width}.png`) });
        await leave.click();
        await expect(leave).toBeHidden();
        if (mobile)
          await page.getByRole('button', { name: he ? 'פתיחת הניווט' : 'Open navigation' }).tap();
        await account.click();
        await menu
          .getByRole('menuitemradio', { name: he ? 'פשוטה' : 'Simple', exact: true })
          .click();
        await expect(
          menu.getByRole('menuitemradio', { name: he ? 'פשוטה' : 'Simple', exact: true }),
        ).toHaveAttribute('aria-checked', 'true');
        await page.keyboard.press('Escape');
        // Automations uses the global language in navigation while its route
        // retains the legacy Simple/Advanced language rules until the workflows migration.
        const automations = nav.getByRole('link', {
          name: he ? 'אוטומציות' : 'Automations',
          exact: true,
        });
        await automations.click();
        await expect(page.getByRole('heading', { name: 'Automations', exact: true })).toBeVisible();
        if (mobile)
          await page.getByRole('button', { name: he ? 'פתיחת הניווט' : 'Open navigation' }).tap();
        await account.click();
        await menu
          .getByRole('menuitemradio', { name: he ? 'רגילה' : 'Standard', exact: true })
          .click();
        await page.keyboard.press('Escape');
        await automations.click();
        await expect(
          page.getByRole('heading', { name: he ? 'אוטומציות' : 'Automations', exact: true }),
        ).toBeVisible();
        if (mobile)
          await page.getByRole('button', { name: he ? 'פתיחת הניווט' : 'Open navigation' }).tap();
        await nav.getByRole('link', { name: he ? 'בית' : 'Home', exact: true }).click();
        await expect(
          page.getByRole('navigation', { name: he ? 'תצוגות הבית' : 'Home views' }),
        ).toBeVisible();
        if (mobile)
          await page.getByRole('button', { name: he ? 'פתיחת הניווט' : 'Open navigation' }).tap();
        await account.click();
        await menu
          .getByRole('menuitem', { name: he ? 'קיצורי מקלדת' : 'Keyboard shortcuts', exact: true })
          .click();
        const shortcuts = page.getByRole('dialog', {
          name: he ? 'קיצורי מקלדת' : 'Keyboard shortcuts',
          exact: true,
        });
        await expect(shortcuts).toBeVisible();
        await expect(
          shortcuts.getByRole('searchbox', { name: he ? 'חיפוש קיצורים' : 'Search shortcuts' }),
        ).toBeFocused();
        await page.screenshot({ path: info.outputPath(`shortcuts-${locale}-${width}.png`) });
        await page.keyboard.press('Escape');
        await expect(shortcuts).toBeHidden();
        if (mobile) {
          await expect(
            page.getByRole('button', { name: he ? 'פתיחת הניווט' : 'Open navigation' }),
          ).toBeFocused();
          if (!he) await page.getByRole('button', { name: 'Open navigation' }).tap();
        }
        expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(
          width,
        );
      }
    });
  });
}
