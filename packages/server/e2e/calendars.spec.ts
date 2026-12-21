import { expect, test } from './fixtures.js';
import { selectCalendarView, signIn } from './helpers.js';
import { isolatedName } from './localization-helpers.js';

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
  await expect(page.getByRole('button', { name: 'Calendar view: Week' })).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Connect Google Calendar to see your meetings here' }),
  ).toBeVisible();
  const view = page.getByRole('button', { name: 'Calendar view: Week' });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(view).toBeInViewport({ ratio: 1 });
  await selectCalendarView(page, 'Month');
  await page.getByRole('button', { name: 'Next month' }).click();
  await page.goto(`${r.url}/app/r/${person.id}`);
  await expect(page.getByText(/^Next:/).filter({ hasText: 'Renewal call' })).toBeVisible();
  await page.getByRole('button', { name: /Next: Renewal call/ }).click();
  await page.getByRole('link', { name: 'Renewal call' }).click();
  await expect(page.getByRole('heading', { name: 'Renewal call' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'History', exact: true })).toBeVisible();
  await page.getByRole('button', { name: `Edit ${isolatedName('Title')}`, exact: true }).click();
  const title = page.getByRole('textbox', { name: 'Title', exact: true });
  await title.fill('Renewal review');
  await title.press('Enter');
  await expect(page.getByRole('heading', { name: 'Renewal review' })).toBeVisible();
  await expect(
    page.getByRole('button', { name: `Edit ${isolatedName('Source')}`, exact: true }),
  ).toHaveCount(0);
  expect((await r.request(`/records/${meeting.id}`)).fields.title).toBe('Renewal review');
});

test.describe('scheduling from the calendar', () => {
  test.use({ agentFixture: true, locale: 'en-US', timezoneId: 'America/New_York' });

  test('opens on Agenda on mobile and carries a selected slot into Chat as a draft', async ({
    page,
    retainer: r,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.clock.setFixedTime(new Date('2026-11-01T15:00:00Z'));
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/chat`);
    const message = page.getByRole('textbox', { name: 'Message' });
    await message.fill('A separate draft about Acme');
    await page.getByRole('button', { name: 'Open navigation' }).click();
    await page.getByRole('link', { name: 'Calendar', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Calendar view: Agenda' })).toBeVisible();
    await selectCalendarView(page, 'Day');
    const slot = page.getByRole('button', { name: /Choose a time on / });
    await expect(page.getByText('1:00 AM EDT', { exact: true })).toHaveCount(1);
    await expect(page.getByText('1:00 AM EST', { exact: true })).toHaveCount(1);
    await slot.click({ position: { x: 100, y: 480 } });
    const dialog = page.getByRole('dialog', { name: 'Ask agent to schedule' });
    await expect(dialog.getByLabel('Start')).toHaveValue(/T09:00$/);
    const end = dialog.getByLabel('End');
    await expect(end).toHaveValue(/T09:30$/);
    await end.fill('2026-11-01T08:30');
    await dialog.getByRole('button', { name: 'Continue in Chat' }).click();
    await expect(end).toBeFocused();
    await expect(end).toHaveAccessibleDescription('Choose an end time after the start.');
    await end.fill('2026-11-01T09:30');
    await dialog.getByRole('button', { name: 'Continue in Chat' }).click();
    await expect(page).toHaveURL(/\/app\/chat$/);
    await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue(
      /Help me schedule a meeting from .* 09:00 to .* 09:30 \(America\/New_York\)\./,
    );
    await expect(page.getByText('No chats yet')).toBeVisible();

    r.anthropic?.enqueue({
      blocks: [{ type: 'text', text: 'I can help you schedule that meeting.' }],
      stopReason: 'end_turn',
    });
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    const messages = page.getByRole('region', { name: 'Messages' });
    await expect(messages.getByText('I can help you schedule that meeting.')).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/\/app\/chat$/);
    await expect(message).toHaveValue('');
    await page.getByRole('button', { name: 'Open navigation' }).click();
    await page
      .getByRole('navigation', { name: 'Main navigation' })
      .getByRole('link', { name: 'Chat', exact: true })
      .click();
    await expect(message).toHaveValue('A separate draft about Acme');
  });
});
