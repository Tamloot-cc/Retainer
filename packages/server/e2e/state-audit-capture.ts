import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';

export async function captureState(page: Page, state: string) {
  const directory = process.env.RETAINER_STATE_AUDIT_SCREENSHOTS;
  if (!directory) return;
  const original = page.viewportSize();
  for (const viewport of [
    { width: 320, height: 568 },
    { width: 390, height: 844 },
    { width: 1280, height: 900 },
  ]) {
    await page.setViewportSize(viewport);
    await expect
      .poll(() => page.evaluate<number>('document.documentElement.scrollWidth'))
      .toBe(viewport.width);
    await page.screenshot({
      path: join(directory, `${state}-${viewport.width}x${viewport.height}.png`),
      animations: 'disabled',
    });
  }
  if (original) await page.setViewportSize(original);
}
