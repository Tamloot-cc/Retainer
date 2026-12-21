import { type BrowserContext, expect, type Page } from '@playwright/test';

export async function enableHebrewPreview(context: BrowserContext) {
  await context.addInitScript(() => sessionStorage.setItem('retainer:preview:he', '1'));
}

export async function chooseAccountLanguage(page: Page, locale: 'en' | 'he') {
  await page
    .getByRole('group', { name: /^(Language|שפה)$/ })
    .getByRole('button', { name: locale === 'he' ? 'עברית' : 'English', exact: true })
    .click();
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
  await expect(page.locator('html')).toHaveAttribute('dir', locale === 'he' ? 'rtl' : 'ltr');
  const selected = page.getByRole('group', { name: /^(Language|שפה)$/ }).getByRole('button', {
    name: locale === 'he' ? 'עברית' : 'English',
    exact: true,
  });
  await expect(selected).toHaveAttribute('aria-pressed', 'true');
  await expect(selected).toBeEnabled();
}

export async function chooseKeyLanguage(page: Page, locale: 'en' | 'he') {
  await page.getByRole('button', { name: /^(Account|חשבון): / }).click();
  await page
    .getByRole('menuitemradio', { name: locale === 'he' ? 'עברית' : 'English', exact: true })
    .click();
  await expect(
    page.getByRole('menu', { name: locale === 'he' ? 'חשבון' : 'Account' }),
  ).toHaveAttribute('dir', locale === 'he' ? 'rtl' : 'ltr');
  await page.keyboard.press('Escape');
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
  await expect(page.locator('html')).toHaveAttribute('dir', locale === 'he' ? 'rtl' : 'ltr');
}

export function isolatedName(value: string) {
  return `\u2068${value}\u2069`;
}
