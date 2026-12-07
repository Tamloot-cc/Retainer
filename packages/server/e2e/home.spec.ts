import { expect, test } from './fixtures.js';
import { signIn } from './helpers.js';

test.use({ workspaceTemplate: 'sales' });

test('Home combines conversations and grouped record updates, preserves filters, and opens details', async ({
  page,
  retainer: r,
}) => {
  const acme = (
    await r.request(
      '/objects/company/records',
      { values: { name: 'Acme Labs', industry: 'Software' } },
      r.keys.user,
    )
  ).record;
  const sarah = (
    await r.request(
      '/objects/person/records',
      { values: { name: 'Sarah Cohen', jobTitle: 'VP of Operations', company: acme.id } },
      r.keys.user,
    )
  ).record;
  const deal = (
    await r.request(
      '/objects/deal/records',
      { values: { name: 'Acme · Annual plan', stage: 'qualified', company: acme.id } },
      r.keys.user,
    )
  ).record;
  const conversation = await r.request(
    '/events',
    {
      type: 'conversation',
      channel: 'zoom',
      occurredAt: new Date().toISOString(),
      title: 'A next step with Acme',
      fields: { medium: 'call' },
      summary:
        'Sarah is ready to explore the annual plan. We discussed a rollout for the operations team, implementation timing, and the next steps for their pilot.',
      participants: [{ recordId: sarah.id }],
      about: [acme.id, deal.id],
    },
    r.keys.user,
  );
  await r.request(
    `/records/${deal.id}`,
    {
      values: {
        stage: 'negotiation',
        amount: { amountMicros: 24000000000, currency: 'USD' },
        closeDate: '2026-12-15',
      },
      source: conversation.id,
    },
    r.keys.user,
    'PATCH',
  );
  await r.request(`/records/${sarah.id}`, { values: { jobTitle: 'COO' } }, r.keys.agent, 'PATCH');
  await signIn(page, r.url, r.keys.user);
  await expect(page).toHaveURL(`${r.url}/app/`);
  await expect(page.getByRole('link', { name: '1 item needs your review' })).toBeVisible();
  const cards = page.getByRole('article');
  await expect(cards).toHaveCount(5);
  await expect(cards.first()).toContainText('Negotiation');
  await expect(cards.first()).toContainText('$24,000');
  await expect(cards.first().getByText('Close date recorded as')).toHaveCount(0);
  await cards.first().getByRole('button', { name: 'Show 1 more update' }).click();
  await expect(cards.first()).toContainText('Close date recorded as');
  await expect(cards.filter({ hasText: 'A next step with Acme' }).last()).toContainText(
    'Sarah Cohen',
  );
  if (process.env.RETAINER_CAPTURE_HOME)
    await page.screenshot({ path: '/tmp/retainer-home-desktop.png', animations: 'disabled' });
  await page.getByRole('button', { name: /^Show:/ }).click();
  await page.getByRole('option', { name: 'All record changes', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Show: Record changes' })).toBeVisible();
  await expect(cards).toHaveCount(4);
  await page.getByLabel('Search activity').fill('Acme');
  await expect(cards).toHaveCount(3);
  await page.reload();
  await expect(cards).toHaveCount(3);
  await page.getByLabel('Search activity').fill('');
  await page.getByRole('button', { name: /^Show:/ }).click();
  await page.getByRole('option', { name: 'All events', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(cards).toHaveCount(1);
  await cards.getByRole('button', { name: 'A next step with Acme' }).click();
  await expect(page.getByRole('dialog', { name: 'A next step with Acme' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /^Show:/ }).click();
  await page.getByRole('option', { name: 'Everything', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveClass('dark');
  if (process.env.RETAINER_CAPTURE_HOME)
    await page.screenshot({ path: '/tmp/retainer-home-dark.png', animations: 'disabled' });
  await page.setViewportSize({ width: 320, height: 568 });
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).not.toHaveClass('dark');
  await page.mouse.move(0, 0);
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
  const controls = page.getByRole('search', { name: 'Activity' });
  await controls.scrollIntoViewIfNeeded();
  expect(await controls.evaluate((el) => el.scrollWidth)).toBe(
    await controls.evaluate((el) => el.clientWidth),
  );
  await expect(controls.getByRole('button', { name: 'Filter' })).toBeInViewport();
  await expect(controls.getByLabel('Search activity')).toBeInViewport();
  expect(await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')).toBe(
    true,
  );
  if (process.env.RETAINER_CAPTURE_HOME)
    await page.screenshot({ path: '/tmp/retainer-home-mobile.png', animations: 'disabled' });
});

test('Home downloads the record sheet when a record opens', async ({ page, retainer: r }) => {
  const { record } = await r.request('/objects/company/records', {
    values: { name: 'Acme Labs' },
  });
  const recordChunk = /\/app\/assets\/record-view-[^/]+\.js$/;
  let requests = 0;
  page.on('request', (request) => {
    if (recordChunk.test(request.url())) requests++;
  });

  await signIn(page, r.url, r.keys.user);
  const opener = page.getByRole('button', { name: 'Acme Labs', exact: true });
  await expect(opener).toBeVisible();
  expect(requests).toBe(0);

  let release: () => void = () => {};
  const download = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(recordChunk, async (route) => {
    await download;
    await route.continue();
  });
  const loading = page.getByRole('dialog', { name: 'Record', exact: true }).getByRole('status');
  try {
    await opener.click();
    await expect(loading).toHaveText('Loading record…');
    await page.keyboard.press('Escape');
    await expect(loading).toBeHidden();
    await expect(opener).toBeFocused();

    await opener.click();
    await expect(loading).toBeVisible();
  } finally {
    release();
  }

  const details = page.getByRole('dialog', { name: 'Acme Labs', exact: true });
  await expect(details).toBeVisible();
  expect(requests).toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await expect(details).toBeHidden();
  await expect(opener).toBeFocused();

  await page.goto(`${r.url}/app/?record=${record.id}`);
  await expect(details).toBeVisible();
});

test('Home shows what agents remembered, with the conversation it came from', async ({
  page,
  retainer: r,
}) => {
  const acme = (
    await r.request('/objects/company/records', { values: { name: 'Acme Labs' } }, r.keys.user)
  ).record;
  const call = await r.request(
    '/events',
    {
      type: 'conversation',
      channel: 'zoom',
      occurredAt: '2026-11-03T10:00:00Z',
      title: 'Budget call with Acme',
      about: [acme.id],
    },
    r.keys.user,
  );
  await r.request(
    `/records/${acme.id}/facts`,
    { text: 'Budget review is on the 15th', source: call.id, quote: 'review on the 15th' },
    r.keys.agent,
  );
  await r.request(`/records/${acme.id}/facts`, { text: 'Prefers email over calls' }, r.keys.agent);
  await signIn(page, r.url, r.keys.user);
  const cards = page.getByRole('article');
  await expect(cards.filter({ hasText: 'Company · Fact' })).toHaveCount(2);
  await page.getByRole('button', { name: /^Show:/ }).click();
  await page.getByRole('option', { name: 'Facts', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Show: Facts' })).toBeVisible();
  await expect(page).toHaveURL(/tab=facts/);
  await expect(cards).toHaveCount(2);
  const cited = cards.filter({ hasText: 'Budget review is on the 15th' });
  await expect(cited).toContainText('Acme Labs');
  await expect(cited).toContainText('review on the 15th');
  await expect(cited.getByRole('link', { name: /Budget call with Acme/ })).toBeVisible();
  const unsourced = cards.filter({ hasText: 'Prefers email over calls' });
  await expect(unsourced.getByText('From', { exact: true })).toHaveCount(0);
  if (process.env.RETAINER_CAPTURE_HOME)
    await page.screenshot({ path: '/tmp/retainer-home-facts.png', animations: 'disabled' });
});

test('a person can cancel or revert an Updated card from Home', async ({ page, retainer: r }) => {
  const { record } = await r.request('/objects/person/records', {
    values: { name: 'Dana Cohen', jobTitle: 'Founder' },
  });
  await r.request(`/records/${record.id}`, { values: { jobTitle: 'CEO' } }, r.keys.user, 'PATCH');
  await signIn(page, r.url, r.keys.user);

  const cards = page.getByRole('article');
  const updated = cards.filter({ hasText: 'Person · Updated' });
  const added = cards.filter({ hasText: 'Person · Added' });
  const trigger = updated.getByRole('button', { name: 'Revert update' });
  await expect(added).toContainText('CEO');
  await expect(added.getByRole('button', { name: 'Revert update' })).toHaveCount(0);
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Revert this update?' });
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(trigger).toBeFocused();
  await expect(added).toContainText('CEO');

  await trigger.click();
  await dialog.getByRole('button', { name: 'Revert update' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Update reverted.')).toBeVisible();
  await expect(
    page.getByRole('status').filter({ hasText: 'Update reverted.' }).locator('..'),
  ).toBeFocused();
  await expect(updated).toHaveCount(0);
  await expect(added).toContainText('Founder');
  await page.reload();
  await expect(added).toContainText('Founder');
  await expect(updated).toHaveCount(0);
});

test('the Home feed and sidebar scroll independently of the document', async ({
  page,
  retainer: r,
}) => {
  await page.setViewportSize({ width: 1280, height: 400 });
  const { record } = await r.request('/objects/company/records', { values: { name: 'Acme' } });
  for (let i = 0; i < 4; i++) {
    await r.request('/events', {
      type: 'conversation',
      channel: 'zoom',
      occurredAt: new Date().toISOString(),
      title: `Call ${i + 1}`,
      about: [record.id],
    });
  }
  await signIn(page, r.url, r.keys.user);
  const firstCall = page.getByRole('button', { name: 'Call 4', exact: true });
  await expect(firstCall).toBeInViewport();

  // Linked-record labels below the fold must stay inside the feed's scroll area.
  const documentRoot = page.locator('html');
  expect(await documentRoot.evaluate((el) => el.scrollHeight)).toBe(400);
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  const divider = page.getByRole('separator', { name: 'Resize sidebar' });
  const navRight = await nav.evaluate((el) => el.getBoundingClientRect().right);
  const dividerLeft = await divider.evaluate((el) => el.getBoundingClientRect().left);
  expect(navRight).toBeLessThanOrEqual(dividerLeft);
  await nav.getByRole('button', { name: 'Records', exact: true }).click();
  await nav.getByRole('button', { name: 'Events', exact: true }).click();
  await nav.hover();
  await page.mouse.wheel(0, 1200);
  await expect.poll(() => nav.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await expect(firstCall).toBeInViewport();
  expect(await documentRoot.evaluate((el) => el.scrollTop)).toBe(0);

  await firstCall.hover();
  await page.mouse.wheel(0, 1200);
  await expect(firstCall).not.toBeInViewport();
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeInViewport();
  expect(await documentRoot.evaluate((el) => el.scrollTop)).toBe(0);
});

test('sidebar icons play from the full row and respect reduced motion', async ({
  page,
  retainer: r,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await signIn(page, r.url, r.keys.user);
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  const calendar = nav.getByRole('link', { name: 'Calendar' });
  const icon = calendar.locator('[data-useanimations] svg');
  await expect(icon).toBeVisible();

  const frames = () => icon.evaluate((svg) => svg.innerHTML);
  const restingFrame = await frames();
  await calendar.getByText('Calendar', { exact: true }).hover();
  await expect.poll(frames, { intervals: [16] }).not.toBe(restingFrame);

  await page.mouse.move(0, 0);
  await page.reload();
  await expect(icon).toBeVisible();
  const keyboardRestingFrame = await frames();
  await calendar.focus();
  await expect.poll(frames, { intervals: [16] }).not.toBe(keyboardRestingFrame);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.reload();
  await expect(icon).toBeVisible();
  const reducedFrame = await frames();
  await calendar.getByText('Calendar', { exact: true }).hover();
  await page.evaluate(
    'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
  );
  expect(await frames()).toBe(reducedFrame);
});

test('Extensions and record glyphs animate from their row including in the collapsed sidebar', async ({
  page,
  retainer: r,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await signIn(page, r.url, r.keys.user);
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  await nav.getByRole('button', { name: 'Workspace' }).click();
  const extensions = nav.getByRole('link', { name: 'Extensions' });
  const extensionGlyph = extensions.locator('[data-useanimations] svg');
  await expect(extensionGlyph).toBeVisible();
  const extensionFrame = await extensionGlyph.innerHTML();
  await extensions.getByText('Extensions', { exact: true }).hover();
  await expect.poll(() => extensionGlyph.innerHTML(), { intervals: [16] }).not.toBe(extensionFrame);

  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  await nav.getByRole('button', { name: 'Records', exact: true }).click();
  const records = page.getByRole('dialog', { name: 'Records' });
  const people = records.getByRole('link', { name: 'People' });
  const personGlyph = people.locator('[data-useanimations] svg');
  await expect(personGlyph).toBeVisible();
  const personFrame = await personGlyph.innerHTML();
  await people.getByText('People', { exact: true }).hover();
  await expect.poll(() => personGlyph.innerHTML(), { intervals: [16] }).not.toBe(personFrame);

  const deal = records.getByRole('link', { name: 'Deals' });
  const dealGlyph = deal.locator('[data-useanimations] svg');
  const dealFrame = await dealGlyph.innerHTML();
  await page.mouse.move(0, 0);
  await page.keyboard.press('Tab');
  await deal.focus();
  await expect.poll(() => dealGlyph.innerHTML(), { intervals: [16] }).not.toBe(dealFrame);

  await page.keyboard.press('Escape');
  const account = page.getByRole('button', { name: /^Account:/ });
  await account.click();
  const signOut = page.getByRole('menuitem', { name: 'Sign out' });
  const signOutGlyph = signOut.locator('[data-useanimations] svg');
  await expect(signOutGlyph).toBeVisible();
  const signOutFrame = await signOutGlyph.innerHTML();
  await signOut.hover();
  await expect.poll(() => signOutGlyph.innerHTML(), { intervals: [16] }).not.toBe(signOutFrame);

  await page.keyboard.press('Escape');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await account.click();
  await expect(signOutGlyph).toBeVisible();
  const reducedSignOutFrame = await signOutGlyph.innerHTML();
  await signOut.hover();
  await page.evaluate(
    'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
  );
  expect(await signOutGlyph.innerHTML()).toBe(reducedSignOutFrame);
});

test('pins a record type to the sidebar and restores it after reload', async ({
  page,
  retainer: r,
}) => {
  await signIn(page, r.url, r.keys.user);
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  const browse = nav.getByRole('button', { name: 'Records', exact: true });
  const favorites = nav.getByRole('group', { name: 'Favorites' });
  const pin = nav.getByRole('button', { name: 'Pin People to Favorites' });

  await expect(favorites).toHaveCount(0);
  await browse.press('Enter');
  await expect(browse).toHaveAttribute('aria-expanded', 'true');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const pinGlyph = pin.locator('[data-useanimations] svg');
  await expect(pinGlyph).toBeVisible();
  // An unpinned pin shows only while its row is hovered or focused.
  const dealsPin = nav.getByRole('button', { name: 'Pin Deals to Favorites' });
  await expect(dealsPin).toHaveCSS('opacity', '0');
  await dealsPin.focus();
  await expect(dealsPin).toHaveCSS('opacity', '1');
  const unpinnedFrame = await pinGlyph.innerHTML();
  await pin.press('Space');
  await expect(pin).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => pinGlyph.innerHTML()).not.toBe(unpinnedFrame);
  await browse.click();
  const pinnedPeople = favorites.getByRole('link', { name: 'People' });
  await pinnedPeople.click();
  await expect(pinnedPeople).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: 'People', exact: true })).toBeVisible();
  await page.reload();
  await expect(pinnedPeople).toBeVisible();

  await browse.click();
  await pin.click();
  await expect(pin).toHaveAttribute('aria-pressed', 'false');
  await expect(favorites).toHaveCount(0);
});

test('the desktop sidebar remembers its dragged width across collapse and reload', async ({
  page,
  retainer: r,
}) => {
  await signIn(page, r.url, r.keys.user);
  const sidebar = page.getByRole('complementary');
  const handle = sidebar.getByRole('separator', { name: 'Resize sidebar' });
  await expect(sidebar).toHaveCSS('width', '240px');
  const box = await handle.boundingBox();
  if (!box) throw new Error('Sidebar resize handle is missing');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 96, y, { steps: 4 });
  await expect(sidebar).toHaveCSS('width', '336px');
  await page.mouse.up();
  await sidebar.getByRole('button', { name: 'Collapse sidebar' }).click();
  await expect(sidebar).toHaveCSS('width', '52px');
  await sidebar.getByRole('button', { name: 'Expand sidebar' }).click();
  await expect(sidebar).toHaveCSS('width', '336px');
  await page.reload();
  await expect(sidebar).toHaveCSS('width', '336px');
  await expect(sidebar).toHaveCSS('transition-property', 'width');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(sidebar).toHaveCSS('transition-property', 'none');
  await handle.press('ArrowLeft');
  await expect(sidebar).toHaveCSS('width', '320px');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Open navigation' }).click();
  const drawer = page.getByRole('dialog', { name: 'Navigation' });
  await expect(drawer).toHaveCSS('width', '256px');
  await expect(drawer.getByRole('separator', { name: 'Resize sidebar' })).toHaveCount(0);
});

test.describe('touch navigation', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 568 } });

  test('closes the drawer, restores focus, and keeps navigation usable across the breakpoint', async ({
    page,
    retainer: r,
  }) => {
    await signIn(page, r.url, r.keys.user);
    const opener = page.getByRole('button', { name: 'Open navigation' });
    const drawer = page.getByRole('dialog', { name: 'Navigation' });
    const close = drawer.getByRole('button', { name: 'Close navigation' });
    await expect(opener).toHaveAttribute('aria-expanded', 'false');
    await expect(opener).toHaveCSS('width', '44px');
    await opener.tap();
    await expect(close).toBeFocused();
    await expect(close).toHaveCSS('height', '44px');
    await drawer.getByRole('button', { name: 'Records', exact: true }).tap();
    await expect(drawer.getByRole('link', { name: 'People' })).toHaveCSS('height', '44px');
    await expect(drawer.getByRole('button', { name: 'Pin People to Favorites' })).toHaveCSS(
      'opacity',
      '1',
    );
    await expect(page.getByRole('main')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(opener).toBeFocused();

    await opener.tap();
    await close.tap();
    await expect(opener).toHaveAttribute('aria-expanded', 'false');
    await expect(opener).toBeFocused();

    await opener.tap();
    await page.touchscreen.tap(300, 150);
    await expect(opener).toBeFocused();

    await opener.tap();
    await page.setViewportSize({ width: 800, height: 600 });
    await expect(drawer).toHaveCount(0);
    await expect(page.getByRole('main')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Home', exact: true })).toBeVisible();

    await page.setViewportSize({ width: 667, height: 375 });
    await opener.tap();
    await drawer.getByRole('button', { name: 'Workspace', exact: true }).tap();
    const schema = drawer.getByRole('link', { name: 'Schema' });
    await schema.scrollIntoViewIfNeeded();
    await expect(schema).toBeInViewport();
    await expect(drawer.getByRole('button', { name: /^Account:/ })).toBeInViewport();
    await drawer.getByRole('button', { name: 'Search', exact: true }).tap();
    const command = page.getByRole('dialog', { name: 'Search and commands' });
    await expect(command.getByRole('combobox')).toBeFocused();
    await expect(command.getByRole('button', { name: 'Close search' })).toHaveCSS('height', '44px');
    await page.keyboard.press('Escape');

    await opener.tap();
    await drawer.getByRole('button', { name: 'Records', exact: true }).tap();
    await drawer.getByRole('link', { name: 'People' }).tap();
    await expect(drawer).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'People', exact: true })).toBeVisible();
    expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
  });
});

test('an empty workspace welcomes people, and old activity and review links still work', async ({
  page,
  retainer: r,
}) => {
  await signIn(page, r.url, r.keys.user);
  await expect(page.getByText('Your workspace story starts here')).toBeVisible();
  await page.goto(`${r.url}/app/activity?tab=events&channel=zoom`);
  await expect(page).toHaveURL(/\/app\/\?tab=events&channel=zoom/);
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
  await page.goto(`${r.url}/app/?tab=schema`);
  await expect(page).toHaveURL(/\/app\/review\?tab=schema/);
  await expect(page.getByRole('heading', { name: 'Review inbox' })).toBeVisible();
});

test('new activity waits for the person to refresh the feed', async ({ page, retainer: r }) => {
  await page.clock.install();
  await signIn(page, r.url, r.keys.user);
  await expect(page.getByText('Your workspace story starts here')).toBeVisible();
  await r.request('/events', {
    type: 'conversation',
    channel: 'gmail',
    occurredAt: new Date().toISOString(),
    title: 'Just arrived',
  });
  await page.clock.fastForward(31_000);
  await expect(page.getByRole('button', { name: 'Show new updates' })).toBeVisible();
  await expect(page.getByRole('article')).toHaveCount(0);
  await page.getByRole('button', { name: 'Show new updates' }).click();
  await expect(page.getByRole('article')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Just arrived' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Show new updates' })).toHaveCount(0);
});
