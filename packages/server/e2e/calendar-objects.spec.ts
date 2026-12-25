import { addMember } from '../test/helpers/members.js';
import { expect, test } from './fixtures.js';
import { openWorkspacePage, selectCalendarView, signIn } from './helpers.js';
import { chooseKeyLanguage, isolatedName } from './localization-helpers.js';

test.use({ locale: 'en-US', timezoneId: 'UTC' });

test('configures a calendar object and opens its records in both reading directions', async ({
  page,
  retainer: r,
}) => {
  await page.clock.setFixedTime(new Date('2030-02-14T12:00:00Z'));
  await r.request('/objects/task/records', {
    values: { title: 'Send contract', dueDate: '2030-02-14' },
  });
  await r.request('/schema/changes', {
    operations: [
      {
        op: 'create_object',
        object: {
          nameSingular: 'appointment',
          namePlural: 'appointments',
          labelSingular: 'Appointment',
          labelPlural: 'Appointments',
          labelField: 'title',
          fields: [
            { name: 'title', label: 'Title', type: 'text' },
            { name: 'starts', label: 'Start time', type: 'date_time' },
            { name: 'length', label: 'Length', type: 'number' },
            { name: 'booking', label: 'Meeting ID', type: 'text' },
            {
              name: 'status',
              label: 'Status',
              type: 'select',
              settings: {
                options: [
                  { value: 'confirmed', label: 'Confirmed' },
                  { value: 'cancelled', label: 'Cancelled' },
                ],
              },
            },
          ],
        },
      },
    ],
  });
  for (const [title, starts, length, status] of [
    ['Treatment plan', '2030-02-14T10:00:00Z', 1, 'confirmed'],
    ['Follow-up visit', '2030-02-14T14:00:00Z', 1.5, 'confirmed'],
    ['Cancelled visit', '2030-02-14T15:00:00Z', 1, 'cancelled'],
  ]) {
    await r.request('/objects/appointment/records', { values: { title, starts, length, status } });
  }
  await signIn(page, r.url, r.keys.user);
  await openWorkspacePage(page, 'Schema');
  await page
    .getByRole('navigation', { name: 'Records' })
    .getByRole('button', { name: /^Tasks/ })
    .click();
  await page.getByRole('button', { name: 'Show on calendar' }).click();
  await page.getByRole('combobox', { name: 'Start', exact: true }).selectOption('dueDate');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Edit calendar settings' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit calendar settings' }).click();
  await expect(page.getByRole('combobox', { name: 'Start', exact: true })).toHaveValue('dueDate');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Edit calendar settings' })).toBeVisible();
  const taskSchema = page.url();
  await page
    .getByRole('navigation', { name: 'Records' })
    .getByRole('button', { name: /^Appointments/ })
    .click();
  await page.getByRole('button', { name: 'Show on calendar' }).click();
  await page.getByRole('combobox', { name: 'Start', exact: true }).selectOption('starts');
  await page.getByRole('combobox', { name: 'Duration', exact: true }).selectOption('length');
  await page.getByRole('combobox', { name: 'Duration unit', exact: true }).selectOption('hours');
  await page.getByRole('combobox', { name: 'Calendar entry', exact: true }).selectOption('booking');
  await page.getByRole('combobox', { name: 'Status field', exact: true }).selectOption('status');
  await page.getByRole('checkbox', { name: 'Cancelled' }).check();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Edit calendar settings' })).toBeVisible();
  await page.goto(`${r.url}/app/calendar?date=2030-02-14&period=week`);
  const marker = page.getByRole('button', { name: /Send contract/ });
  const appointment = page.getByRole('button', { name: /Treatment plan/ });
  await expect(appointment).toBeVisible();
  await page.getByRole('button', { name: 'Calendars', exact: true }).click();
  const appointments = page.getByRole('button', { name: 'Appointments', exact: true });
  await expect(appointments).toHaveAttribute('aria-pressed', 'true');
  await appointments.press('Space');
  await expect(appointment).toHaveCount(0);
  await expect(marker).toBeVisible();
  await appointments.click();
  await expect(appointment).toBeVisible();
  await expect(page.getByRole('button', { name: /Cancelled visit/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await appointment.click();
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  const editStatus = page.getByRole('button', {
    name: `Edit ${isolatedName('Status')}`,
    exact: true,
  });
  await editStatus.click();
  const refreshed = page.waitForResponse(
    (response) => response.url().endsWith('/v1/calendar/query') && response.ok(),
  );
  await page.getByRole('option', { name: 'Cancelled', exact: true }).click();
  await refreshed;
  await editStatus.click();
  await page.getByRole('option', { name: 'Confirmed', exact: true }).click();
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await page
    .getByRole('dialog', { name: 'Treatment plan' })
    .getByRole('button', { name: 'Close', exact: true })
    .click();
  await expect(page.getByRole('dialog', { name: 'Treatment plan' })).toHaveCount(0);
  await expect(appointment).toBeVisible();
  await expect(marker).toBeVisible();
  await marker.click();
  await expect(page.getByRole('dialog', { name: 'Send contract' })).toBeVisible();
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Send contract', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  // The sheet carries the same name until it has slid out.
  await expect(page.getByRole('dialog', { name: 'Send contract' })).toHaveCount(0);
  await selectCalendarView(page, 'Month');
  await expect(marker).toBeVisible();
  await selectCalendarView(page, 'Day');
  await expect(marker).toBeVisible();
  await selectCalendarView(page, 'Agenda');
  await expect(marker).toBeVisible();
  await chooseKeyLanguage(page, 'he');
  await expect(marker).toBeVisible();
  await page.getByRole('button', { name: 'יומנים', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'אובייקטים בלוח השנה' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(marker).toBeInViewport();
  await marker.click();
  await expect(page.getByRole('heading', { name: 'Send contract', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(taskSchema);
  await page.getByRole('button', { name: 'עריכת הגדרות לוח שנה' }).click();
  await expect(page.getByRole('combobox', { name: 'התחלה', exact: true })).toHaveValue('dueDate');
  await page.getByRole('button', { name: 'הסרה מלוח השנה' }).click();
  await expect(page.getByRole('button', { name: 'הצגה בלוח השנה' })).toBeVisible();
});

test('key mode displays records assigned to any current member', async ({ page, retainer: r }) => {
  const me = await r.request('/me', undefined, r.keys.user);
  const member = await addMember(r.owner, me.workspace.id, 'Other Member');
  await r.request('/schema/changes', {
    operations: [
      {
        op: 'update_object',
        object: 'task',
        calendar: { start: 'dueDate', blocks: { member: member.id } },
      },
    ],
  });
  await r.request('/objects/task/records', {
    values: { title: 'Other member’s task', dueDate: '2030-02-14' },
  });
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/calendar?date=2030-02-14&period=day`);
  await expect(page.getByRole('button', { name: /Other member’s task/ })).toBeVisible();
});
