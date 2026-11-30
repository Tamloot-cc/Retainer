import { expect, test } from './fixtures.js';
import { signIn } from './helpers.js';

test('opens the calendar and shows native meetings on a person', async ({ page, retainer: r }) => {
  const person = (
    await r.request('/objects/person/records', {
      values: { name: 'Dana Calendar', emails: 'dana-calendar@example.com' },
    })
  ).record;
  const meeting = (
    await r.request('/objects/calendarEntry/upsert', {
      values: {
        title: 'Renewal call',
        startsAt: '2030-03-18T12:00:00Z',
        endsAt: '2030-03-18T13:00:00Z',
      },
    })
  ).record;
  await r.request(`/events/${meeting.id}/links`, {
    participants: [{ recordId: person.id, role: 'guest' }],
  });
  await signIn(page, r.url, r.keys.user);
  await page.getByRole('link', { name: 'Calendar', exact: true }).click();
  await expect(page).toHaveURL(/\/app\/calendar$/);
  await expect(page.getByRole('button', { name: 'week', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(
    page.getByRole('link', { name: 'Connect Google Calendar to see your meetings here' }),
  ).toBeVisible();
  const month = page.getByRole('button', { name: 'month', exact: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(month).toBeInViewport({ ratio: 1 });
  await month.click();
  await page.getByRole('button', { name: 'Next month' }).click();
  await page.goto(`${r.url}/app/r/${person.id}`);
  await expect(page.getByText(/Next: Renewal call/)).toBeVisible();
  await page.getByRole('button', { name: 'Calendar', exact: true }).click();
  await page.getByRole('link', { name: 'Renewal call' }).click();
  await expect(page.getByRole('heading', { name: 'Renewal call' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'History', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Edit Title', exact: true }).click();
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.fill('Renewal review');
  await title.press('Enter');
  await expect(page.getByRole('heading', { name: 'Renewal review' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit Source', exact: true })).toHaveCount(0);
  expect((await r.request(`/records/${meeting.id}`)).fields.title).toBe('Renewal review');
});
