import { expect, test } from './fixtures.js';
import { signIn } from './helpers.js';

test('merges a suggested duplicate, choosing the value to keep', async ({ page, retainer: r }) => {
  const older = (
    await r.request('/objects/person/records', {
      values: { name: 'Yael Mizrahi', jobTitle: 'CTO', emails: 'yael@acme.test' },
    })
  ).record;
  const newer = (
    await r.request('/objects/person/records', {
      values: { name: 'Yael Mizrachi', jobTitle: 'VP Engineering', emails: 'yael@gmail.test' },
    })
  ).record;
  await r.consolidate();
  await signIn(page, r.url, r.keys.user);
  await page.getByRole('link', { name: 'Review inbox' }).click();
  await page.getByRole('button', { name: /Possible duplicates/ }).click();
  await expect(page.getByText('similar names')).toBeVisible();
  await page
    .getByRole('button', { name: /^Compare and merge Yael Mizra.*hi and Yael Mizra.*hi$/ })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Merge duplicate records' });
  // The older record survives by default; emails are combined unless chosen.
  await expect(dialog.getByRole('radio')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Value for Emails' })).toHaveText('Combine both');
  await dialog.getByRole('button', { name: 'Value for Job title' }).click();
  await page.getByRole('option', { name: 'Newer record’s' }).click();
  await expect(dialog.getByRole('button', { name: 'Value for Job title' })).toHaveText(
    'Newer record’s',
  );
  await dialog.getByRole('button', { name: 'Merge records' }).click();
  await expect(page.getByText('Merged Yael Mizrachi into')).toBeVisible();
  await expect(page.getByText('No possible duplicates')).toBeVisible();
  expect(await r.request(`/records/${newer.id}`)).toMatchObject({
    id: older.id,
    fields: {
      jobTitle: 'VP Engineering',
      emails: { primary: 'yael@acme.test', additional: ['yael@gmail.test'] },
    },
  });
});

test('dismisses a suggestion, and merges a duplicate found from the record', async ({
  page,
  retainer: r,
}) => {
  await r.request('/objects/person/records', { values: { name: 'Yael Mizrahi' } });
  await r.request('/objects/person/records', { values: { name: 'Yael Mizrachi' } });
  const keep = (await r.request('/objects/person/records', { values: { name: 'Avi Cohen' } }))
    .record;
  const away = (
    await r.request('/objects/person/records', { values: { name: 'Avi Cohen', jobTitle: 'CFO' } })
  ).record;
  await r.consolidate();
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/?tab=mergeSuggestions`);
  await page
    .getByRole('button', { name: /^Compare and merge Yael Mizra.*hi and Yael Mizra.*hi$/ })
    .click();
  await page.getByRole('button', { name: 'Not duplicates' }).click();
  await expect(page.getByText('Suggestion dismissed.', { exact: false })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Yael Mizrachi' })).not.toBeVisible();

  await page.goto(`${r.url}/app/r/${away.id}`);
  await page.getByRole('button', { name: 'Record actions' }).click();
  await page.getByRole('menuitem', { name: 'Merge a duplicate…' }).click();
  const picker = page.getByRole('dialog', { name: 'Merge a duplicate with Avi Cohen' });
  // Start from the newer record: the older one must still survive.
  // The search starts from the record's own name, and the record itself is not offered.
  await expect(picker.getByRole('button', { name: 'Avi Cohen' })).toHaveCount(1);
  await picker.getByRole('button', { name: 'Avi Cohen' }).click();
  const dialog = page.getByRole('dialog', { name: 'Merge duplicate records' });
  await expect(dialog.getByText('Keeps the only value')).toBeVisible();
  await dialog.getByRole('button', { name: 'Merge records' }).click();
  await expect(page.getByText('Merged Avi Cohen into')).toBeVisible();
  await expect(page.getByText('CFO', { exact: true })).toBeVisible();
  expect((await r.request(`/records/${away.id}`)).id).toBe(keep.id);
});

for (const width of [1440, 390]) {
  test(`long duplicate task titles wrap in cards and comparisons at ${width}px`, async ({
    page,
    retainer: r,
  }, testInfo) => {
    const olderTitle =
      "Schedule Orchid's presentation of its AI-security solution and internal AI use to Team8 (Matt to present)";
    const newerTitle =
      "Schedule Orchid's presentation of its AI-security solution and internal AI use to Team8 (Matt and the AI team to present)";
    for (const title of [olderTitle, newerTitle]) {
      await r.request('/objects/task/records', { values: { title, status: 'todo' } });
    }
    await r.consolidate();
    await page.setViewportSize({ width, height: 1000 });
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/?tab=mergeSuggestions`);
    const card = page.locator('[data-review-card]').filter({ hasText: olderTitle });
    for (const title of [olderTitle, newerTitle]) {
      const link = card.getByRole('link', { name: title, exact: true });
      await expect(link).toBeVisible();
      await expect(link).toHaveCSS('white-space', 'normal');
      expect(await link.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      expect(
        await link.evaluate(
          (el) =>
            el.getBoundingClientRect().height >
            Number.parseFloat(el.ownerDocument.defaultView?.getComputedStyle(el).lineHeight ?? '0'),
        ),
      ).toBe(true);
    }
    expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const cardImage = testInfo.outputPath(`duplicate-card-${width}.png`);
    await card.screenshot({ path: cardImage });
    await testInfo.attach('Suggestion card', { path: cardImage, contentType: 'image/png' });
    await card.getByRole('button', { name: /^Compare and merge/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Merge duplicate records' });
    const titleComparison = dialog.getByRole('region', { name: 'Title', exact: true });
    for (const title of [olderTitle, newerTitle]) {
      await expect(titleComparison.getByText(title, { exact: true })).toBeVisible();
    }
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect(await titleComparison.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const comparisonImage = testInfo.outputPath(`duplicate-comparison-${width}.png`);
    await dialog.screenshot({ path: comparisonImage });
    await testInfo.attach('Merge comparison', { path: comparisonImage, contentType: 'image/png' });
    await dialog.getByRole('button', { name: 'Value for Title' }).click();
    await page.getByRole('option', { name: 'Newer record’s' }).click();
    await dialog.getByRole('button', { name: 'Merge records' }).click();
    await expect(dialog).not.toBeVisible();
  });
}

test('reviews exact record actions before changing data', async ({ page, retainer: r }) => {
  const kept = await r.request('/objects/company/records', { values: { name: 'Keep Company' } });
  const away = await r.request('/objects/company/records', { values: { name: 'Merge Company' } });
  const merge = await r.request(
    '/record-actions',
    {
      kind: 'merge',
      recordId: kept.id,
      mergedId: away.id,
    },
    r.keys.agent,
  );
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}${merge.previewPath}`);
  await expect(page.getByRole('heading', { name: 'Review record merge' })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Merged record impact' })).toBeVisible();
  expect((await r.request(`/records/${away.id}`)).id).toBe(away.id);
  await page.getByRole('button', { name: 'Merge records' }).click();
  await expect(page.getByRole('link', { name: 'Open merged record' })).toBeVisible();
  expect((await r.request(`/records/${away.id}`)).id).toBe(kept.id);

  const deletion = await r.request(
    '/record-actions',
    {
      kind: 'delete',
      recordId: kept.id,
    },
    r.keys.agent,
  );
  await page.goto(`${r.url}${deletion.previewPath}`);
  await expect(page.getByRole('heading', { name: 'Review record deletion' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Delete record' })).toBeVisible();
  expect((await r.request(`/records/${kept.id}`)).id).toBe(kept.id);
  await page.getByRole('button', { name: 'Delete record' }).click();
  await expect(page.getByText('Record deleted.', { exact: true })).toBeVisible();
});

test('decides a deletion request from the review inbox and its direct link', async ({
  page,
  retainer: r,
}) => {
  const acme = await r.request('/objects/company/records', { values: { name: 'Test Acme' } });
  const beta = await r.request('/objects/company/records', { values: { name: 'Test Beta' } });
  const request = await r.request(
    '/deletion-requests',
    { recordIds: [acme.id, beta.id], reason: 'Left over from a test import.' },
    r.keys.agent,
  );
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}${request.reviewPath}`);
  await expect(page.getByRole('region', { name: 'Delete 2 records' })).toBeVisible();

  await page.getByRole('link', { name: 'Review inbox' }).click();
  await expect(page.getByRole('button', { name: 'Deletion requests (1)' })).toBeVisible();
  const card = page.getByRole('region', { name: 'Delete 2 records' });
  await expect(card.getByText('Left over from a test import.')).toBeVisible();
  await expect(card.getByRole('list', { name: 'Records to delete' })).toContainText('Test Beta');
  if (process.env.RETAINER_CAPTURE_REVIEW) {
    await page.screenshot({ path: `${process.env.RETAINER_CAPTURE_REVIEW}/desktop.png` });
    await page.setViewportSize({ width: 390, height: 844 });
    await card.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${process.env.RETAINER_CAPTURE_REVIEW}/phone.png` });
    await page.setViewportSize({ width: 1280, height: 800 });
  }

  // A change after the page loaded sends the person back for another look.
  await r.request(
    `/records/${beta.id}`,
    { values: { name: 'Test Beta renamed' } },
    r.keys.user,
    'PATCH',
  );
  await card.getByRole('button', { name: 'Delete 2 records' }).click();
  await expect(card.getByText(/The records changed since you opened this request/)).toBeVisible();
  await card.getByRole('button', { name: /again|retry/i }).click();
  await expect(card.getByText('Test Beta renamed')).toBeVisible();
  await expect(card.getByText(/changed since this was requested/)).toBeVisible();
  await card.getByRole('button', { name: 'Delete 2 records' }).click();
  await expect(page.getByText('Deleted 2 records.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Deletion requests (0)' })).toBeVisible();
});
