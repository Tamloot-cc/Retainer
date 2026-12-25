import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { GOOGLE_CALENDAR_REGISTRATION_ID } from '@retainer/shared';
import { createApiKey } from '../src/auth/keys.js';
import { createRecord } from '../src/records/service.js';
import { createOrganization, setOrganizationMember } from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { expect, test } from './accounts-fixtures.js';
import { refreshVisiblePage } from './helpers.js';

test.use({ withMicrosoft: false, timezoneId: 'UTC', locale: 'en-US', initialView: null });

test('the clinic Home shows genuine calendar entries and decisions, with scoped settings and mobile navigation', async ({
  page,
  context,
  browser,
  accounts: a,
}) => {
  const profile = { email: 'dana-clinic@example.test', name: 'Dana Cohen' };
  await a.signIn(context, profile);
  const sql = a.owner;
  const organization = await createOrganization(sql, { name: 'Demo clinics' });
  const member = await setOrganizationMember(sql, {
    organization: organization.id,
    email: profile.email,
    role: 'owner',
  });
  const clinic = await createWorkspace(sql, {
    name: 'Clinic Demo',
    organization: organization.id,
    template: 'clinic',
  });
  const other = await createWorkspace(sql, {
    name: 'Studio Demo',
    organization: organization.id,
    template: 'sales',
  });
  const actor = { id: member.userId, type: 'user' as const, name: profile.name };
  const caller = { workspaceId: clinic.id, actor, scopes: ['admin' as const] };
  const patient = await createRecord(sql, caller, 'patient', {
    name: 'Shiri Cohen',
    phones: '+972501234567',
  });
  const agent = (
    await createApiKey(sql, {
      workspace: clinic.id,
      name: 'Clinic assistant',
      actor: { type: 'agent', id: 'assistant' },
      scopes: ['read', 'write'],
    })
  ).key;
  const now = new Date();
  const today = new Date(now);
  today.setUTCDate(today.getUTCDate() + 1);
  today.setUTCHours(9, 0, 0, 0);
  await page.clock.setFixedTime(today);
  const source = await page.request.post(`${a.url}/v1/events`, {
    headers: { Authorization: `Bearer ${agent}` },
    data: {
      type: 'conversation',
      channel: 'whatsapp',
      title: 'Shiri sent a new phone number',
      occurredAt: new Date(+now + 1000).toISOString(),
      about: [patient.id],
    },
  });
  expect(source.ok()).toBeTruthy();
  const sourceId = (await source.json()).id;
  const suggestion = await page.request.patch(`${a.url}/v1/records/${patient.id}`, {
    headers: { Authorization: `Bearer ${agent}` },
    data: { values: { phones: '+972529876543' }, source: sourceId },
  });
  expect(suggestion.ok(), await suggestion.text()).toBeTruthy();
  const installation = randomUUID();
  const account = randomUUID();
  const connection = randomUUID();
  const calendar = randomUUID();
  await sql`insert into extension_installations(id,workspace_id,registration_id,version,release_digest,state,connection_health,granted_actor,granted_scopes,created_by)
    values (${installation},${clinic.id},${GOOGLE_CALENDAR_REGISTRATION_ID},'1.0.0',${'a'.repeat(64)},
      'active','ok','integration','["read","write"]'::jsonb,${sql.json(actor)})`;
  await sql`insert into source_accounts(id,workspace_id,registration_id,provider,namespace,identity)
    values (${account},${clinic.id},${GOOGLE_CALENDAR_REGISTRATION_ID},'google-calendar',${account},${account})`;
  await sql`insert into extension_connections(id,workspace_id,installation_id,owner,owner_id,state,source_account_id)
    values (${connection},${clinic.id},${installation},${sql.json(actor)},${member.userId},'active',${account})`;
  await sql`insert into calendars(id,workspace_id,kind,owner_id,owner_email,name,time_zone,installation_id,
    connection_id,source_account_id,sync_interval,synced_at,covered_from,covered_to,state)
    values (${calendar},${clinic.id},'member',${member.userId},${profile.email},'Clinic schedule','UTC',${installation},
      ${connection},${account},300,${now},${new Date(+today - 86400000)},${new Date(+today + 2 * 86400000)},'active')`;
  for (const [hour, title] of [
    [10, 'Consultation · Shiri Cohen'],
    [11, 'Follow-up · נועה לוי'],
  ] as const) {
    const start = new Date(today);
    start.setUTCHours(hour);
    const record = await createRecord(sql, caller, 'calendarEntry', {
      title,
      startsAt: start.toISOString(),
      endsAt: new Date(+start + 30 * 60000).toISOString(),
    });
    await sql`insert into calendar_entry_calendars(workspace_id,calendar_id,record_id) values (${clinic.id},${calendar},${record.id})`;
    if (hour === 10)
      await sql`insert into event_links (workspace_id,event_id,position,record_id,link)
        values (${clinic.id},${record.id},0,${patient.id},'about')`;
  }

  await page.goto(`${a.url}/app/w/${clinic.slug}/`);
  await expect(page.getByRole('heading', { name: /Needs you · 1/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /Consultation · Shiri Cohen/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /Follow-up · נועה לוי/ })).toBeVisible();
  const screenshots = process.env.SIMPLE_HOME_SCREENSHOTS;
  if (screenshots) {
    await mkdir(screenshots, { recursive: true });
    await page.screenshot({ path: join(screenshots, 'home-desktop.png') });
  }
  await page.getByRole('link', { name: /Consultation · Shiri Cohen/ }).click();
  const patientLink = page
    .getByRole('list', { name: 'About' })
    .getByRole('link', { name: 'Shiri Cohen', exact: true });
  await expect(patientLink).toHaveAttribute('href', `/app/w/${clinic.slug}/r/${patient.id}`);
  if (screenshots)
    await page.screenshot({ path: join(screenshots, 'calendar-linked-patient.png') });
  await patientLink.click();
  await expect(page.getByRole('heading', { name: 'Shiri Cohen', exact: true })).toBeVisible();
  await page.goBack();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Today' })).toBeVisible();
  await sql`update calendars set synced_at=now()-interval '1 day' where id=${calendar}`;
  await refreshVisiblePage(page);
  await expect(
    page.getByText("Today's schedule may be incomplete or out of date.", { exact: false }),
  ).toBeVisible();
  await sql`update calendars set synced_at=now() where id=${calendar}`;
  await refreshVisiblePage(page);
  await expect(
    page.getByText("Today's schedule may be incomplete or out of date.", { exact: false }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('link', { name: 'Settings' })
    .click();
  const tabs = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(tabs.getByRole('button', { name: 'Schema' })).toHaveCount(0);
  await tabs.getByRole('button', { name: 'Connections' }).click();
  await expect(page.getByRole('heading', { name: 'Connected apps' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'API keys' })).toHaveCount(0);
  await expect(page.getByText('No connected apps yet', { exact: true })).toBeVisible();
  if (screenshots) await page.screenshot({ path: join(screenshots, 'settings.png') });
  await page.goto(`${a.url}/app/w/${clinic.slug}/schema`);
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Account: / })).toContainText('Simple view');
  await page.goto(`${a.url}/app/w/${clinic.slug}/`);
  // Returning at the next local day replaces yesterday's preview even while
  // the page remains open.
  await expect(page.getByRole('link', { name: /Consultation · Shiri Cohen/ })).toBeVisible();
  await page.clock.setFixedTime(new Date(+today + 86400000));
  await page.evaluate("window.dispatchEvent(new Event('focus'))");
  await expect(page.getByRole('link', { name: /Consultation · Shiri Cohen/ })).toHaveCount(0);
  await page.clock.setFixedTime(today);
  await page.evaluate("window.dispatchEvent(new Event('focus'))");
  await expect(page.getByRole('link', { name: /Consultation · Shiri Cohen/ })).toBeVisible();

  const phone = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    timezoneId: 'UTC',
    locale: 'en-US',
    storageState: await context.storageState(),
  });
  try {
    const mobile = await phone.newPage();
    await mobile.clock.setFixedTime(today);
    await mobile.goto(`${a.url}/app/w/${clinic.slug}/`);
    await expect(mobile.getByRole('button', { name: 'Update number' })).toBeVisible();
    await expect(mobile.getByRole('link', { name: /Consultation · Shiri Cohen/ })).toBeVisible();
    if (screenshots) await mobile.screenshot({ path: join(screenshots, 'home-mobile.png') });
    await mobile.getByRole('button', { name: 'Open navigation' }).click();
    const accountMenu = mobile.getByRole('button', { name: /^Account: / });
    await accountMenu.click();
    for (const level of ['Simple', 'Standard', 'Developer', 'Agent']) {
      const bounds = await mobile
        .getByRole('menuitemradio', { name: level, exact: true })
        .boundingBox();
      expect(bounds?.height).toBeGreaterThanOrEqual(44);
    }
    if (screenshots) await mobile.screenshot({ path: join(screenshots, 'view-mobile.png') });
    await mobile.getByRole('menuitemradio', { name: 'Standard', exact: true }).click();
    await mobile.goto(`${a.url}/app/w/${other.slug}/`);
    await expect(mobile.getByRole('heading', { name: 'Needs you' })).toBeVisible();
    await mobile.goto(`${a.url}/app/w/${clinic.slug}/`);
    await mobile.getByRole('button', { name: 'Open navigation' }).click();
    await accountMenu.click();
    await expect(
      mobile.getByRole('menuitemradio', { name: 'Standard', exact: true }),
    ).toBeChecked();
  } finally {
    await phone.close();
  }
});

test('a refused View preference survives the account page for this visit', async ({
  page,
  context,
  accounts: a,
}) => {
  const profile = { email: 'shared-device@example.test', name: 'Shared device' };
  await a.signIn(context, profile);
  const organization = await createOrganization(a.owner, { name: 'Shared device' });
  await setOrganizationMember(a.owner, {
    organization: organization.id,
    email: profile.email,
    role: 'owner',
  });
  const workspace = await createWorkspace(a.owner, {
    name: 'Shared device',
    organization: organization.id,
    template: 'starter',
  });
  await page.addInitScript(() => {
    const get = Storage.prototype.getItem;
    const set = Storage.prototype.setItem;
    Storage.prototype.getItem = function (key) {
      if (key.startsWith('retainer:view-level:')) throw new DOMException('Denied', 'SecurityError');
      return get.call(this, key);
    };
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('retainer:view-level:')) throw new DOMException('Denied', 'SecurityError');
      set.call(this, key, value);
    };
  });
  await page.goto(`${a.url}/app/w/${workspace.slug}/`);
  const account = page.getByRole('button', { name: /^Account: / });
  await expect(account).toContainText('Simple view');
  await account.click();
  await page.getByRole('menuitemradio', { name: 'Developer', exact: true }).click();
  await page.getByRole('menuitem', { name: /Your account/ }).click();
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();
  await page.goBack();
  await expect(account).toContainText('Developer view');
});
