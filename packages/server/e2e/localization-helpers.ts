import { type CDPSession, expect, type Locator, type Page, type TestInfo } from '@playwright/test';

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

/** A `checkPhone` check: each control is on screen, enabled and uncovered. Nothing is pressed. */
export const pressable =
  (...controls: Locator[]) =>
  async () => {
    for (const control of controls) await control.click({ trial: true });
  };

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
    const path = info.outputPath(`${name}-320.png`);
    await page.screenshot({ path, fullPage: !(await page.getByRole('dialog').isVisible()) });
    await info.attach(`${name}-320`, { path, contentType: 'image/png' });
  } finally {
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await page.setViewportSize(desktop);
  }
}
