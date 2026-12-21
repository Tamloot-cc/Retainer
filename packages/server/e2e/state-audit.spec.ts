import { randomUUID } from 'node:crypto';
import { expect, test } from './fixtures.js';
import { refreshVisiblePage, signIn } from './helpers.js';
import { isolatedName } from './localization-helpers.js';
import { captureState } from './state-audit-capture.js';

test.use({ standaloneFixture: true, workspaceTemplate: 'sales', hasTouch: true });

test('saved-view reads fail closed, recover the requested filter, and require an explicit fallback', async ({
  page,
  retainer: r,
}) => {
  await r.request('/objects/deal/records', { values: { name: 'Closed deal', stage: 'won' } });
  await r.request('/objects/deal/records', { values: { name: 'Open deal', stage: 'proposal' } });
  const view = await r.request('/objects/deal/views', {
    name: 'Open proposals',
    kind: 'table',
    filter: { stage: 'proposal' },
  });
  await signIn(page, r.url, r.keys.user);
  const reads: unknown[] = [];
  await page.route(/\/v1\/objects\/deal\/(query|aggregate)$/, (route) => {
    reads.push(route.request().postDataJSON().filter);
    return route.continue();
  });
  const views = '**/v1/objects/deal/views';
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  let fail = true;
  await page.route(views, async (route) => {
    await delayed;
    return fail ? route.abort() : route.continue();
  });
  try {
    await page.goto(`${r.url}/app/o/deal?view=${view.id}`);
    await expect(page.getByRole('status').filter({ hasText: 'Loading view…' })).toBeVisible();
    expect(reads).toHaveLength(0);
  } finally {
    release();
  }
  const failure = page.getByRole('alert').filter({ hasText: 'Couldn’t load this saved view' });
  const retry = failure.getByRole('button', { name: 'Try again' });
  await expect(retry).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`view=${view.id}`));
  await expect(
    page.getByRole('button', { name: `View: All ${isolatedName('Deals')}`, exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  expect(reads).toHaveLength(0);
  await captureState(page, 'saved-view-error');

  fail = false;
  await retry.press('Enter');
  await expect(page.getByRole('link', { name: 'Open deal' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Closed deal' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Search this view' })).toBeFocused();
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.every(Boolean)).toBe(true);
  await captureState(page, 'saved-view-recovered');

  await page.getByRole('link', { name: 'Open deal' }).click();
  const sheet = page.getByRole('dialog', { name: 'Open deal' });
  await sheet
    .getByRole('button', { name: `Edit ${isolatedName('Close date')}`, exact: true })
    .click();
  const draft = sheet.locator('input[type="date"]');
  await draft.fill('2027-01-12');
  fail = true;
  await refreshVisiblePage(page);
  await expect(page.getByText('Couldn’t refresh this saved view')).toBeVisible();
  await expect(sheet).toBeVisible();
  await expect(draft).toHaveValue('2027-01-12');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Open deal' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Closed deal' })).toHaveCount(0);
  await captureState(page, 'saved-view-stale');

  await page.reload();
  await expect(failure).toBeVisible();
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Open deal' })).toHaveCount(0);
  await failure
    .getByRole('button', { name: `Show all ${isolatedName('Deals')}`, exact: true })
    .click();
  await expect(page).not.toHaveURL(/view=/);
  await expect(page.getByRole('link', { name: 'Closed deal' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open deal' })).toBeVisible();

  fail = false;
  await refreshVisiblePage(page);
  await page.getByRole('button', { name: 'Open proposals' }).click();
  await expect(page.getByRole('link', { name: 'Closed deal' })).toHaveCount(0);
  fail = true;
  reads.length = 0;
  await page.goto(`${r.url}/app/o/deal`);
  await expect(failure).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`view=${view.id}`));
  expect(reads).toHaveLength(0);
});

test('a failed draft read offers retry and an explicit fallback', async ({ page, retainer: r }) => {
  await r.request('/objects/deal/records', { values: { name: 'Closed', stage: 'won' } });
  await r.request('/objects/deal/records', { values: { name: 'Proposal', stage: 'proposal' } });
  await signIn(page, r.url, r.keys.user);
  const read = '**/v1/objects/deal/views/check';
  await page.route(read, (route) => route.abort());
  const draft = JSON.stringify(
    JSON.stringify({
      object: 'deal',
      name: 'Draft proposals',
      kind: 'table',
      filter: { stage: 'proposal' },
    }),
  );
  const requested = page.waitForRequest((request) => request.url().endsWith('/views/check'));
  await page.goto(`${r.url}/app/o/deal?draft=${encodeURIComponent(draft)}`);
  await requested;
  const error = page.getByRole('alert').filter({ hasText: 'Couldn’t load this draft view' });
  await expect(
    error.getByRole('button', { name: `Show all ${isolatedName('Deals')}`, exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('table')).toHaveCount(0);
  await page.unroute(read);
  await error.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('link', { name: 'Proposal', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Closed', exact: true })).toHaveCount(0);
  await expect(error).toHaveCount(0);
});

test('a successful read distinguishes a missing view and waits for an explicit fallback', async ({
  page,
  retainer: r,
}) => {
  await r.request('/objects/deal/records', { values: { name: 'Only deal' } });
  await signIn(page, r.url, r.keys.user);
  const id = randomUUID();
  await page.goto(`${r.url}/app/o/deal?view=${id}`);
  await expect(page.getByText('Saved view unavailable')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Only deal' })).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(id));
  await page
    .getByRole('button', { name: `Show all ${isolatedName('Deals')}`, exact: true })
    .click();
  await expect(page).not.toHaveURL(/view=/);
  await expect(page.getByRole('link', { name: 'Only deal' })).toBeVisible();
});

test('Home retries both failed reads in one action and retains the filter', async ({
  page,
  retainer: r,
}) => {
  await r.request('/objects/person/records', { values: { name: 'Ada Morgan' } }, r.keys.user);
  await signIn(page, r.url, r.keys.user);
  let fail = true;
  const recovered: ('feed' | 'latest')[] = [];
  await page.route('**/v1/feed/query', (route) => {
    if (fail) return route.abort();
    recovered.push(route.request().postDataJSON().limit === 1 ? 'latest' : 'feed');
    return route.continue();
  });
  await page.goto(`${r.url}/app/?q=Ada`);
  const failure = page.getByRole('alert').filter({ hasText: 'Couldn’t load activity' });
  await expect(failure).toBeVisible();
  const retry = page.getByRole('button', { name: 'Try again' });
  await expect(retry).toHaveCount(1);
  await expect(page.getByText('Couldn’t check for new activity.')).toHaveCount(0);
  const search = page.getByRole('searchbox', { name: 'Search activity' });
  await expect(search).toHaveValue('Ada');
  await captureState(page, 'home-error');
  fail = false;
  await retry.click();
  await expect.poll(() => recovered.toSorted()).toEqual(['feed', 'latest']);
  await expect(page.getByText('Ada Morgan', { exact: true }).first()).toBeVisible();
  await expect(failure).toHaveCount(0);
  await expect(search).toHaveValue('Ada');

  await page.route('**/v1/feed/query', (route) =>
    route.request().postDataJSON().limit === 1 ? route.abort() : route.fallback(),
  );
  await refreshVisiblePage(page);
  await expect(page.getByText('Couldn’t check for new activity.')).toBeVisible();
  await expect(page.getByText('Ada Morgan', { exact: true }).first()).toBeVisible();
  await expect(failure).toHaveCount(0);
});

test('Extensions retains its catalog but rechecks availability before setup', async ({
  page,
  retainer: r,
}) => {
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/extensions`);
  const setup = page.getByRole('link', { name: 'Set up browser-app' });
  await expect(setup).toBeVisible();
  let fail = true;
  let recovered = 0;
  await page.route('**/v1/extensions/catalog', (route) => {
    if (fail) return route.abort();
    recovered++;
    return route.continue();
  });
  await refreshVisiblePage(page);
  await expect(page.getByText('Couldn’t refresh extensions')).toBeVisible();
  await expect(setup).toBeVisible();
  await captureState(page, 'extensions-stale');
  await setup.click();
  await expect(page.getByText('Couldn’t verify extension availability')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Install', exact: true })).toHaveCount(0);
  const retry = page.getByRole('button', { name: 'Try again' });
  await expect(retry).toBeEnabled();
  fail = false;
  await retry.click();
  await expect(page.getByRole('button', { name: 'Install', exact: true })).toBeVisible();
  expect(recovered).toBe(1);
});

test('Home keeps keyboard focus by the failed pagination action', async ({ page, retainer: r }) => {
  for (const name of ['Ada', 'Grace', 'Joan', 'Katherine']) {
    await r.request('/objects/person/records', { values: { name } }, r.keys.user);
  }
  await signIn(page, r.url, r.keys.user);
  let fail = true;
  await page.route('**/v1/feed/query', (route) => {
    const input = route.request().postDataJSON();
    if (input.limit === 1) return route.continue();
    if (input.cursor && fail) return route.abort();
    return route.continue({ postData: JSON.stringify({ ...input, limit: 2 }) });
  });
  await page.goto(`${r.url}/app/`);
  await page.setViewportSize({ width: 320, height: 568 });
  const more = page.getByRole('button', { name: 'Load more' });
  await more.scrollIntoViewIfNeeded();
  await expect(more).toBeInViewport({ ratio: 1 });
  await more.press('Enter');
  const retry = page.getByRole('button', { name: 'Try again' });
  await expect(page.getByText('Couldn’t load more activity')).toBeVisible();
  await expect(retry).toBeFocused();
  await expect(retry).toBeInViewport({ ratio: 1 });
  fail = false;
  await retry.press('Enter');
  await expect(page.getByText('Couldn’t load more activity')).toHaveCount(0);
});

test('Review recovery fits above the fold and leaves the healthy queue usable', async ({
  page,
  retainer: r,
}) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await signIn(page, r.url, r.keys.user);
  const review = /\/v1\/review(?:\?|$)/;
  await page.route(review, (route) => route.abort());
  await page.goto(`${r.url}/app/review`);
  const failure = page.getByRole('alert').filter({ hasText: 'Couldn’t load review items' });
  const retry = failure.getByRole('button', { name: 'Try again' });
  await expect(retry).toBeInViewport({ ratio: 1 });
  const bounds = await retry.boundingBox();
  expect(bounds?.height).toBeGreaterThanOrEqual(44);
  await expect(page.getByText("You're all caught up")).toHaveCount(0);
  await captureState(page, 'review-partial');
  await page.unroute(review);
  await retry.click();
  await expect(page.getByText("You're all caught up")).toBeVisible();
  await expect(failure).toHaveCount(0);
});

test('record lists keep controls during loading and distinguish first use from zero matches', async ({
  page,
  retainer: r,
}) => {
  await signIn(page, r.url, r.keys.user);
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/v1/objects/person/query', async (route) => {
    await delayed;
    await route.continue();
  });
  try {
    await page.goto(`${r.url}/app/o/person`);
    await expect(
      page.getByRole('status').filter({ hasText: `Loading ${isolatedName('People')}…` }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: `New ${isolatedName('Person')}` })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Search this view' })).toBeVisible();
    await expect(page.getByText(`No ${isolatedName('People')} yet`)).toHaveCount(0);
    await captureState(page, 'people-loading');
  } finally {
    release();
  }
  await expect(
    page.getByRole('heading', { name: `No ${isolatedName('People')} yet` }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next' })).toHaveCount(0);
  await captureState(page, 'people-first-use');

  await r.request('/objects/deal/records', { values: { name: 'South warehouse' } });
  await page.goto(`${r.url}/app/o/deal`);
  await expect(page.getByRole('link', { name: 'South warehouse' })).toBeVisible();
  await page.getByRole('button', { name: 'Search this view' }).click();
  const search = page.getByRole('searchbox', { name: 'Search this view' });
  await search.fill('north');
  await expect(
    page.getByRole('heading', {
      name: `No ${isolatedName('Deals')} match “${isolatedName('north')}”`,
      exact: true,
    }),
  ).toBeVisible();
  await expect(search).toHaveValue('north');
  await expect(page.getByRole('button', { name: 'Next' })).toHaveCount(0);
  await captureState(page, 'deals-no-matches');
  await page.getByRole('button', { name: 'Clear search' }).press('Enter');
  await expect(search).toHaveValue('');
  await expect(search).toBeFocused();
  await expect(page.getByRole('link', { name: 'South warehouse' })).toBeVisible();

  const deals = '**/v1/objects/deal/query';
  await page.route(deals, (route) => route.abort());
  await refreshVisiblePage(page);
  await expect(
    page.getByText(`Couldn’t refresh ${isolatedName('Deals')}`, { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('link', { name: 'South warehouse' })).toBeVisible();
  await page.unroute(deals);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(
    page.getByText(`Couldn’t refresh ${isolatedName('Deals')}`, { exact: true }),
  ).toHaveCount(0);
});

test('a delayed or failed next page keeps Previous available and shows progress in the footer', async ({
  page,
  retainer: r,
}) => {
  for (const name of ['Zelda', 'Ada']) {
    await r.request('/objects/person/records', { values: { name } });
  }
  await signIn(page, r.url, r.keys.user);
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/v1/objects/person/query', async (route) => {
    const input = route.request().postDataJSON();
    if (input.cursor) {
      await delayed;
      return route.abort();
    }
    await route.continue({ postData: JSON.stringify({ ...input, limit: 1 }) });
  });
  await page.goto(`${r.url}/app/o/person`);
  try {
    await page.getByRole('button', { name: 'Next' }).click();
    const footer = page.locator('main footer');
    await expect(footer.getByRole('status')).toContainText(`Loading ${isolatedName('People')}…`);
    await expect(footer.getByRole('button', { name: 'Previous' })).toBeEnabled();
    await expect(page.getByText(`No ${isolatedName('People')} yet`)).toHaveCount(0);
  } finally {
    release();
  }
  await expect(
    page.getByRole('alert').getByText(`Couldn’t load ${isolatedName('People')}`, { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Previous' }).click();
  await expect(page.getByRole('table')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next' })).toBeEnabled();
});

test('command search shows a failure independently of local results and recovers to zero matches', async ({
  page,
  retainer: r,
}) => {
  await signIn(page, r.url, r.keys.user);
  const searchRoute = '**/v1/search';
  await page.route(searchRoute, (route) => route.abort());
  await page.keyboard.press('ControlOrMeta+k');
  const search = page.getByRole('combobox', { name: 'Search the workspace' });
  await search.fill('nothingmatches123');
  const failure = page.getByRole('alert').filter({ hasText: 'Couldn’t search the workspace' });
  await expect(failure).toBeVisible();
  await expect(page.getByText(/No results for/)).toHaveCount(0);
  await page.unroute(searchRoute);
  await failure.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('No results for “\u2068nothingmatches123\u2069”')).toBeVisible();
  await expect(search).toHaveValue('nothingmatches123');
});
