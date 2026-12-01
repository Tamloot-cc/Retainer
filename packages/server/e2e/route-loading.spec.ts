import type { Page } from '@playwright/test';
import { test as accountsTest } from './accounts-fixtures.js';
import { expect, test } from './fixtures.js';
import { submitKey } from './helpers.js';

const activityChunk = '**/app/assets/activity-*.js';

async function signInOnCalendar(page: Page, url: string, key: string) {
  await page.goto(`${url}/app/calendar`);
  await submitKey(page, key);
  await expect(page.getByRole('heading', { name: 'Calendar', exact: true })).toBeVisible();
}

test('reloads the current page when a route chunk is missing, including on a later launch', async ({
  browserName,
  page,
  retainer: r,
}) => {
  await signInOnCalendar(page, r.url, r.keys.user);
  let loads = 0;
  let url = '';
  page.on('request', (request) => {
    if (request.isNavigationRequest() && request.url() === url) loads++;
  });
  // Use uncached chunks on both visits. WebKit can reuse a previously loaded
  // module before Playwright sees a request for it.
  for (const [path, chunk, heading] of [
    ['/app/?q=resume', activityChunk, 'Home'],
    ['/app/review?tab=pendingAssertions', '**/app/assets/review-*.js', 'Review inbox'],
  ] as const) {
    url = r.url + path;
    loads = 0;
    await page.route(chunk, (route) => {
      if (loads !== 1) return route.continue();
      if (browserName === 'webkit') return route.fulfill({ status: 404, body: 'Not found' });
      // WebKit reports identical messages for missing files at different URLs.
      // Exercise that behavior in Chromium CI too.
      return route.fulfill({
        contentType: 'text/javascript',
        body: 'throw new TypeError("Importing a module script failed.");',
      });
    });
    await page.goto(url, { waitUntil: 'commit' });
    await expect.poll(() => loads).toBe(2);
    await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    await expect(page).toHaveURL(url);
    await page.unroute(chunk);
  }
});

test('offers a full reload when the route chunk is still missing after automatic recovery', async ({
  page,
  retainer: r,
}) => {
  await signInOnCalendar(page, r.url, r.keys.user);
  await page.clock.install();
  const url = `${r.url}/app/?q=resume`;
  let loads = 0;
  page.on('request', (request) => {
    if (request.isNavigationRequest() && request.url() === url) loads++;
  });
  await page.route(activityChunk, async (route) => {
    if (loads === 2) await page.clock.fastForward(60_000);
    await route.fulfill({ status: 404, body: 'Not found' });
  });

  await page.goto(url, { waitUntil: 'commit' });
  await expect.poll(() => loads).toBe(2);
  const retry = page.getByRole('button', { name: 'Try again', exact: true });
  await expect(page.getByRole('alert')).toContainText('Retainer couldn’t load this page.');
  await expect(retry).toBeVisible();
  await page.unroute(activityChunk);
  await retry.click();

  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
  await expect(page).toHaveURL(url);
  expect(loads).toBe(3);
});

accountsTest(
  'recovers when the signed-out account screen chunk is missing',
  async ({ page, accounts }) => {
    const url = `${accounts.url}/app/`;
    let loads = 0;
    page.on('request', (request) => {
      if (request.isNavigationRequest() && request.url() === url) loads++;
    });
    await page.route('**/app/assets/screens-*.js', (route) =>
      loads === 1 ? route.fulfill({ status: 404, body: 'Not found' }) : route.continue(),
    );
    await page.goto(url, { waitUntil: 'commit' });
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
    expect(loads).toBe(2);
  },
);
