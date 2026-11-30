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

test.use({ withMicrosoft: false, timezoneId: 'UTC', locale: 'en-US' });

test('shows shared meetings, private busy time and stale teammate calendars', async ({
  page,
  context,
  browser,
  accounts,
}) => {
  const me = { email: 'anna-calendar@example.test', name: 'Anna Calendar' };
  const teammate = { email: 'eli-calendar@example.test', name: 'Eli Calendar' };
  const other = await browser.newContext();
  try {
    await accounts.signIn(context, me);
    await accounts.signIn(other, teammate);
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
  await setOrganizationMember(sql, {
    organization: organization.id,
    email: teammate.email,
    role: 'member',
  });
  const guest = await setWorkspaceMember(sql, {
    workspace: workspace.id,
    email: teammate.email,
    role: 'editor',
  });
  const actor = { id: owner.userId, type: 'user' as const, name: me.name };
  const installation = randomUUID();
  await sql`insert into extension_installations(id,workspace_id,registration_id,version,release_digest,state,connection_health,granted_actor,granted_scopes,created_by)
    values (${installation},${workspace.id},${GOOGLE_CALENDAR_REGISTRATION_ID},'1.0.0',${'a'.repeat(64)},
      'active','ok','integration','["read","write"]'::jsonb,${sql.json(actor)})`;
  const hours = (hour: number) => {
    const date = new Date();
    date.setUTCHours(hour, 0, 0, 0);
    return date.toISOString();
  };
  const today = new Date();
  const coveredFrom = new Date(+today - 45 * 86400_000);
  const coveredTo = new Date(+today + 45 * 86400_000);
  for (const item of [
    { member: owner.userId, profile: me, title: 'Customer kickoff', hour: 14, stale: false },
    { member: guest.userId, profile: teammate, title: 'Partner review', hour: 16, stale: true },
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
      values (${calendar},${workspace.id},'member',${item.member},${item.profile.email},${item.profile.name},'UTC',${installation},
        ${connection},${account},300,${new Date(+today - (item.stale ? 60 * 60_000 : 0))},
        ${coveredFrom},${coveredTo},'active')`;
    const entry = await createRecord(
      sql,
      { workspaceId: workspace.id, actor, scopes: ['admin'] },
      'calendarEntry',
      {
        title: item.title,
        startsAt: hours(item.hour),
        endsAt: hours(item.hour + 1),
      },
    );
    await sql`insert into calendar_entry_calendars(workspace_id,calendar_id,record_id)
      values (${workspace.id},${calendar},${entry.id})`;
    if (!item.stale) {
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
  await expect(page.getByRole('button', { name: /Quarterly planning, All day/ })).toBeVisible();
  const midnightLabels = page.getByText('12 AM', { exact: true });
  await expect(midnightLabels).toHaveCount(7);
  const rows = await midnightLabels.evaluateAll((labels) =>
    labels.map((label) => label.getBoundingClientRect().top),
  );
  expect(new Set(rows).size).toBe(1);
  await expect(page.getByRole('button', { name: /Customer kickoff/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Partner review/ })).toHaveCount(0);
  await page.getByLabel('Add teammate calendar').selectOption(guest.userId);
  await expect(page.getByRole('button', { name: /Partner review/ })).toBeVisible();
  await expect(page.getByText(/Calendar needs to sync/)).toBeVisible();
  await page.getByRole('button', { name: /Customer kickoff/ }).click();
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByRole('heading', { name: 'Customer kickoff' })).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Comments', exact: true })).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Edit Title', exact: true })).toHaveCount(0);
});
