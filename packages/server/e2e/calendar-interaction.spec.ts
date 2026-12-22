import { randomUUID } from 'node:crypto';
import { GOOGLE_CALENDAR_REGISTRATION_ID } from '@retainer/shared';
import { expect, test } from './fixtures.js';
import { selectCalendarView, signIn } from './helpers.js';

/**
 * Calendar display spec §7 and §9, §13: the meeting card from the keyboard,
 * its bottom sheet at phone width, drag-select into the schedule dialog, the
 * date picker and free time in Agenda.
 */
test.use({ agentFixture: true, locale: 'en-US', timezoneId: 'America/New_York' });

// Wednesday Mar 20 2030, 10:00 in New York (EDT, UTC-4).
const NOW = new Date('2030-03-20T14:00:00Z');
const joinUrl = 'https://meet.example.test/planning';

/**
 * Light and Dark Base screenshots for review, only when `CALENDAR_SCREENSHOTS`
 * names a folder to keep them in.
 */
async function shot(page: import('@playwright/test').Page, name: string) {
  const folder = process.env.CALENDAR_SCREENSHOTS;
  if (!folder) return;
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await expect(page.locator('html')).toHaveClass(scheme === 'dark' ? /dark/ : /^(?!.*dark)/);
    await page.screenshot({ path: `${folder}/${name}-${scheme}.png`, animations: 'disabled' });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

async function seed(r: Parameters<Parameters<typeof test>[2]>[0]['retainer']) {
  const me = await r.request('/me', undefined, r.keys.user);
  const member: string = me.actor.id;
  const workspace: string = me.workspace.id;
  const sql = r.owner;
  const installation = randomUUID();
  const account = randomUUID();
  const connection = randomUUID();
  const calendar = randomUUID();
  const actor = { id: member, type: 'user', name: 'Calendar owner' };
  await sql`insert into extension_installations(id,workspace_id,registration_id,version,release_digest,state,connection_health,granted_actor,granted_scopes,created_by)
    values (${installation},${workspace},${GOOGLE_CALENDAR_REGISTRATION_ID},'1.0.0',${'a'.repeat(64)},
      'active','ok','integration','["read","write"]'::jsonb,${sql.json(actor)})`;
  await sql`insert into source_accounts(id,workspace_id,registration_id,provider,namespace,identity)
    values (${account},${workspace},${GOOGLE_CALENDAR_REGISTRATION_ID},'google-calendar',${account},${account})`;
  await sql`insert into extension_connections(id,workspace_id,installation_id,owner,owner_id,state,source_account_id)
    values (${connection},${workspace},${installation},${sql.json(actor)},${member},'active',${account})`;
  await sql`insert into calendars(id,workspace_id,kind,owner_id,owner_email,name,time_zone,installation_id,
    connection_id,source_account_id,sync_interval,synced_at,covered_from,covered_to,state)
    values (${calendar},${workspace},'member',${member},'owner@example.test','My work',
      'America/New_York',${installation},${connection},${account},300,${new Date()},
      ${new Date(+NOW - 45 * 86_400_000)},${new Date(+NOW + 45 * 86_400_000)},'active')`;
  const entry = (
    await r.request('/objects/calendarEntry/upsert', {
      values: {
        title: 'Planning',
        startsAt: '2030-03-20T19:00:00Z',
        endsAt: '2030-03-20T20:00:00Z',
        location: 'Room 4',
        conferenceLink: joinUrl,
      },
    })
  ).record;
  await sql`insert into calendar_entry_calendars(workspace_id,calendar_id,record_id)
    values (${workspace},${calendar},${entry.id})`;
  return entry.id as string;
}

test('the meeting card opens and closes from the keyboard, and as a bottom sheet on a phone', async ({
  page,
  retainer: r,
}) => {
  await seed(r);
  await page.clock.setFixedTime(NOW);
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/calendar`);
  const meeting = page.getByRole('button', { name: /^Planning, 3:00/ });
  await meeting.focus();
  await meeting.press('Enter');
  const card = page.getByRole('dialog', { name: 'Planning' });
  await expect(card).toBeVisible();
  await expect(card.getByRole('button', { name: 'Open' })).toBeFocused();
  await expect(card.getByText(/^Wed, Mar 20 · 3:00\s?–\s?4:00\sPM · 1 hr$/)).toBeVisible();
  await expect(card.getByText('My work', { exact: true })).toBeVisible();
  await expect(card.getByText('Room 4')).toBeVisible();
  await shot(page, 'card');
  await expect(card.getByRole('link', { name: 'Join' })).toHaveAttribute('href', joinUrl);
  // The card sits beside the meeting, not over it.
  const [cardBox, meetingBox] = [await card.boundingBox(), await meeting.boundingBox()];
  if (!cardBox || !meetingBox) throw new Error('Expected both on screen');
  expect(
    cardBox.x >= meetingBox.x + meetingBox.width - 1 ||
      cardBox.x + cardBox.width <= meetingBox.x + 1,
  ).toBe(true);
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await expect(meeting).toBeFocused();

  // Open opens the record sheet; closing it returns to the meeting.
  await meeting.press('Enter');
  await page.keyboard.press('Enter');
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByRole('heading', { name: 'Planning' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(meeting).toBeFocused();

  // Month: a row opens the same card.
  await selectCalendarView(page, 'Month');
  await page.getByRole('button', { name: /^Planning, 3:00/ }).click();
  await expect(page.getByRole('dialog', { name: 'Planning' })).toBeVisible();
  await page.keyboard.press('Escape');

  // At phone width, a bottom sheet with the same content.
  // Reduced motion: the sheet doesn't slide, so it can be measured at once.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 390, height: 844 });
  await selectCalendarView(page, 'Day');
  const phoneMeeting = page.getByRole('button', { name: /^Planning, 3:00/ });
  await phoneMeeting.click();
  const bottom = page.getByRole('dialog', { name: 'Planning' });
  await expect(bottom.getByRole('link', { name: 'Join' })).toHaveAttribute('href', joinUrl);
  await shot(page, 'card-phone');
  const box = await bottom.boundingBox();
  expect(box && Math.round(box.y + box.height)).toBe(844);
  expect(box && box.width).toBe(390);
  const close = bottom.getByRole('button', { name: 'Close' });
  expect((await close.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await close.click();
  await expect(bottom).toHaveCount(0);
  await expect(phoneMeeting).toBeFocused();
  // A tap on the dimmed calendar closes it too.
  await phoneMeeting.click();
  await expect(bottom.getByRole('button', { name: 'Open' })).toBeFocused();
  // Radix listens for a press outside a tick after the sheet opens; no tap is that quick.
  await page.waitForTimeout(100);
  await page.mouse.click(195, 40);
  await expect(bottom).toHaveCount(0);
  // Open closes the bottom sheet and opens the record sheet.
  await phoneMeeting.click();
  await bottom.getByRole('button', { name: 'Open' }).click();
  await expect(page.getByRole('heading', { name: 'Planning' })).toBeVisible();
});

test('drag over free time, the date picker and free time in Agenda', async ({
  page,
  retainer: r,
}) => {
  await seed(r);
  await page.clock.setFixedTime(NOW);
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/calendar`);
  await selectCalendarView(page, 'Day');

  // Drag from 9:05 to 10:40: snapped to 9:00 – 10:45.
  const column = page.getByRole('button', { name: /^Choose a time on / });
  const box = await column.boundingBox();
  if (!box) throw new Error('Expected the day column');
  const y = (minutes: number) => box.y + (box.height * minutes) / (24 * 60);
  await page.mouse.move(box.x + 40, y(9 * 60 + 5));
  await page.mouse.down();
  await page.mouse.move(box.x + 40, y(10 * 60), { steps: 4 });
  await page.mouse.move(box.x + 40, y(10 * 60 + 40), { steps: 4 });
  await expect(page.getByText(/^9:00\s?–\s?10:45\sAM$/)).toBeVisible();
  await shot(page, 'drag');
  await page.mouse.up();
  const dialog = page.getByRole('dialog', { name: 'Ask agent to schedule' });
  await expect(dialog.getByLabel('Start')).toHaveValue('2030-03-20T09:00');
  await expect(dialog.getByLabel('End')).toHaveValue('2030-03-20T10:45');
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  // Escape during a drag cancels it, and the release opens nothing.
  await page.mouse.move(box.x + 40, y(11 * 60));
  await page.mouse.down();
  await page.mouse.move(box.x + 40, y(12 * 60), { steps: 4 });
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(dialog).toHaveCount(0);

  // The period title opens a month to jump from; the period stays.
  await page.getByRole('button', { name: /, choose a date$/ }).click();
  const picker = page.getByRole('dialog', { name: 'Choose a date' });
  await expect(
    picker.getByRole('button', { name: /March 20, 2030, today, in view$/ }),
  ).toBeFocused();
  await shot(page, 'date-picker');
  await picker.getByRole('button', { name: 'Next month' }).click();
  await picker.getByRole('button', { name: /April 15, 2030/ }).click();
  await expect(picker).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'April 15, 2030, choose a date' })).toBeFocused();
  await expect(page.getByRole('button', { name: 'Calendar view: Day' })).toBeVisible();
  await page.getByRole('button', { name: 'Today', exact: true }).click();

  // Agenda lists the free gaps among the meetings, from now on.
  await selectCalendarView(page, 'Agenda');
  const agenda = page.getByRole('region', { name: 'Agenda' });
  const wednesday = agenda
    .locator('section')
    .filter({ has: page.getByRole('button', { name: /^Wednesday/ }) });
  await expect(wednesday.getByRole('listitem')).toHaveText([
    /Free · 5 hr/,
    /Planning/,
    /Free · 4 hr/,
  ]);
  await shot(page, 'agenda-free');
  await expect(agenda.getByRole('button', { name: /^Tuesday/ })).toHaveCount(0);
  await wednesday.getByRole('button', { name: 'Schedule at 10:00 AM' }).click();
  await expect(dialog.getByLabel('Start')).toHaveValue('2030-03-20T10:00');
  await expect(dialog.getByLabel('End')).toHaveValue('2030-03-20T10:30');
});

test('a synced calendar layer remembers its display choice in every view', async ({
  page,
  retainer: r,
}) => {
  const entryId = await seed(r);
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
            { name: 'start', label: 'Start', type: 'date_time' },
            { name: 'entry', label: 'Meeting', type: 'text' },
          ],
          calendar: { start: 'start', entry: 'entry' },
        },
      },
    ],
  });
  await r.request('/objects/appointment/records', {
    values: { title: 'Linked appointment', start: '2030-03-20T19:00:00Z', entry: entryId },
  });
  await page.clock.setFixedTime(NOW);
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/calendar`);
  const toggle = page.getByRole('button', { name: 'My calendar', exact: true });
  const meeting = page.getByRole('button', { name: /^Planning,/ });
  const appointment = page.getByRole('button', { name: /^Linked appointment,/ });
  for (const view of ['Week', 'Day', 'Month', 'Agenda'] as const) {
    await selectCalendarView(page, view);
    await expect(meeting).toBeVisible();
    await expect(appointment).toHaveCount(0);
    // Wait for the menu to restore focus before moving to the layer control.
    await expect(page.getByRole('button', { name: `Calendar view: ${view}` })).toBeFocused();
    await page.getByRole('button', { name: 'Calendars', exact: true }).click();
    await toggle.press('Enter');
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(meeting).toHaveCount(0);
    await expect(appointment).toBeVisible();
    await page.reload();
    const calendars = page.getByRole('button', { name: 'Calendars', exact: true });
    await expect(calendars).toHaveAccessibleDescription('Some calendar layers are hidden');
    await calendars.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(meeting).toHaveCount(0);
    await expect(appointment).toBeVisible();
    await toggle.click();
    await page.keyboard.press('Escape');
  }
});
