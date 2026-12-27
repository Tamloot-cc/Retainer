import { randomUUID } from 'node:crypto';
import { GOOGLE_CALENDAR_REGISTRATION_ID } from '@retainer/shared';
import { createRecord } from '../src/records/service.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { expect, test } from './accounts-fixtures.js';
import { selectCalendarView } from './helpers.js';

test.use({ withMicrosoft: false, timezoneId: 'UTC', locale: 'en-US' });

const DAY = 86_400_000;

/**
 * Calendar display spec §13: long events in the all-day row (the CityKids
 * case), Month bars, overlap, Busy bands and RSVP, with light and Dark Base
 * screenshots of Week, Day and Month for review. `CALENDAR_SCREENSHOTS` names
 * a folder to keep them in; otherwise they go to the test's output folder.
 */
test('draws long events, Month bars, overlaps, Busy and RSVP in both themes', async ({
  page,
  context,
  browser,
  accounts,
}, testInfo) => {
  const me = { email: 'anna-display@example.test', name: 'Anna Display' };
  const eliProfile = { email: 'eli-display@example.test', name: 'Eli Display' };
  const mayaProfile = { email: 'maya-display@example.test', name: 'Maya Display' };
  const other = await browser.newContext();
  try {
    await accounts.signIn(context, me);
    for (const profile of [eliProfile, mayaProfile]) await accounts.signIn(other, profile);
  } finally {
    await other.close();
  }
  const sql = accounts.owner;
  const organization = await createOrganization(sql, { name: 'Display team' });
  const owner = await setOrganizationMember(sql, {
    organization: organization.id,
    email: me.email,
    role: 'owner',
  });
  const workspace = await createWorkspace(sql, {
    name: 'Display team',
    organization: organization.id,
    template: 'starter',
  });
  const teammates = [];
  for (const profile of [eliProfile, mayaProfile]) {
    await setOrganizationMember(sql, {
      organization: organization.id,
      email: profile.email,
      role: 'member',
    });
    teammates.push(
      await setWorkspaceMember(sql, {
        workspace: workspace.id,
        email: profile.email,
        role: 'editor',
      }),
    );
  }
  const [eli, maya] = teammates;
  if (!eli || !maya) throw new Error('Expected two teammates');
  const actor = { id: owner.userId, type: 'user' as const, name: me.name };
  const installation = randomUUID();
  await sql`insert into extension_installations(id,workspace_id,registration_id,version,release_digest,state,connection_health,granted_actor,granted_scopes,created_by)
    values (${installation},${workspace.id},${GOOGLE_CALENDAR_REGISTRATION_ID},'1.0.0',${'a'.repeat(64)},
      'active','ok','integration','["read","write"]'::jsonb,${sql.json(actor)})`;

  // The week holding today: Sunday 00:00 UTC, then a Wednesday noon clock.
  const now = new Date();
  const sunday = new Date(now);
  sunday.setUTCHours(0, 0, 0, 0);
  sunday.setUTCDate(sunday.getUTCDate() - sunday.getUTCDay());
  const at = (day: number, hour = 0, minute = 0) =>
    new Date(+sunday + day * DAY + (hour * 60 + minute) * 60_000).toISOString();
  const today = new Date(at(3, 12));
  await page.clock.setFixedTime(today);
  const covered = { from: new Date(+now - 45 * DAY), to: new Date(+now + 45 * DAY) };

  type Entry = {
    title: string;
    from: string;
    to: string;
    allDay?: boolean;
    response?: 'accepted' | 'tentative' | 'needs_action';
  };
  async function seedCalendar(
    member: string,
    profile: { email: string; name: string },
    entries: Entry[],
    busy: { from: string; to: string }[] = [],
  ) {
    const account = randomUUID();
    const connection = randomUUID();
    const calendar = randomUUID();
    await sql`insert into source_accounts(id,workspace_id,registration_id,provider,namespace,identity)
      values (${account},${workspace.id},${GOOGLE_CALENDAR_REGISTRATION_ID},'google-calendar',${account},${account})`;
    await sql`insert into extension_connections(id,workspace_id,installation_id,owner,owner_id,state,source_account_id)
      values (${connection},${workspace.id},${installation},${sql.json({ type: 'user', id: member, name: profile.name })},
        ${member},'active',${account})`;
    await sql`insert into calendars(id,workspace_id,kind,owner_id,owner_email,name,time_zone,installation_id,
      connection_id,source_account_id,sync_interval,synced_at,covered_from,covered_to,state)
      values (${calendar},${workspace.id},'member',${member},${profile.email},${profile.name},'UTC',${installation},
        ${connection},${account},300,${now},${covered.from},${covered.to},'active')`;
    for (const entry of entries) {
      const record = await createRecord(
        sql,
        { workspaceId: workspace.id, actor, scopes: ['admin'] },
        'calendarEntry',
        {
          title: entry.title,
          startsAt: entry.from,
          endsAt: entry.to,
          ...(entry.allDay ? { allDay: true, timeZone: 'UTC' } : {}),
        },
      );
      await sql`insert into calendar_entry_calendars(workspace_id,calendar_id,record_id,response)
        values (${workspace.id},${calendar},${record.id},${entry.response ?? null})`;
    }
    for (const [index, block] of busy.entries())
      await sql`insert into calendar_busy(workspace_id,calendar_id,source_item_id,starts_at,ends_at)
        values (${workspace.id},${calendar},${`private-${index}`},${block.from},${block.to})`;
  }

  await seedCalendar(
    owner.userId,
    me,
    [
      // CityKids: a two-day event stored as timed, 00:00 Monday to 00:00 Wednesday.
      { title: 'CityKids', from: at(1), to: at(3) },
      { title: 'Quarterly planning', from: at(1), to: at(2), allDay: true },
      { title: 'Office day', from: at(1), to: at(2), allDay: true },
      { title: 'Team offsite', from: at(4), to: at(9), allDay: true },
      { title: 'Flight to Tokyo', from: at(5, 22), to: at(7, 2) },
      { title: 'Design review', from: at(2, 14), to: at(2, 15) },
      { title: 'Standup sync', from: at(2, 14), to: at(2, 14, 30) },
      { title: 'Hiring chat', from: at(2, 14, 15), to: at(2, 15) },
      { title: 'Vendor call', from: at(2, 14, 30), to: at(2, 15, 30) },
      { title: 'Board prep', from: at(3, 10), to: at(3, 11), response: 'needs_action' },
      { title: 'Offsite planning', from: at(3, 13), to: at(3, 14), response: 'tentative' },
      { title: 'Customer call', from: at(3, 15), to: at(3, 16), response: 'accepted' },
      { title: 'Roadmap workshop with the whole team', from: at(4, 9), to: at(4, 12) },
      { title: 'Coffee', from: at(4, 13), to: at(4, 13, 20) },
      { title: 'Late call', from: at(4, 22), to: at(5, 1) },
    ],
    [{ from: at(5, 13), to: at(5, 18) }],
  );
  await seedCalendar(
    eli.userId,
    eliProfile,
    [
      { title: 'Partner review', from: at(3, 10, 30), to: at(3, 11, 30) },
      { title: 'Eli 1:1', from: at(4, 15), to: at(4, 15, 30), response: 'tentative' },
      { title: 'Investor update', from: at(1, 9), to: at(1, 10), response: 'needs_action' },
    ],
    [{ from: at(2), to: at(5) }],
  );
  // A quieter week in the same month, so Month shows rows under its bars.
  // Month is opened from Tuesday, so the quiet week must be in Tuesday's month.
  const quiet = new Date(at(7)).getUTCMonth() === new Date(at(2)).getUTCMonth() ? 7 : -7;
  await seedCalendar(maya.userId, mayaProfile, [
    { title: 'Sprint planning', from: at(quiet + 1, 10), to: at(quiet + 1, 11) },
    {
      title: 'Design crit',
      from: at(quiet + 2, 11),
      to: at(quiet + 2, 12),
      response: 'needs_action',
    },
    {
      title: 'Lunch and learn',
      from: at(quiet + 3, 12),
      to: at(quiet + 3, 13),
      response: 'tentative',
    },
    { title: 'Hiring loop', from: at(quiet + 3, 9), to: at(quiet + 3, 10) },
    { title: 'Conference', from: at(quiet + 3), to: at(quiet + 5), allDay: true },
    { title: 'Pipeline review', from: at(3, 13, 30), to: at(3, 14, 30) },
    { title: 'Hiring sync', from: at(5, 9), to: at(5, 10) },
    { title: 'Launch week', from: at(-2), to: at(2), allDay: true },
  ]);

  const shots = process.env.CALENDAR_SCREENSHOTS;
  const shot = async (name: string) => {
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await expect(page.locator('html')).toHaveClass(scheme === 'dark' ? /dark/ : /^(?!.*dark)/);
      const path = shots
        ? `${shots}/${name}-${scheme}.png`
        : testInfo.outputPath(`${name}-${scheme}.png`);
      await page.screenshot({ path, animations: 'disabled' });
    }
    await page.emulateMedia({ colorScheme: 'light' });
  };

  await page.goto(`${accounts.url}/app/w/${workspace.slug}/calendar`);
  const allDay = page.getByRole('region', { name: 'All-day meetings' });
  // The CityKids case: one bar in the all-day row, nothing in the hours.
  await expect(allDay.getByRole('button', { name: /^CityKids,/ })).toHaveCount(1);
  await expect(page.getByRole('button', { name: /^CityKids,/ })).toHaveCount(1);
  // The all-day row is pinned under the day headers: the grid opens scrolled
  // to 8:00, past where the row would sit if it scrolled with the hours.
  const grid = page.getByRole('region', { name: /–/ });
  const opening = await grid.evaluate((el) => el.scrollTop);
  expect(opening).toBeGreaterThan(0);
  await expect(allDay).toBeInViewport();
  await page.getByRole('button', { name: 'Calendars', exact: true }).click();
  for (const member of [eli, maya])
    await page.getByLabel('Add teammate calendar').selectOption(member.userId);
  await expect(page.getByRole('button', { name: /^Partner review,/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Pipeline review,/ })).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('calendar-controls.png'),
    animations: 'disabled',
  });
  await page.keyboard.press('Escape');

  // Two lanes, then "+N more"; it toggles to every lane and back.
  const more = allDay.getByRole('button', { name: /^Show \d+ more all-day events?$/ });
  await expect(more).toBeVisible();
  await expect(allDay.getByRole('button', { name: /^Office day,/ })).toHaveCount(0);
  await more.click();
  await expect(allDay.getByRole('button', { name: /^Office day,/ })).toBeVisible();
  // Expanded, the row has no height limit, so it scrolls with the hours
  // instead of covering them: expanding scrolls to the top to show it.
  expect(await grid.evaluate((el) => el.scrollTop)).toBe(0);
  await grid.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(allDay).not.toBeInViewport();
  await grid.evaluate((el, top) => {
    el.scrollTop = top;
  }, opening);
  await allDay.getByRole('button', { name: 'Show less' }).click();
  await expect(allDay.getByRole('button', { name: /^Office day,/ })).toHaveCount(0);
  // The row goes back to two lanes when the visible dates change, even on return.
  await more.click();
  await page.getByRole('button', { name: 'Next week' }).click();
  await page.getByRole('button', { name: 'Previous week' }).click();
  await expect(more).toBeVisible();
  await expect(allDay.getByRole('button', { name: /^Office day,/ })).toHaveCount(0);

  // A multi-day all-day bar names its dates, with the years when they differ.
  await expect(
    allDay.getByRole('button', {
      name: /^Team offsite, All day, \w+ \d+(, \d{4})?\s–\s(\w+ )?\d+(, \d{4})?, Anna Display$/,
    }),
  ).toBeVisible();
  // A long Busy block is a neutral bar; a short one is a band named in full.
  await expect(
    allDay.getByText(/^Busy, .* from Eli Display\. Only the time is shared\.$/),
  ).toHaveCount(1);
  await expect(page.getByText(/^Busy, 1:00.*6:00\sPM, from Anna Display\./)).toHaveCount(1);

  // RSVP: named, and drawn as an outline or stripes.
  const board = page.getByRole('button', { name: /^Board prep, .*, No response$/ });
  await expect(board).toHaveAttribute('data-response', 'needs_action');
  const offsite = page.getByRole('button', { name: /^Offsite planning, .*, Tentative$/ });
  await expect(offsite).toHaveAttribute('data-response', 'tentative');
  const customer = page.getByRole('button', { name: /^Customer call, [^,]*, Anna Display$/ });
  await expect(customer).not.toHaveAttribute('data-response');

  // Four meetings at once in Week: two or three columns, then "+N".
  await expect(
    page.getByRole('button', { name: /^Show \d more meetings? from 2:\d\d\sPM$/ }),
  ).toBeVisible();
  // A tall card shows its time range under the title.
  await expect(
    page.getByRole('button', { name: /^Roadmap workshop/ }).getByText(/9:00\sAM\s–\s12:00\sPM/),
  ).toBeVisible();
  await shot('week');

  // The week header opens Day view.
  await page.getByRole('button', { name: /^Open Monday, / }).click();
  await expect(page.getByRole('button', { name: 'Calendar view: Day' })).toBeVisible();
  await expect(allDay.getByRole('button', { name: /^CityKids,/ })).toBeVisible();
  await page.getByRole('button', { name: 'Next day' }).click();
  // Day view fits all four overlapping meetings.
  for (const title of ['Design review', 'Standup sync', 'Hiring chat', 'Vendor call'])
    await expect(page.getByRole('button', { name: new RegExp(`^${title},`) })).toBeVisible();
  await shot('day');

  await selectCalendarView(page, 'Month');
  const month = page.getByRole('region', { name: /\d{4}$/ });
  // The CityKids case in Month: one bar, not a block on each day.
  await expect(month.getByRole('button', { name: /^CityKids,/ })).toHaveCount(1);
  await expect(month.getByRole('button', { name: /^Sprint planning,/ })).toBeVisible();
  await expect(month.getByRole('button', { name: /^Conference,/ })).toHaveCount(1);
  await shot('month');
  // At phone width the bars and "N more" still fit their days.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(month.getByRole('button', { name: /^CityKids,/ })).toBeVisible();
  await shot('month-phone');
  await page.setViewportSize({ width: 1440, height: 1000 });
  // The day number opens Day view on that date.
  const wednesday = new Date(today).toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
  await month.getByRole('button', { name: `Open ${wednesday}` }).click();
  await expect(page.getByRole('button', { name: 'Calendar view: Day' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Board prep,/ })).toBeVisible();
});
