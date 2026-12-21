import { expect, test } from './fixtures.js';
import { signIn } from './helpers.js';
import { chooseKeyLanguage, enableHebrewPreview, isolatedName } from './localization-helpers.js';

const title = 'דנה Levi · Acme Q4';
const shortcut = 'ControlOrMeta+k';

for (const width of [1440, 320]) {
  test.describe(`command and briefing at ${width}px`, () => {
    test.use({
      initialView: 'agent',
      locale: 'en-GB',
      viewport: { width, height: 850 },
      hasTouch: width === 320,
      isMobile: width === 320,
    });

    test('uses the same record and agent instructions in both languages', async ({
      page,
      context,
      retainer: r,
    }, info) => {
      const record = (
        await r.request('/objects/company/records', { values: { name: title } }, r.keys.user)
      ).record;
      await enableHebrewPreview(context);
      await signIn(page, r.url, r.keys.user);
      const briefingHeading = (locale: 'en' | 'he') =>
        page.getByRole('heading', {
          name: locale === 'he' ? 'המידע שנמסר לסוכנים' : 'What agents are told',
          exact: true,
        });
      for (const locale of ['en', 'he'] as const) {
        if (locale === 'he') {
          if (width === 320) await page.getByRole('button', { name: 'Open navigation' }).tap();
          await chooseKeyLanguage(page, locale);
          await expect(page.getByRole('menu', { name: 'Account' })).toBeHidden();
          if (width === 320) {
            await page.keyboard.press('Escape');
            await expect(page.getByRole('button', { name: 'Open navigation' })).toBeFocused();
          } else {
            await expect(page.getByRole('button', { name: /^Account: / })).toBeFocused();
          }
          await expect(briefingHeading(locale)).toBeVisible();
          await expect(page.locator('#briefing-tools details[open]').first()).toBeAttached();
          expect(await page.evaluate(() => document.body.dataset.localizationMounted)).toBe('yes');
        }
        await expect(page.locator('html')).toHaveAttribute('lang', locale);
        await page.keyboard.press(shortcut);
        const dialog = page.getByRole('dialog', {
          name: locale === 'he' ? 'חיפוש ופקודות' : 'Search and commands',
          exact: true,
        });
        const input = dialog.getByRole('combobox', {
          name: locale === 'he' ? 'חיפוש בסביבת העבודה' : 'Search the workspace',
          exact: true,
        });
        await expect(input).toBeFocused();
        await expect(dialog).toHaveCSS('direction', locale === 'he' ? 'rtl' : 'ltr');
        await input.fill('Acme Q4');
        const option = dialog.getByRole('option').filter({ hasText: title });
        await expect(option).toBeVisible();
        await page.screenshot({ path: info.outputPath(`command-${locale}-${width}.png`) });
        expect(await dialog.evaluate((node) => node.scrollWidth)).toBeLessThanOrEqual(
          Math.ceil(await dialog.evaluate((node) => node.getBoundingClientRect().width)),
        );
        await option.click();
        await expect(page).toHaveURL(new RegExp(`/app/r/${record.id}$`));

        await page.keyboard.press(shortcut);
        await input.fill('zzzznothingmatches');
        await expect(
          dialog.getByText(
            locale === 'he'
              ? `אין תוצאות עבור ״${isolatedName('zzzznothingmatches')}״`
              : `No results for “${isolatedName('zzzznothingmatches')}”`,
            { exact: true },
          ),
        ).toBeVisible();
        const fail = {
          status: 500,
          json: { error: { code: 'internal_error', message: 'Request failed' } },
        };
        await page.route('**/v1/search', (route) => route.fulfill(fail));
        await input.fill('Levi');
        await expect(
          dialog.getByText(
            locale === 'he' ? 'לא ניתן לבצע חיפוש בסביבת העבודה' : 'Couldn’t search the workspace',
          ),
        ).toBeVisible();
        await page.unroute('**/v1/search');
        await dialog
          .getByRole('button', { name: locale === 'he' ? 'ניסיון נוסף' : 'Try again', exact: true })
          .click();
        await expect(option).toBeVisible();
        await page.keyboard.press('Escape');
        await page.route('**/v1/agent-briefing', (route) => route.fulfill(fail));
        await page.goto(`${r.url}/app/briefing`);
        await expect(
          page.getByRole('heading', {
            name: locale === 'he' ? 'המידע שנמסר לסוכנים' : 'What agents are told',
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          page.getByRole('heading', {
            name: locale === 'he' ? 'הוראות התחברות' : 'Connection instructions',
            exact: true,
          }),
        ).toBeVisible();
        const instructions = page.locator('#briefing-instructions');
        await expect(
          instructions.getByText(
            locale === 'he' ? 'לא ניתן לטעון את התדריך' : 'Couldn’t load the briefing',
          ),
        ).toBeVisible();
        await page.unroute('**/v1/agent-briefing');
        await instructions
          .getByRole('button', { name: locale === 'he' ? 'ניסיון נוסף' : 'Try again', exact: true })
          .click();
        await expect(page.getByText(/Retainer is the memory of a CRM workspace/)).toBeVisible();
        await expect(
          page.getByRole('navigation', { name: locale === 'he' ? 'סעיפים' : 'Sections' }),
        ).toBeVisible();
        await expect(
          page.getByRole('region', {
            name:
              locale === 'he'
                ? `שדות של ${isolatedName('company')}`
                : `Fields of ${isolatedName('company')}`,
            exact: true,
          }),
        ).toBeAttached();
        expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(
          width,
        );
        await page.screenshot({ path: info.outputPath(`briefing-${locale}-${width}.png`) });
        if (locale === 'en') {
          const disclosure = page.locator('#briefing-tools details').first();
          await disclosure.locator('summary').click();
          await expect(disclosure).toHaveAttribute('open', '');
          await page.evaluate(() => {
            document.body.dataset.localizationMounted = 'yes';
          });
          await page.evaluate(() => window.scrollTo(0, 0));
        }
      }
    });
  });
}
