import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { GOOGLE_CALENDAR_REGISTRATION_ID } from '@retainer/shared';
import { expect, test } from './fixtures.js';
import { submitKey } from './helpers.js';

const screenshots = process.env.RETAINER_SIMPLE_OPERATIONS_SHOTS;
async function capture(page: Page, name: string, width: string) {
  if (!screenshots) return;
  await mkdir(screenshots, { recursive: true });
  await page.screenshot({
    path: join(screenshots, `${name}-${width}.png`),
    animations: 'disabled',
  });
}

test.use({ workspaceTemplate: 'clinic', initialView: null, timezoneId: 'UTC' });

for (const width of [1440, 390]) {
  test.describe(`clinic on ${width === 390 ? 'a phone' : 'desktop'}`, () => {
    test.use({
      viewport: { width, height: 900 },
      hasTouch: width === 390,
      isMobile: width === 390,
    });
    test('finds visits, reviews patient changes, searches and adds a patient', async ({
      page,
      retainer: r,
    }) => {
      const screen = width === 390 ? 'phone' : 'desktop';
      const activate = (locator: Locator) => (width === 390 ? locator.tap() : locator.click());
      const shiri = (
        await r.request(
          '/objects/patient/records',
          {
            values: { name: 'Shiri Cohen', phones: '+12025550121', jobTitle: 'Clinic member' },
          },
          r.keys.user,
        )
      ).record;
      const source = await r.request(
        '/events',
        {
          type: 'conversation',
          title: 'Shiri’s new number',
          channel: 'whatsapp',
          occurredAt: new Date(Date.now() + 1000).toISOString(),
          summary: 'Please update my phone to +12025550122.',
          participants: [{ recordId: shiri.id }],
        },
        r.keys.user,
      );
      await r.request(
        `/records/${shiri.id}`,
        { values: { phones: '+12025550122' }, source: source.id },
        r.keys.agent,
        'PATCH',
      );

      for (const name of ['Yael Mizrahi', 'Yael Mizrachi']) {
        await r.request(
          '/objects/patient/records',
          { values: { name, phones: '+12025550123' } },
          r.keys.user,
        );
      }
      await r.consolidate();

      const now = new Date();
      const today = new Date(now);
      today.setUTCDate(today.getUTCDate() + 1);
      today.setUTCHours(10, 0, 0, 0);
      await page.clock.setFixedTime(new Date(+today - 60 * 60_000));
      const me = await r.request('/me', undefined, r.keys.user);
      const workspace: string = me.workspace.id;
      const member: string = me.actor.id;
      const actor = { id: member, type: 'user', name: 'Dana' };
      const sql = r.owner;
      const installation = randomUUID();
      const account = randomUUID();
      const connection = randomUUID();
      const calendar = randomUUID();
      // Seed the same stored calendar shape a connected provider sync creates.
      await sql`insert into extension_installations(id,workspace_id,registration_id,version,release_digest,state,connection_health,granted_actor,granted_scopes,created_by)
        values (${installation},${workspace},${GOOGLE_CALENDAR_REGISTRATION_ID},'1.0.0',${'a'.repeat(64)},
          'active','ok','integration','["read","write"]'::jsonb,${sql.json(actor)})`;
      await sql`insert into source_accounts(id,workspace_id,registration_id,provider,namespace,identity)
        values (${account},${workspace},${GOOGLE_CALENDAR_REGISTRATION_ID},'google-calendar',${account},${account})`;
      await sql`insert into extension_connections(id,workspace_id,installation_id,owner,owner_id,state,source_account_id)
        values (${connection},${workspace},${installation},${sql.json(actor)},${member},'active',${account})`;
      await sql`insert into calendars(id,workspace_id,kind,owner_id,owner_email,name,time_zone,installation_id,
        connection_id,source_account_id,sync_interval,synced_at,covered_from,covered_to,state)
        values (${calendar},${workspace},'member',${member},'owner@example.test','Clinic schedule','UTC',
          ${installation},${connection},${account},300,${now},${new Date(+today - 86400000)},${new Date(+today + 86400000)},'active')`;
      const visit = (
        await r.request(
          '/objects/calendarEntry/upsert',
          {
            values: {
              title: 'Follow-up visit',
              startsAt: today.toISOString(),
              endsAt: new Date(+today + 30 * 60_000).toISOString(),
            },
          },
          r.keys.user,
        )
      ).record;
      await sql`insert into calendar_entry_calendars(workspace_id,calendar_id,record_id)
        values (${workspace},${calendar},${visit.id})`;
      await r.request(
        `/events/${visit.id}/links`,
        { participants: [{ recordId: shiri.id, role: 'guest' }] },
        r.keys.user,
      );

      await page.goto(`${r.url}/app/`);
      await submitKey(page, r.keys.user);
      await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
      await activate(page.getByRole('link', { name: 'Follow-up visit', exact: true }));
      await activate(page.getByRole('link', { name: 'Shiri Cohen', exact: true }).first());
      await expect(page.getByRole('heading', { name: 'Shiri Cohen', exact: true })).toBeVisible();
      await page.goto(`${r.url}/app/`);

      // Inspect the current and suggested value with its evidence, then decide.
      const proposal = page.locator('[data-review-card]').filter({ hasText: 'Shiri Cohen' });
      await expect(proposal).toContainText(/12025550121|202.555.0121/);
      await expect(proposal).toContainText(/12025550122|202.555.0122/);
      await expect(proposal).toContainText('Shiri’s new number');
      await activate(proposal.getByRole('button', { name: 'Update number', exact: true }));
      await expect
        .poll(async () => JSON.stringify((await r.request(`/records/${shiri.id}`)).fields.phones))
        .toContain('2025550122');

      const duplicate = page.locator('[data-review-card]').filter({ hasText: 'Yael Mizrahi' });
      await expect(duplicate).toContainText('Yael Mizrachi');
      await activate(
        duplicate.getByRole('button', { name: 'Compare Yael Mizrahi and Yael Mizrachi' }),
      );
      const comparison = page.getByRole('dialog', { name: 'Merge duplicate records' });
      await expect(comparison).toBeVisible();
      await activate(comparison.getByRole('button', { name: 'Close', exact: true }));
      await expect(comparison).not.toBeVisible();
      await expect(duplicate).toBeVisible();

      // Search the workspace, then enter a new record with only the required details.
      if (width === 390) await activate(page.getByRole('button', { name: 'Open navigation' }));
      await activate(page.getByRole('button', { name: 'Search', exact: true }));
      const palette = page.getByRole('dialog', { name: 'Search and commands' });
      await palette.getByRole('combobox').fill('Shiri');
      await activate(palette.getByRole('option').filter({ hasText: 'Shiri Cohen' }).first());
      await expect(page.getByRole('heading', { name: 'Shiri Cohen', exact: true })).toBeVisible();
      if (width === 390) await activate(page.getByRole('button', { name: 'Details', exact: true }));
      await capture(page, 'simple-patient', screen);
      await page.goto(`${r.url}/app/o/patient`);
      await expect(page.getByRole('searchbox', { name: 'Search this view' })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Shiri Cohen', exact: true })).toBeVisible();
      const listSearch = page.getByRole('searchbox', { name: 'Search this view' });
      await listSearch.fill('Shiri');
      await expect(page.getByRole('link', { name: 'Shiri Cohen', exact: true })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Yael Mizrahi', exact: true })).toHaveCount(0);
      await listSearch.clear();
      await expect(page.getByRole('link', { name: 'Yael Mizrahi', exact: true })).toBeVisible();
      await capture(page, 'simple-patients', screen);
      await activate(page.getByRole('button', { name: 'New patient', exact: true }));
      const form = page.getByRole('dialog', { name: 'New patient' });
      await expect(form.getByRole('button', { name: 'More details' })).toBeVisible();
      await form.getByLabel('First name', { exact: true }).fill('Dana');
      await form.getByLabel('Last name', { exact: true }).fill('Bar');
      await capture(page, 'simple-new-patient', screen);
      await activate(form.getByRole('button', { name: 'Create patient', exact: true }));
      await expect(page.getByRole('heading', { name: 'Dana Bar', exact: true })).toBeVisible();
      const pageOfPatients = await r.request('/objects/patient/query', { search: 'Dana Bar' });
      expect(pageOfPatients.records).toHaveLength(1);
    });
  });
}
