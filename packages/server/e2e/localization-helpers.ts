import { type CDPSession, expect, type Locator, type Page, type TestInfo } from '@playwright/test';
import type { createSql } from '../src/db/client.js';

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

/**
 * Saves the language a person's next page load uses, as the account page's switch does,
 * without loading that page (`localization-account.spec.ts` covers the switch).
 */
export async function saveLanguage(
  owner: ReturnType<typeof createSql>,
  email: string,
  locale: 'en' | 'he',
) {
  await owner`update users set ui_language=${locale} where email=${email}`;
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

/** A `checkPhone` check: each control is on screen, enabled and uncovered. Nothing is pressed. */
export const pressable =
  (...controls: Locator[]) =>
  async () => {
    for (const control of controls) await control.click({ trial: true });
  };

async function capture(page: Page, info: TestInfo, name: string) {
  const path = info.outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: !(await page.getByRole('dialog').isVisible()) });
  await info.attach(name, { path, contentType: 'image/png' });
}

// Kept open: closing a session drops the virtual passkeys of the page's other sessions.
const phoneSessions = new WeakMap<Page, CDPSession>();

/**
 * Checks the screen as it stands at 320px with touch, then puts the desktop back.
 * A desktop journey covers the phone layout of each screen this way without
 * loading the app again. Tests of phone-only controls (the navigation drawer,
 * view tools, record tabs) run on a phone from the start instead.
 */
export async function checkPhone(
  page: Page,
  info: TestInfo,
  name: string,
  check?: () => Promise<void>,
) {
  const desktop = page.viewportSize();
  if (!desktop) throw new Error('The page has no fixed viewport');
  const cdp = phoneSessions.get(page) ?? (await page.context().newCDPSession(page));
  phoneSessions.set(page, cdp);
  try {
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await page.setViewportSize({ width: 320, height: 800 });
    await expect
      .poll(() => page.evaluate("innerWidth === 320 && matchMedia('(pointer: coarse)').matches"))
      .toBe(true);
    await expect
      .poll(() => page.evaluate('document.documentElement.scrollWidth'), {
        message: `${name} overflows at 320px`,
      })
      .toBeLessThanOrEqual(320);
    await check?.();
    await capture(page, info, `${name}-320`);
  } finally {
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await page.setViewportSize(desktop);
  }
}

/** Checks and captures a screen on the desktop, then at 320px (`checkPhone`). */
export async function evidence(
  page: Page,
  info: TestInfo,
  name: string,
  check?: () => Promise<void>,
) {
  expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(
    page.viewportSize()?.width ?? 0,
  );
  await page.mouse.move(0, 0);
  await capture(page, info, name);
  await checkPhone(page, info, name, check);
}
