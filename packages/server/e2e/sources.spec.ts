import { expect, test } from './fixtures.js';
import { signIn } from './helpers.js';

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
  await expect(page.getByRole('button', { name: 'Edit Title', exact: true })).toHaveCount(0);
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
