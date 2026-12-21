import { expect, test } from './fixtures.js';
import { signIn } from './helpers.js';
import { isolatedName } from './localization-helpers.js';

test.use({ sourceFixture: true });
test('shows current provider evidence once and preserves immutable historical revisions', async ({
  page,
  retainer: r,
}) => {
  const source = await r.sourceEvidence();
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/r/${source.personId}?tab=events`);
  await expect(page.getByRole('link', { name: 'Edited provider note', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Original provider note', exact: true })).toHaveCount(
    0,
  );
  await page.goto(`${r.url}/app/r/${source.previousEventId}`);
  await expect(page.getByText(/This provider revision was superseded/)).toBeVisible();
  await expect(
    page.getByRole('button', { name: `Edit ${isolatedName('Title')}`, exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Add participant…', exact: true })).toHaveCount(0);
  await page.goto(`${r.url}/app/r/${source.currentEventId}`);
  await expect(page.getByText(/This is the current provider revision/)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Full text' })).toBeVisible();
  await expect(page.getByText(/We need the quote before the end of the month/)).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Original provider note', exact: true }),
  ).toBeVisible();
  await page.goto(`${r.url}/app/o/conversation?record=${source.currentEventId}`);
  await expect(page.getByText(/This is the current provider revision/)).toBeVisible();
  await page.getByRole('button', { name: /^Account:/ }).click();
  await page.getByRole('menuitem', { name: 'Keyboard shortcuts' }).click();
  const reference = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect(reference.getByText('Post a comment in Comments')).toBeVisible();
  await expect(reference.getByText('Save field edit')).toHaveCount(0);
});

test('lets an admin correct a synced event in the web app and restore the source title', async ({
  page,
  retainer: r,
}) => {
  const source = await r.sourceEvidence();
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/e/${source.previousEventId}`);
  await expect(page.getByText(/This provider revision was superseded/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Correct synced event' })).toHaveCount(0);

  await page.goto(`${r.url}/app/e/${source.currentEventId}`);
  const correct = page.getByRole('button', { name: 'Correct synced event' });
  await correct.click();
  const form = page.getByRole('dialog', { name: 'Correct synced event' });
  const title = form.getByLabel('Title', { exact: true });
  const summary = form.getByLabel('Summary', { exact: true });
  await expect(title).toBeFocused();
  await expect(title).toHaveValue('Edited provider note');
  await title.fill('Renewal planning call');
  await summary.fill('The customer needs a quote before the end of the month.');
  await summary.press('ControlOrMeta+Enter');
  await expect(form).toHaveCount(0);
  await expect(correct).toBeFocused();
  await expect(page.getByRole('heading', { name: 'Renewal planning call' })).toBeVisible();
  await expect(
    page.getByText('The customer needs a quote before the end of the month.'),
  ).toBeVisible();

  await correct.click();
  await title.clear();
  await title.press('ControlOrMeta+s');
  await expect(page.getByRole('heading', { name: 'Edited provider note' })).toBeVisible();
  await expect(
    page.getByText('The customer needs a quote before the end of the month.'),
  ).toBeVisible();
});
