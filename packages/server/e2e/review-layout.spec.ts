import { expect, test } from './fixtures.js';
import { signIn } from './helpers.js';

test('shows pending categories together and keeps their cards and actions usable on a phone', async ({
  page,
  retainer: r,
}) => {
  const record = (
    await r.request(
      '/objects/person/records',
      {
        values: {
          name: 'Sarah Cohen',
          jobTitle: 'Chief operating officer for international customer operations',
        },
      },
      r.keys.user,
    )
  ).record;
  await r.request(
    `/records/${record.id}`,
    { values: { jobTitle: 'Vice president of strategy and business development for Acme Labs' } },
    r.keys.agent,
    'PATCH',
  );
  await r.request('/schema/changes', {
    operations: [{ op: 'update_field', object: 'person', field: 'jobTitle', isUnique: true }],
  });
  for (const name of ['Yael Mizrahi', 'Yael Mizrachi'])
    await r.request('/objects/person/records', { values: { name } });
  await r.consolidate();
  const removed = (
    await r.request(
      '/objects/person/records',
      { values: { name: 'Former contact', emails: 'former@acme.test' } },
      r.keys.user,
    )
  ).record;
  await r.request(`/records/${removed.id}`, undefined, r.keys.user, 'DELETE');
  await r.request('/events', {
    type: 'conversation',
    channel: 'gmail',
    title: 'Conversation needing a contact',
    occurredAt: new Date().toISOString(),
    participants: [{ handle: 'former@acme.test' }],
  });
  await signIn(page, r.url, r.keys.user);
  await page.getByRole('link', { name: /^Needs review/ }).click();
  await expect(page.getByRole('link', { name: /^Needs review/ })).toContainText('4');
  const queue = page.getByRole('combobox', { name: 'Review queue' });
  await expect(queue.locator('option')).toHaveText([
    'All (4)',
    'Proposed updates (1)',
    'Structure changes (1)',
    'Possible duplicates (1)',
    'Participant issues (1)',
  ]);
  for (const label of [
    'Proposed updates',
    'Structure changes',
    'Possible duplicates',
    'Participant issues',
  ])
    await expect(
      page.locator('[data-review-card]').getByText(label, { exact: true }),
    ).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeInViewport();
  await expect(page.getByText('Current value', { exact: true })).toBeVisible();
  await expect(page.getByText('Proposed value', { exact: true })).toBeVisible();
  if (process.env.RETAINER_CAPTURE_REVIEW)
    await page.screenshot({ path: '/tmp/retainer-review-desktop.png', animations: 'disabled' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveClass('dark');
  if (process.env.RETAINER_CAPTURE_REVIEW)
    await page.screenshot({ path: '/tmp/retainer-review-dark.png', animations: 'disabled' });
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).not.toHaveClass('dark');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByText('Keyboard:', { exact: false })).not.toBeVisible();
  const current = await page.getByText('Current value', { exact: true }).boundingBox();
  const proposed = await page.getByText('Proposed value', { exact: true }).boundingBox();
  expect(current && proposed && proposed.y > current.y).toBe(true);
  if (process.env.RETAINER_CAPTURE_REVIEW)
    await page.screenshot({ path: '/tmp/retainer-review-mobile.png', animations: 'disabled' });
  for (const [value, label] of [
    ['pendingAssertions', 'Proposed updates'],
    ['schema', 'Structure changes'],
    ['mergeSuggestions', 'Possible duplicates'],
    ['unresolvedParticipants', 'Participant issues'],
  ] as const) {
    await queue.selectOption(value);
    await expect(queue.locator('option:checked')).toHaveText(`${label} (1)`);
    expect(await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')).toBe(
      true,
    );
  }
  await expect(
    page.getByText('We couldn’t link this participant to an active record.'),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: /Open activity: Conversation needing a contact/ }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Accept', exact: true })).toHaveCount(0);
  await queue.selectOption('pendingAssertions');
  const accept = page.getByRole('button', { name: 'Accept', exact: true });
  const bounds = await accept.boundingBox();
  expect(bounds?.height).toBeGreaterThanOrEqual(44);
  await accept.click();
  await expect(page.getByText('No items in this category')).toBeVisible();
  await expect(queue.locator('option:checked')).toHaveText('Proposed updates (0)');
  await page.reload();
  await expect(queue.locator('option:checked')).toHaveText('Proposed updates (0)');
});

test('read-only review and long values fit even a narrow phone', async ({ page, retainer: r }) => {
  const record = (
    await r.request(
      '/objects/person/records',
      { values: { name: 'A'.repeat(120), jobTitle: 'B'.repeat(160) } },
      r.keys.user,
    )
  ).record;
  await r.request(
    `/records/${record.id}`,
    { values: { jobTitle: 'C'.repeat(160) } },
    r.keys.agent,
    'PATCH',
  );
  await page.setViewportSize({ width: 320, height: 740 });
  await signIn(page, r.url, r.keys.reader);
  await page.getByRole('link', { name: /^Needs review/ }).click();
  await expect(
    page.getByText(/Only someone with write access can act on proposed updates/),
  ).toBeVisible();
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Accept', exact: true })).toHaveCount(0);
  await expect(page.getByText('C'.repeat(160), { exact: true })).toBeVisible();
  expect(await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')).toBe(
    true,
  );
  const overflow = await page
    .locator('[data-review-card]')
    .evaluateAll((cards) => cards.some((card) => card.scrollWidth > card.clientWidth));
  expect(overflow).toBe(false);
});

test('updates the All queue and preserves the selected filter when its last item is handled', async ({
  page,
  retainer: r,
}) => {
  for (const name of ['Fijoya', 'Wiz'])
    await r.request('/objects/company/records', { values: { name, domain: 'wiz.io' } });
  await r.consolidate();
  await r.request('/schema/changes', {
    operations: [{ op: 'update_field', object: 'person', field: 'jobTitle', isUnique: true }],
  });
  await signIn(page, r.url, r.keys.user);
  const queue = page.getByRole('combobox', { name: 'Review queue' });
  await expect(queue).toHaveValue('all');
  await expect(page.getByText('shared domain', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveClass('dark');
  if (process.env.RETAINER_CAPTURE_REVIEW)
    await page.screenshot({ path: '/tmp/retainer-review-merge-dark.png', animations: 'disabled' });
  await queue.selectOption('mergeSuggestions');
  await page.getByRole('button', { name: 'Compare and merge', exact: false }).click();
  await page.getByRole('button', { name: 'Not duplicates' }).click();
  await expect(page.getByText('No items in this category')).toBeVisible();
  await page.reload();
  await expect(queue).toHaveValue('mergeSuggestions');
  await queue.selectOption('all');
  await expect(queue.locator('option')).toHaveText(['All (1)', 'Structure changes (1)']);
});

test('an assertion link stays on its proposal and an empty inbox has a stable default', async ({
  page,
  retainer: r,
}) => {
  await signIn(page, r.url, r.keys.user);
  await page.getByRole('link', { name: /^Needs review/ }).click();
  await expect(page.getByText("You're all caught up")).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Review queue' })).toHaveCount(0);
  const record = (
    await r.request(
      '/objects/person/records',
      { values: { name: 'Dana', jobTitle: 'CTO' } },
      r.keys.user,
    )
  ).record;
  await r.request(`/records/${record.id}`, { values: { jobTitle: 'CEO' } }, r.keys.agent, 'PATCH');
  const review = await r.request('/review');
  const assertion = review.pendingAssertions.find(
    (item: { recordId: string }) => item.recordId === record.id,
  );
  await r.request('/schema/changes', {
    operations: [{ op: 'update_field', object: 'person', field: 'jobTitle', isUnique: true }],
  });
  await page.goto(`${r.url}/app/review?assertion=${assertion.id}`);
  await page.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(page.getByText('No items in this category')).toBeVisible();
  const filter = page.getByRole('combobox', { name: 'Review queue' });
  await expect(filter).toHaveValue('pendingAssertions');
  await expect(filter.locator('option')).toHaveText([
    'All (1)',
    'Proposed updates (0)',
    'Structure changes (1)',
  ]);
  await expect(page).toHaveURL(new RegExp(`assertion=${assertion.id}`));
});

test('pages through real proposed updates from the compact Review controls', async ({
  page,
  retainer: r,
}) => {
  for (const name of ['Alex Morgan', 'Jordan Lee']) {
    const { record } = await r.request(
      '/objects/person/records',
      {
        values: { name, jobTitle: 'Director' },
      },
      r.keys.user,
    );
    await r.request(
      `/records/${record.id}`,
      {
        values: { jobTitle: 'Vice President' },
      },
      r.keys.agent,
      'PATCH',
    );
  }
  // Exercise the server's real cursors with one card per page.
  await page.route('**/v1/review?**', (route) => {
    const url = new URL(route.request().url());
    url.searchParams.set('limit', '1');
    return route.continue({ url: url.href });
  });
  await page.setViewportSize({ width: 320, height: 740 });
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/review`);
  const pagination = page.getByRole('navigation', { name: 'Review pagination' });
  await expect(page.getByRole('link', { name: 'Alex Morgan' })).toBeVisible();
  await page.getByRole('button', { name: 'View all proposed updates' }).click();
  await pagination.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Jordan Lee' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Alex Morgan' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await expect(page.getByText('No items on this page', { exact: true })).toBeVisible();
  await pagination.getByRole('button', { name: 'First page' }).click();
  await expect(page.getByRole('link', { name: 'Alex Morgan' })).toBeVisible();
});
