import type { Locator, Page, Route } from '@playwright/test';
import { expect } from '@playwright/test';

function rewriteText(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(rewriteText);
  if (!value || typeof value !== 'object') return value;
  const item = value as Record<string, unknown>;
  const structured =
    ('kind' in item || 'code' in item || 'fieldId' in item) && typeof item.text === 'string';
  return Object.fromEntries(
    Object.entries(item).map(([key, entry]) => [
      key,
      structured && key === 'text' ? 'x' : rewriteText(entry),
    ]),
  );
}

/** Reload the real screen with the server's review sentences replaced. */
export async function independentOfStructuredText(
  page: Page,
  routePattern: string,
  surface: Locator,
) {
  const expected = await surface.innerText();
  let rewritten = 0;
  const intercept = async (route: Route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const data: unknown = await response.json();
    const body = rewriteText(data);
    if (JSON.stringify(body) !== JSON.stringify(data)) rewritten++;
    await route.fulfill({ response, json: body });
  };
  await page.route(routePattern, intercept);
  try {
    await page.reload();
    await expect(surface).toHaveText(expected, { useInnerText: true });
    expect(rewritten).toBeGreaterThan(0);
  } finally {
    await page.unroute(routePattern, intercept);
  }
}
