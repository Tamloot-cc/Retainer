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
import { isolatedName } from './localization-helpers.js';

test.use({ withMicrosoft: false, timezoneId: 'UTC', locale: 'en-US' });

test('shows shared meetings, private busy time and stale teammate calendars', async ({
  page,
  context,
  browser,
  accounts,
}) => {
  const me = { email: 'anna-calendar@example.test', name: 'Anna Calendar' };
  const teammate = {
    sub: 'eli-calendar',
    email: 'eli-calendar@example.test',
    name: 'Eli Calendar',
  };
  const mayaProfile = { email: 'maya-calendar@example.test', name: 'Maya Calendar' };
  const samProfile = { email: 'sam-calendar@example.test', name: 'Sam Calendar' };
  const teammates = [teammate, mayaProfile, samProfile];
  const other = await browser.newContext();
  try {
    await accounts.signIn(context, me);
    for (const profile of teammates) await accounts.signIn(other, profile);
  } finally {
    await other.close();
  }
  const sql = accounts.owner;
  const organization = await createOrganization(sql, { name: 'Calendars team' });
  const owner = await setOrganizationMember(sql, {
    organization: organization.id,
    email: me.email,
    role: 'owner',
  });
  const workspace = await createWorkspace(sql, {
    name: 'Calendars team',
    organization: organization.id,
    template: 'starter',
  });
  const guests = [];
  for (const profile of teammates) {
    await setOrganizationMember(sql, {
      organization: organization.id,
      email: profile.email,
      role: 'member',
    });
    guests.push(
      await setWorkspaceMember(sql, {
        workspace: workspace.id,
        email: profile.email,
        role: 'editor',
      }),
    );
  }
  const [guest, maya, sam] = guests;
  if (!guest || !maya || !sam) throw new Error('Expected three teammates');
  const actor = { id: owner.userId, type: 'user' as const, name: me.name };
  const installation = randomUUID();
  await sql`insert into extension_installations(id,workspace_id,registration_id,version,release_digest,state,connection_health,granted_actor,granted_scopes,created_by)
    values (${installation},${workspace.id},${GOOGLE_CALENDAR_REGISTRATION_ID},'1.0.0',${'a'.repeat(64)},
      'active','ok','integration','["read","write"]'::jsonb,${sql.json(actor)})`;
  const now = new Date();
  const today = new Date(now);
  // Keep the selected week the same when the browser switches time zones.
  today.setUTCHours(12, 0, 0, 0);
  await page.clock.setFixedTime(today);
  const hours = (hour: number) => {
    const date = new Date(today);
    date.setUTCHours(hour, 0, 0, 0);
    return date.toISOString();
  };
  const coveredFrom = new Date(+today - 45 * 86400_000);
  const coveredTo = new Date(+today + 45 * 86400_000);
  const nextSunday = new Date(today);
  nextSunday.setUTCHours(0, 0, 0, 0);
  nextSunday.setUTCDate(nextSunday.getUTCDate() + 7 - nextSunday.getUTCDay());
  const teammateZone = 'Asia/Jerusalem';
  const newGuest = 'first-visit@example.test';
  const joinUrl = 'https://meet.google.com/first-visit';
  const seed = { hour: 14, stale: false, busyDay: false, allDay: false };
  for (const item of [
    { ...seed, member: owner.userId, profile: me, title: 'Customer kickoff', allDay: true },
    {
      ...seed,
      member: guest.userId,
      profile: teammate,
      title: 'Partner review',
      hour: 16,
      stale: true,
    },
    { ...seed, member: maya.userId, profile: mayaProfile, title: 'Team handoff', busyDay: true },
    { ...seed, member: sam.userId, profile: samProfile, title: 'Pipeline review', busyDay: true },
  ]) {
    const account = randomUUID();
    const connection = randomUUID();
    const calendar = randomUUID();
    await sql`insert into source_accounts(id,workspace_id,registration_id,provider,namespace,identity)
      values (${account},${workspace.id},${GOOGLE_CALENDAR_REGISTRATION_ID},'google-calendar',${account},${account})`;
    await sql`insert into extension_connections(id,workspace_id,installation_id,owner,owner_id,state,source_account_id)
      values (${connection},${workspace.id},${installation},${sql.json({ type: 'user', id: item.member, name: item.profile.name })},
        ${item.member},'active',${account})`;
    await sql`insert into calendars(id,workspace_id,kind,owner_id,owner_email,name,time_zone,installation_id,
      connection_id,source_account_id,sync_interval,synced_at,covered_from,covered_to,state)
      values (${calendar},${workspace.id},'member',${item.member},${item.profile.email},${item.stale ? item.profile.email : item.profile.name},${item.stale ? teammateZone : 'UTC'},${installation},
        ${connection},${account},300,${new Date(+now - (item.stale ? 60 * 60_000 : 0))},
        ${coveredFrom},${coveredTo},'active')`;
    const entry = await createRecord(
      sql,
      { workspaceId: workspace.id, actor, scopes: ['admin'] },
      'calendarEntry',
      {
        title: item.title,
        startsAt: hours(item.hour),
        endsAt: hours(item.hour + 1),
        ...(item.allDay && { conferenceLink: joinUrl }),
      },
    );
    await sql`insert into calendar_entry_calendars(workspace_id,calendar_id,record_id)
      values (${workspace.id},${calendar},${entry.id})`;
    if (item.allDay)
      await sql`insert into event_links (workspace_id,event_id,position,handle,role,unmatched_reason,link)
        values (${workspace.id},${entry.id},0,${newGuest},'guest','no_match','participant')`;
    if (item.busyDay) {
      await Promise.all(
        Array.from({ length: 12 }, async (_, offset) => {
          const from = new Date(Date.parse(hours(9)) + offset * 1_800_000);
          const to = new Date(+from + 45 * 60_000);
          const seeded = await createRecord(
            sql,
            { workspaceId: workspace.id, actor, scopes: ['admin'] },
            'calendarEntry',
            {
              title: `${item.profile.name} meeting ${offset + 1}`,
              startsAt: from.toISOString(),
              endsAt: to.toISOString(),
            },
          );
          await sql`insert into calendar_entry_calendars(workspace_id,calendar_id,record_id)
            values (${workspace.id},${calendar},${seeded.id})`;
        }),
      );
    }
    if (item.allDay) {
      for (const title of ['Quarterly planning', 'Office day']) {
        const allDay = await createRecord(
          sql,
          { workspaceId: workspace.id, actor, scopes: ['admin'] },
          'calendarEntry',
          { title, allDay: true, timeZone: 'UTC', startsAt: hours(0), endsAt: hours(24) },
        );
        await sql`insert into calendar_entry_calendars(workspace_id,calendar_id,record_id)
          values (${workspace.id},${calendar},${allDay.id})`;
      }
      await sql`insert into calendar_busy(workspace_id,calendar_id,source_item_id,starts_at,ends_at)
        values (${workspace.id},${calendar},'private-event',${hours(12)},${hours(13)})`;
    }
  }
  await page.goto(`${accounts.url}/app/w/${workspace.slug}/calendar`);
  await expect(page.getByText('Busy', { exact: true })).toBeVisible();
  await expect(page.getByText(/Last synced/)).toHaveCount(0);
  await expect(page.getByText(/Availability incomplete for/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Quarterly planning, All day/ })).toBeVisible();
  const midnightLabels = page.getByText('12 AM', { exact: true });
  await expect(midnightLabels).toHaveCount(1);
  const grid = page.getByRole('region', { name: /–/ });
  expect(await grid.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await expect(page.getByRole('button', { name: /Customer kickoff/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Partner review/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Calendars', exact: true }).click();
  for (const member of [maya, sam]) {
    await page.getByLabel('Add teammate calendar').selectOption(member.userId);
  }
  const isNextTeamWeek = (request: import('@playwright/test').Request) => {
    if (!request.url().endsWith('/v1/calendar/query')) return false;
    const body = request.postDataJSON() as { from: string; members?: string[] };
    return (
      body.from === nextSunday.toISOString() &&
      [guest, maya, sam].every((member) => body.members?.includes(member.userId))
    );
  };
  await expect(page.getByRole('button', { name: 'Sam Calendar', exact: true })).toBeVisible();
  const nextWeek = page.waitForResponse((response) => isNextTeamWeek(response.request()));
  // Keep the current response pending to exercise the panel while the query changes.
  let entered!: () => void;
  let resume!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const delayed = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const delayGuest = async (route: import('@playwright/test').Route) => {
    const body = route.request().postDataJSON() as { from: string; members?: string[] };
    if (
      body.from === new Date(+nextSunday - 7 * 86400_000).toISOString() &&
      body.members?.includes(guest.userId)
    ) {
      entered();
      await delayed;
    }
    await route.continue();
  };
  await page.route('**/v1/calendar/query', delayGuest);
  try {
    await page.getByLabel('Add teammate calendar').selectOption(guest.userId);
    await started;
    await expect(page.getByRole('button', { name: 'My calendar', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sam Calendar', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /Customer kickoff/ })).toHaveCount(0);
  } finally {
    resume();
  }
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: /Partner review/ })).toBeVisible();
  // The next week loads ahead through the same route, so let it finish before the route goes.
  const prefetched = await nextWeek;
  expect(prefetched.ok()).toBe(true);
  await prefetched.finished();
  await page.unroute('**/v1/calendar/query', delayGuest);
  // Two teammates' busy days overlap more meetings than a Week column fits:
  // the rest collapse into a "+N" that lists them.
  const overflow = page.getByRole('button', { name: /^Show \d+ more meetings from / });
  await expect(overflow).toHaveCount(1);
  await overflow.click();
  for (const title of [/Team handoff/, /Pipeline review/])
    await expect(page.getByRole('button', { name: title }).first()).toBeVisible();
  await page.keyboard.press('Escape');
  const warning = page.getByRole('status').filter({ hasText: /Calendar needs to sync/ });
  await expect(warning).toContainText('Eli Calendar ·');
  await expect(warning).toContainText(/Availability incomplete for \u2068Eli Calendar\u2069/);
  await page.getByRole('button', { name: 'Calendars', exact: true }).click();
  const eliLayer = page.getByRole('button', { name: 'Eli Calendar', exact: true });
  await expect(eliLayer).toHaveAttribute('aria-pressed', 'true');
  await eliLayer.click();
  await expect(eliLayer).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByRole('button', { name: /Partner review/ })).toHaveCount(0);
  await expect(page.getByText(/Availability incomplete for/)).toBeVisible();
  await eliLayer.click();
  await expect(page.getByRole('button', { name: /Partner review/ })).toBeVisible();
  await page.keyboard.press('Escape');
  const kickoff = page.getByRole('button', { name: /Customer kickoff/ });
  await kickoff.focus();
  const scrollTop = await grid.evaluate((element) => element.scrollTop);
  // Enter opens the meeting's card with focus on Open; Enter again opens the record.
  await kickoff.press('Enter');
  await expect(
    page.getByRole('dialog', { name: 'Customer kickoff' }).getByRole('link', { name: 'Join' }),
  ).toHaveAttribute('href', joinUrl);
  await page.keyboard.press('Enter');
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByRole('heading', { name: 'Customer kickoff' })).toBeVisible();
  await expect(sheet.getByText(newGuest, { exact: true })).toBeVisible();
  await expect(sheet.getByRole('link', { name: 'Join meeting' })).toHaveAttribute('href', joinUrl);
  await expect(sheet.getByRole('button', { name: 'Comments', exact: true })).toBeVisible();
  await expect(
    sheet.getByRole('button', { name: `Edit ${isolatedName('Title')}`, exact: true }),
  ).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(kickoff).toBeFocused();
  expect(await grid.evaluate((element) => element.scrollTop)).toBe(scrollTop);
  let repeatRequests = 0;
  page.on('request', (request) => {
    if (isNextTeamWeek(request)) repeatRequests += 1;
  });
  await page.getByRole('button', { name: 'Next week' }).click();
  await expect(kickoff).toHaveCount(0);
  await expect(grid).toBeVisible();
  expect(repeatRequests).toBe(0);
  await page.getByRole('button', { name: 'Previous week' }).click();
  await expect(kickoff).toBeVisible();

  await selectCalendarView(page, 'Agenda');
  const agenda = page.getByRole('region', { name: 'Agenda' });
  await expect(agenda.getByRole('button', { name: /Customer kickoff/ })).toBeVisible();
  await expect(agenda.getByText('Busy', { exact: true })).toHaveCount(1);
  await expect(agenda.getByText('Anna Calendar', { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Calendars', exact: true }).click();
  const zone = page.getByRole('combobox', { name: 'Calendar time zone' });
  const partner = agenda.getByRole('button', { name: /Partner review/ });
  const utcLabel = await partner.getAttribute('aria-label');
  await zone.selectOption(teammateZone);
  await expect(partner).not.toHaveAttribute('aria-label', utcLabel ?? '');
  await page.keyboard.press('Escape');
  await expect(page.getByText(teammateZone, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Calendars', exact: true }).click();
  await zone.selectOption('UTC');
  await expect(partner).toHaveAttribute('aria-label', utcLabel ?? '');

  await page.getByRole('button', { name: 'Remove Maya Calendar calendar' }).click();
  await page.getByRole('button', { name: 'Remove Sam Calendar calendar' }).click();
  await page.keyboard.press('Escape');
  await selectCalendarView(page, 'Month');
  const more = page.getByRole('button', { name: '2 more', exact: true });
  await more.click();
  await page.getByRole('button', { name: /Customer kickoff/ }).click();
  await expect(sheet.getByRole('heading', { name: 'Customer kickoff' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();

  const teammateContext = await browser.newContext();
  try {
    await accounts.signIn(teammateContext, teammate);
    const teammatePage = await teammateContext.newPage();
    await teammatePage.clock.setFixedTime(today);
    await teammatePage.goto(`${accounts.url}/app/w/${workspace.slug}/calendar`);
    await teammatePage.getByRole('button', { name: 'Calendars', exact: true }).click();
    await teammatePage.getByLabel('Add teammate calendar').selectOption(owner.userId);
    await teammatePage.keyboard.press('Escape');
    await teammatePage.getByRole('button', { name: /Customer kickoff/ }).click();
    await teammatePage.getByRole('button', { name: 'Open', exact: true }).click();
    const shared = teammatePage.getByRole('dialog');
    await expect(shared.getByText(newGuest, { exact: true })).toBeVisible();
    await expect(shared.getByRole('link', { name: 'Join meeting' })).toHaveAttribute(
      'href',
      joinUrl,
    );
  } finally {
    await teammateContext.close();
  }
});
