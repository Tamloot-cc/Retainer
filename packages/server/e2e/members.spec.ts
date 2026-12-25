import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { GOOGLE_CALENDAR_REGISTRATION_ID } from '@retainer/shared';
import { createApiKey } from '../src/auth/keys.js';
import { createRecord } from '../src/records/service.js';
import { endLostMemberships } from '../src/workspaces/leaving.js';
import { createOrganization, setOrganizationMember } from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { addMember } from '../test/helpers/members.js';
import { type test as accountsTest, expect, test } from './accounts-fixtures.js';
import { selectCalendarView } from './helpers.js';
import { chooseAccountLanguage } from './localization-helpers.js';

/** Member fields in the web app (member-field spec §8 and §15), in English and Hebrew. */
test.use({ withMicrosoft: false, timezoneId: 'UTC', locale: 'en-US' });

type Accounts = Parameters<Parameters<typeof accountsTest>[2]>[0]['accounts'];

/** Saves a screenshot when `RETAINER_MEMBER_SHOTS` names a folder. */
async function shot(page: Page, name: string) {
  const directory = process.env.RETAINER_MEMBER_SHOTS;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: join(directory, `${name}.png`), animations: 'disabled' });
}

async function seed(a: Accounts, context: BrowserContext) {
  const profile = { sub: 'dana', email: 'dana@example.test', name: 'Dana Levi' };
  await a.signIn(context, profile);
  const organization = await createOrganization(a.owner, { name: 'Studio' });
  const { userId } = await setOrganizationMember(a.owner, {
    organization: organization.id,
    email: profile.email,
    role: 'owner',
  });
  const workspace = await createWorkspace(a.owner, {
    name: 'Studio',
    organization: organization.id,
    template: 'starter',
  });
  const omer = await addMember(a.owner, workspace.id, 'Omer Katz');
  const noam = await addMember(a.owner, workspace.id, 'נועם ברק');
  const noamToo = await addMember(a.owner, workspace.id, 'נועם ברק');
  const idle = await addMember(a.owner, workspace.id, 'Vera Viewer', 'viewer');
  const { key } = await createApiKey(a.owner, {
    workspace: workspace.id,
    name: 'Assistant',
    actor: { type: 'agent', id: 'assistant', name: 'Assistant' },
    scopes: ['read', 'write', 'schema:write', 'admin'],
  });
  const call = async (path: string, data?: unknown, method = data ? 'POST' : 'GET') => {
    const response = await fetch(`${a.url}/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    // biome-ignore lint/suspicious/noExplicitAny: each test reads the part of the body it asked for
    const body = (await response.json()) as any;
    if (!response.ok) throw new Error(`${path}: ${JSON.stringify(body)}`);
    return body;
  };
  await call('/schema/changes', {
    operations: [
      {
        op: 'create_field',
        object: 'task',
        field: {
          name: 'reviewers',
          label: 'Reviewers',
          type: 'member',
          settings: { multiple: true },
        },
      },
    ],
  });
  const task = async (title: string, values: Record<string, unknown> = {}) =>
    (await call('/objects/task/records', { values: { title, ...values } })).id as string;
  return {
    profile,
    dana: userId as string,
    omer,
    noam,
    noamToo,
    idle,
    workspace,
    call,
    task,
    app: `${a.url}/app/w/${workspace.slug}`,
  };
}

async function connectCalendar(a: Accounts, s: Awaited<ReturnType<typeof seed>>) {
  const sql = a.owner;
  const installation = randomUUID();
  const account = randomUUID();
  const connection = randomUUID();
  const calendar = randomUUID();
  const actor = { type: 'user', id: s.dana };
  await sql`insert into extension_installations(id,workspace_id,registration_id,version,release_digest,state,connection_health,granted_actor,granted_scopes,created_by)
    values (${installation},${s.workspace.id},${GOOGLE_CALENDAR_REGISTRATION_ID},'1.0.0',${'a'.repeat(64)},'active','ok','integration','["read","write"]',${sql.json(actor)})`;
  await sql`insert into source_accounts(id,workspace_id,registration_id,provider,namespace,identity)
    values (${account},${s.workspace.id},${GOOGLE_CALENDAR_REGISTRATION_ID},'google-calendar',${account},${account})`;
  await sql`insert into extension_connections(id,workspace_id,installation_id,owner,owner_id,state,source_account_id)
    values (${connection},${s.workspace.id},${installation},${sql.json(actor)},${s.dana},'active',${account})`;
  await sql`insert into calendars(id,workspace_id,kind,owner_id,owner_email,name,time_zone,installation_id,connection_id,source_account_id,sync_interval,synced_at,covered_from,covered_to,state)
    values (${calendar},${s.workspace.id},'member',${s.dana},${s.profile.email},'Calendar','UTC',${installation},${connection},${account},300,now(),'2030-03-15','2030-03-30','active')`;
  return calendar;
}

const enter = async (page: Page, s: Awaited<ReturnType<typeof seed>>) => {
  await page.goto(`${s.app}/o/task`);
  await expect(page.getByRole('heading', { name: 'Tasks', exact: true })).toBeVisible();
};
const row = (page: Page, title: string) => page.getByRole('row').filter({ hasText: title });
const filterUrl = (app: string, filter: object) =>
  `${app}/o/task?filter=${encodeURIComponent(JSON.stringify(JSON.stringify(filter)))}`;

test('assigns, reassigns and clears from the table and the record, by keyboard, and filters by Me', async ({
  page,
  accounts: a,
}) => {
  const s = await seed(a, page.context());
  const id = await s.task('Send the offer', {
    reviewers: [s.dana, s.omer.id, s.noam.id, s.idle.id],
  });
  await s.task('Someone else’s', { assignee: s.omer.id });
  await enter(page, s);

  // Table: open the cell's editor, find someone by email, and pick with Enter.
  const offer = row(page, 'Send the offer');
  await offer.hover();
  await offer.getByRole('button', { name: /Edit .*Assignee/ }).click();
  const search = page.getByRole('combobox', { name: 'Assignee' });
  await expect(page.getByRole('option').first()).toHaveText('Me');
  await expect(page.getByRole('option', { name: s.noam.email })).toBeVisible();
  await expect(page.getByRole('option', { name: s.noamToo.email })).toBeVisible();
  await expect(page.getByRole('option', { name: s.omer.email })).toHaveCount(0);
  await shot(page, 'table-picker-en');
  await search.fill(s.omer.email.slice(0, 12));
  await search.press('Enter');
  // Omer reviews this task too, so look at the assignee's own cell.
  await expect(offer.locator('[data-column="assignee"]').getByText('Omer Katz')).toBeVisible();
  await expect(search).toHaveCount(0);

  // Filter by Me from the menu: nothing yet, then the record page assigns it.
  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  await page.getByRole('option', { name: 'Assignee', exact: true }).click();
  await page.getByRole('button', { name: /^Assignee/ }).click();
  await page.getByRole('option', { name: 'Me', exact: true }).click();
  await page.getByRole('button', { name: 'Apply filter' }).click();
  await expect(row(page, 'Send the offer')).toHaveCount(0);
  const mine = page.url();

  await page.goto(`${s.app}/r/${id}`);
  await page.getByRole('button', { name: /^Edit .*Assignee/ }).click();
  await page.getByRole('option', { name: 'Me', exact: true }).click();
  await expect.poll(async () => (await s.call(`/records/${id}`)).fields.assignee).toBe(s.dana);
  await expect(page.getByRole('option')).toHaveCount(0);
  await shot(page, 'record-en');
  await page.goto(mine);
  await expect(row(page, 'Send the offer')).toBeVisible();

  // A record made in this list is mine too, and stays in it.
  await page.getByRole('button', { name: /^New/ }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('button', { name: /Assignee.*Dana Levi|Assignee.*Me/ }),
  ).toBeVisible();
  await dialog.getByRole('textbox').first().fill('Made in my list');
  await shot(page, 'create-en');
  await dialog.getByRole('button', { name: /^Create/ }).click();
  await expect(row(page, 'Made in my list')).toBeVisible();

  // Clearing takes it out.
  await page.goto(`${s.app}/r/${id}`);
  await page.getByRole('button', { name: /^Edit .*Assignee/ }).click();
  await page.getByRole('option', { name: 'No one', exact: true }).click();
  await expect
    .poll(async () => (await s.call(`/records/${id}`)).fields.assignee ?? null)
    .toBe(null);
});

test('picks several members with checkboxes', async ({ page, accounts: a }) => {
  const s = await seed(a, page.context());
  const id = await s.task('Review the plan', { reviewers: [s.omer.id] });
  await page.goto(`${s.app}/r/${id}`);
  await page.getByRole('button', { name: /^Edit .*Reviewers/ }).click();
  await expect(page.getByRole('option', { name: 'Omer Katz' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.getByRole('option', { name: 'Me', exact: true }).click();
  await page.getByRole('option', { name: 'Vera Viewer' }).click();
  await page.getByRole('heading', { name: 'Review the plan' }).first().click();
  await expect
    .poll(async () => [...(await s.call(`/records/${id}`)).fields.reviewers].sort())
    .toEqual([s.dana, s.omer.id, s.idle.id].sort());
});

test('groups a board by member: empty columns hidden, drag to assign, Add, and no drops on people who left', async ({
  page,
  accounts: a,
}) => {
  const s = await seed(a, page.context());
  const id = await s.task('Move me', { assignee: s.omer.id });
  await s.task('Left behind', { assignee: s.noam.id });
  const left = await page.request.delete(
    `${a.url}/account/workspaces/${s.workspace.id}/members/${s.noam.id}`,
    { headers: { origin: a.url, 'x-retainer-client': 'web' } },
  );
  expect(left.ok()).toBe(true);
  const view = await s.call('/objects/task/views', {
    name: 'By person',
    kind: 'board',
    groupBy: 'assignee',
    visibility: 'workspace',
  });
  // Every column in sight, so a drag never scrolls the board.
  await page.setViewportSize({ width: 2300, height: 1000 });
  await page.goto(`${s.app}/o/task?view=${view.id}`);
  const column = (name: RegExp) => page.getByRole('region', { name });
  await expect(column(/^\W*Omer Katz/)).toBeVisible();
  await expect(column(/נועם ברק.*\(left\)/)).toBeVisible();
  await expect(column(/Vera Viewer/)).toHaveCount(0);

  await page.getByRole('button', { name: 'Board options' }).click();
  await page.getByRole('checkbox', { name: 'Hide empty groups' }).uncheck();
  await page.keyboard.press('Escape');
  await expect(column(/Vera Viewer/)).toBeVisible();
  await expect(column(/No one/)).toBeVisible();
  await shot(page, 'board-en');
  await expect(column(/\(left\)/).getByRole('button', { name: /^Add / })).toHaveCount(0);

  const drag = async (from: RegExp, to: RegExp) => {
    const card = await page.getByRole('button', { name: from }).first().boundingBox();
    const target = await column(to).boundingBox();
    if (!card || !target) throw new Error('Nothing to drag');
    await page.mouse.move(card.x + 20, card.y + 15);
    await page.mouse.down();
    await page.mouse.move(card.x + 40, card.y + 30, { steps: 5 });
    await page.mouse.move(target.x + 60, target.y + 90, { steps: 10 });
    await page.mouse.up();
    // dnd-kit swallows clicks for 50 ms after a drop, so the next one must come later.
    await page.waitForTimeout(100);
  };
  await drag(/Move me/, /Vera Viewer/);
  await expect(column(/Vera Viewer/).getByText('Move me')).toBeVisible();
  await expect.poll(async () => (await s.call(`/records/${id}`)).fields.assignee).toBe(s.idle.id);
  // A card still saving its move can't be moved again.
  await expect(page.locator('[data-pending]')).toHaveCount(0);
  await drag(/Move me/, /\(left\)/);
  await expect(page.getByText('Move me was put back.')).toBeAttached();
  await expect(column(/Vera Viewer/).getByText('Move me')).toBeVisible();
  expect((await s.call(`/records/${id}`)).fields.assignee).toBe(s.idle.id);

  await column(/Omer Katz/)
    .getByRole('button', { name: /^Add / })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: /Assignee.*Omer Katz/ })).toBeVisible();
  await dialog.getByRole('textbox').first().fill('Added for Omer');
  await dialog.getByRole('button', { name: /^Create/ }).click();
  await expect(column(/Omer Katz/).getByText('Added for Omer')).toBeVisible();

  // Turning it off is saved as off, not as the default.
  await page.keyboard.press('Escape');
  await page.goto(`${s.app}/o/task?view=${view.id}`);
  await page.getByRole('button', { name: 'Board options' }).click();
  await page.getByRole('checkbox', { name: 'Hide empty groups' }).uncheck();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Save view' }).click();
  await expect.poll(async () => (await s.call(`/views/${view.id}`)).hideEmptyGroups).toBe(false);
});

test.describe('Home', () => {
  test.use({ initialView: 'simple' });

  test('Home lists what others assigned to the reader until they change it, with links to all of it', async ({
    page,
    accounts: a,
  }) => {
    const s = await seed(a, page.context());
    const id = await s.task('Call the supplier', { assignee: s.dana });
    await s.task('Not mine', { assignee: s.omer.id });
    await page.goto(`${s.app}/`);
    const section = page.getByRole('region', { name: 'Assigned to you' });
    await expect(section.getByRole('link', { name: 'Call the supplier' })).toBeVisible();
    await expect(section).toContainText('Assistant');
    await expect(section.getByText('Not mine')).toHaveCount(0);
    // News, not work waiting: it isn't counted beside Home.
    await expect(
      page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Home' }),
    ).toHaveAccessibleName('Home');
    await shot(page, 'home-en');
    await section.getByRole('link', { name: /All your .*Tasks/ }).click();
    await expect(row(page, 'Call the supplier')).toBeVisible();
    await expect(row(page, 'Not mine')).toHaveCount(0);

    await page.goto(`${s.app}/r/${id}`);
    await page.getByRole('button', { name: /^Edit .*Assignee/ }).click();
    await page.getByRole('option', { name: 'Omer Katz' }).click();
    await expect.poll(async () => (await s.call(`/records/${id}`)).fields.assignee).toBe(s.omer.id);
    await page.goto(`${s.app}/`);
    await expect(section.getByText(/Nothing new was assigned/)).toBeVisible();
  });
});

test('removing a member says what they still hold, and their name stays', async ({
  page,
  accounts: a,
}) => {
  const s = await seed(a, page.context());
  const id = await s.task('Unfinished', { assignee: s.omer.id, reviewers: [s.omer.id] });
  await s.task('Also theirs', { assignee: s.omer.id });
  await page.goto(`${s.app}/settings?tab=members`);
  await page.getByRole('button', { name: /^Remove .*Omer Katz/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('link', { name: /Tasks.*Assignee.*2/ })).toBeVisible();
  await expect(dialog.getByRole('link', { name: /Tasks.*Reviewers.*1/ })).toBeVisible();
  await shot(page, 'remove-en');
  await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await page.goto(filterUrl(s.app, { assignee: { eq: s.omer.id } }));
  await expect(row(page, 'Unfinished')).toContainText('(left)');
  // The filter names them too.
  await expect(page.getByText(/Omer Katz.*\(left\)/).first()).toBeVisible();
  await page.goto(`${s.app}/r/${id}`);
  await expect(page.getByText('(left)').first()).toBeVisible();
  await expect(page.getByText(s.omer.id)).toHaveCount(0);
});

async function phone(browser: Browser) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    locale: 'en-US',
  });
  return { context, page: await context.newPage() };
}

test('works in Hebrew, right to left, on a computer and a phone', async ({
  page,
  accounts: a,
  browser,
}) => {
  const s = await seed(a, page.context());
  const id = await s.task('להתקשר לספק', {
    assignee: s.dana,
    reviewers: [s.dana, s.omer.id, s.noam.id, s.idle.id],
  });
  await s.task('Send the offer', { assignee: s.noam.id });
  const view = await s.call('/objects/task/views', {
    name: 'By person',
    kind: 'board',
    groupBy: 'assignee',
    hideEmptyGroups: false,
    visibility: 'workspace',
  });
  await page.goto(`${a.url}/app/account`);
  await chooseAccountLanguage(page, 'he');

  await page.goto(`${s.app}/review`);
  await expect(page.getByRole('region', { name: 'שויך אליך' })).toContainText('להתקשר לספק');
  await shot(page, 'home-he');
  await page.goto(`${s.app}/o/task`);
  await row(page, 'להתקשר לספק').hover();
  await row(page, 'להתקשר לספק')
    .getByRole('button', { name: /Assignee/ })
    .click();
  await expect(page.getByRole('option', { name: 'אני', exact: true })).toBeVisible();
  await expect(page.getByRole('option', { name: 'אף אחד', exact: true })).toBeVisible();
  await shot(page, 'table-picker-he');
  await page.keyboard.press('Escape');
  await page.goto(`${s.app}/o/task?view=${view.id}`);
  await expect(page.getByRole('region', { name: /אף אחד/ })).toBeVisible();
  await shot(page, 'board-he');
  await page.goto(`${s.app}/settings?tab=members`);
  await row(page, s.noam.email)
    .getByRole('button', { name: /^הסרת / })
    .click();
  await expect(page.getByRole('dialog').getByRole('link').first()).toBeVisible();
  await shot(page, 'remove-he');

  const mobile = await phone(browser);
  await a.signIn(mobile.context, s.profile);
  await mobile.page.goto(`${s.app}/r/${id}`);
  await mobile.page.getByRole('button', { name: 'פרטים', exact: true }).tap();
  const edit = mobile.page.getByRole('button', { name: /^עריכת .*Assignee/ });
  await edit.tap();
  await mobile.page.getByRole('option', { name: 'Omer Katz' }).tap();
  await expect.poll(async () => (await s.call(`/records/${id}`)).fields.assignee).toBe(s.omer.id);
  await edit.tap();
  await expect(mobile.page.getByRole('option', { name: 'Omer Katz' })).toBeVisible();
  await shot(mobile.page, 'phone-picker-he');
  await mobile.context.close();
});

test.describe('who a voice agent can assign', () => {
  test.use({ phoneFixture: true });

  test('shows the listed people, proposes others and warns when one leaves', async ({
    page,
    accounts: a,
  }) => {
    const s = await seed(a, page.context());
    await s.call('/schema/changes', {
      operations: [
        {
          op: 'update_object',
          object: 'task',
          calendar: { start: 'dueDate', blocks: { field: 'assignee' } },
        },
      ],
    });
    const ids = await a.owner<{ object: string; id: string; field: string; field_id: string }[]>`
      select o.name_singular as object, o.universal_id as id, f.name as field, f.universal_id as field_id
      from object_types o join fields f on f.object_type_id = o.id
      where o.workspace_id = ${s.workspace.id}`;
    const object = (name: string) => ids.find((row) => row.object === name)?.id as string;
    const taskField = (name: string) =>
      ids.find((row) => row.object === 'task' && row.field === name)?.field_id as string;
    // A build is a person's, so it goes through the browser's own session.
    const asDana = async (path: string, data: unknown) => {
      const response = await page.request.post(`${a.url}/v1${path}`, {
        headers: {
          origin: a.url,
          'x-retainer-client': 'web',
          'x-retainer-workspace': s.workspace.id,
        },
        data,
      });
      const body = await response.json();
      expect(response.ok(), JSON.stringify(body)).toBe(true);
      return body;
    };
    const draft = await asDana('/builds', {
      feature: 'voice_agent',
      definition: {
        name: 'Front desk',
        language: 'English',
        instructions: 'Take requests and give them to the right person.',
        event: object('conversation'),
        voice: { greeting: 'Hello, how can I help?' },
        actions: [
          {
            kind: 'find_times',
            name: 'times',
            description: 'Find appointment times',
            channels: ['voice'],
            members: [{ member: s.dana, calendar: false }],
            timeZone: 'UTC',
            hours: [{ days: [0, 1, 2, 3, 4, 5, 6], start: 540, end: 1020 }],
            durationMinutes: 30,
            stepMinutes: 30,
            noticeMinutes: 0,
            daysAhead: 7,
          },
          {
            kind: 'create',
            name: 'take_request',
            description: 'Save the request as a task',
            channels: ['voice'],
            object: object('task'),
            values: {
              [taskField('title')]: { source: 'caller', argument: 'title', type: 'string' },
              [taskField('assignee')]: {
                source: 'member',
                argument: 'person',
                members: [s.omer.id, s.noam.id],
              },
            },
          },
        ],
        handOver: 'take_request',
      },
    });
    expect(draft.ok, JSON.stringify(draft.problems)).toBe(true);
    const kept = await asDana(`/builds/${draft.draftId}/keep`, { action: 'propose' });
    const [agent] = await a.owner<{ id: string }[]>`
      select id from voice_agents where name = 'Front desk'`;
    const url = `${s.app}/voice-agents/${agent?.id}`;
    const setup = `${s.app}/automations/${agent?.id}?tab=setup&section=may`;
    await page.goto(`${url}?proposal=${kept.revision}`);
    const who = page.getByRole('region', { name: 'Who it can assign' });
    await expect(who.getByText('Omer Katz')).toBeVisible();
    await page.getByRole('link', { name: 'Open decision' }).click();
    await page.getByRole('button', { name: 'Turn on', exact: true }).click();
    await page.getByRole('link', { name: 'Open automation' }).click();
    await page.goto(setup);
    await expect(who.getByText('Omer Katz')).toBeVisible();
    await shot(page, 'voice-agent-en');
    await connectCalendar(a, s);
    await page.reload();
    await expect(
      page.getByText(/Dana Levi.*the connected calendar is not being read/),
    ).toBeVisible();
    await shot(page, 'calendar-blocking-voice-warning');

    // Choosing others is a proposal: the running version keeps its own list.
    await who.getByRole('button', { name: 'Change who: Assignee' }).click();
    await who.getByRole('checkbox', { name: 'Vera Viewer' }).check();
    await shot(page, 'voice-agent-choose-en');
    await who.getByRole('button', { name: 'Save as a proposal' }).click();
    await expect(page).toHaveURL(/proposal=/);
    await expect(who.getByText('Vera Viewer')).toBeVisible();
    await page.goto(setup);
    await expect(who.getByText('Omer Katz')).toBeVisible();
    await expect(who.getByText('Vera Viewer')).toHaveCount(0);

    // When someone listed leaves, the page says so and keeps their name.
    await a.owner.begin(async (tx) => {
      await tx`delete from workspace_members where user_id = ${s.omer.id}`;
      await endLostMemberships(tx as never, [{ workspaceId: s.workspace.id, userId: s.omer.id }]);
    });
    await page.reload();
    await expect(page.getByText(/can no longer assign .*Omer Katz/)).toBeVisible();
    await expect(who.getByText('(left)')).toBeVisible();
    await shot(page, 'voice-agent-left-en');

    await page.goto(`${a.url}/app/account`);
    await chooseAccountLanguage(page, 'he');
    await page.goto(setup);
    await expect(page.getByText('Omer Katz').first()).toBeVisible();
    await shot(page, 'voice-agent-left-he');
  });
});

test('configures and displays a blocking record and closes its Agenda gap in English and Hebrew', async ({
  page,
  accounts: a,
}) => {
  const s = await seed(a, page.context());
  const date = '2030-03-20';
  await page.clock.setFixedTime(new Date(date + 'T07:00:00Z'));
  await connectCalendar(a, s);
  const record = await s.task('Day off', { dueDate: date, assignee: s.dana });
  await s.task('Unassigned task', { dueDate: date });
  await page.goto(s.app + '/calendar?date=' + date + '&period=agenda');
  await expect(
    page
      .getByRole('region', { name: 'Agenda' })
      .locator('section')
      .filter({ has: page.getByRole('button', { name: /Wednesday/ }) })
      .getByText('Free · 12 hr'),
  ).toBeVisible();
  await shot(page, 'calendar-blocking-agenda-free');
  await page.goto(s.app + '/schema');
  await page
    .getByRole('navigation', { name: 'Records' })
    .getByRole('button', { name: /^Tasks/ })
    .click();
  await page.getByRole('button', { name: 'Show on calendar' }).click();
  await page.getByRole('combobox', { name: 'Start', exact: true }).selectOption('dueDate');
  await page.getByRole('combobox', { name: 'Blocks the time of' }).selectOption('field:assignee');
  await shot(page, 'calendar-blocking-settings');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Blocks the time of', { exact: false })).toBeVisible();
  const schemaUrl = page.url();
  await page.goto(s.app + '/calendar?date=' + date + '&period=agenda');
  const day = page
    .getByRole('region', { name: 'Agenda' })
    .locator('section')
    .filter({ has: page.getByRole('button', { name: /Wednesday/ }) });
  await expect(day.getByRole('button', { name: /Day off/ })).toBeVisible();
  await expect(day.getByText(/Free ·/)).toHaveCount(0);
  await shot(page, 'calendar-blocking-agenda');
  await day.getByRole('button', { name: /Day off/ }).click();
  await expect(page.getByText("Blocks Dana Levi's time")).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Day off', exact: true })).toBeVisible();
  await shot(page, 'calendar-blocking-card');
  await page.keyboard.press('Escape');
  await day.getByRole('button', { name: /Unassigned task/ }).click();
  await expect(page.getByText('Does not block time: nobody is assigned.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Unassigned task', exact: true })).toBeVisible();
  await shot(page, 'calendar-blocking-empty-card');
  await page.keyboard.press('Escape');
  await page.goto(a.url + '/app/account');
  await chooseAccountLanguage(page, 'he');
  await page.goto(schemaUrl);
  await page.getByRole('button', { name: 'עריכת הגדרות לוח שנה' }).click();
  await expect(page.getByRole('combobox', { name: 'חוסם זמן עבור' })).toHaveValue('field:assignee');
  await shot(page, 'calendar-blocking-settings-he');
  await page.getByRole('combobox', { name: 'חוסם זמן עבור' }).selectOption('');
  await page.getByRole('button', { name: 'שמירה', exact: true }).click();
  await expect(page.getByRole('button', { name: 'עריכת הגדרות לוח שנה' })).toBeVisible();
  const hebrewAgenda = s.app + '/calendar?date=' + date + '&period=agenda';
  const hebrewDay = page
    .getByRole('region', { name: 'סדר יום' })
    .locator('section')
    .filter({ has: page.getByRole('button', { name: /Day off/ }) });
  await page.goto(hebrewAgenda);
  await expect(hebrewDay.getByText(/פנוי ·/)).toBeVisible();
  await page.goto(schemaUrl);
  await page.getByRole('button', { name: 'עריכת הגדרות לוח שנה' }).click();
  await page.getByRole('combobox', { name: 'חוסם זמן עבור' }).selectOption('field:assignee');
  await page.getByRole('button', { name: 'שמירה', exact: true }).click();
  await expect(page.getByText('חוסם זמן עבור', { exact: false })).toBeVisible();
  await page.goto(hebrewAgenda);
  await expect(hebrewDay.getByRole('button', { name: /Day off/ })).toBeVisible();
  await expect(hebrewDay.getByText(/פנוי ·/)).toHaveCount(0);
  await page.goto(s.app + '/calendar?date=' + date + '&period=week');
  await page.getByRole('button', { name: /Day off/ }).click();
  await expect(page.getByText('חוסם זמן עבור Dana Levi')).toBeVisible();
  await shot(page, 'calendar-blocking-card-he');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /Unassigned task/ }).click();
  await expect(page.getByText('אינו חוסם זמן: לא הוקצה לאף אחד.')).toBeVisible();
  await page.keyboard.press('Escape');
  await s.call('/records/' + record, { values: { assignee: null } }, 'PATCH');
  await page.reload();
  await page.getByRole('button', { name: /Day off/ }).click();
  await expect(page.getByText('אינו חוסם זמן: לא הוקצה לאף אחד.')).toBeVisible();
  if (process.env.RETAINER_MEMBER_SHOTS) {
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(hebrewAgenda);
    await hebrewDay.getByRole('button', { name: /Day off/ }).click();
    await expect(page.getByText('אינו חוסם זמן: לא הוקצה לאף אחד.')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Day off', exact: true })).toBeVisible();
    await shot(page, 'calendar-blocking-card-he-phone');
    await page.setViewportSize({ width: 1440, height: 1000 });
  }
  await s.call('/schema/changes', {
    operations: [
      {
        op: 'update_object',
        object: 'task',
        calendar: { start: 'dueDate', blocks: { member: s.omer.id } },
      },
    ],
  });
  await a.owner.begin(async (tx) => {
    await tx`delete from workspace_members where user_id = ${s.omer.id}`;
    await endLostMemberships(tx as never, [{ workspaceId: s.workspace.id, userId: s.omer.id }]);
  });
  await page.goto(schemaUrl);
  await page.getByRole('button', { name: 'עריכת הגדרות לוח שנה' }).click();
  const fixed = page.getByRole('combobox', { name: 'חוסם זמן עבור' });
  await expect(fixed.getByRole('option', { name: /Vera Viewer/ })).toBeAttached();
  await expect(fixed).toHaveValue('member:' + s.omer.id);
  await expect(fixed.getByRole('option', { name: /Omer Katz/ })).toBeDisabled();
  await shot(page, 'calendar-blocking-member-left-he');
});

test('calendar layers follow the people on the page and hide without changing availability', async ({
  page,
  accounts: a,
  browser,
}) => {
  const s = await seed(a, page.context());
  const date = '2030-03-20';
  await page.clock.setFixedTime(new Date(`${date}T07:00:00Z`));
  await s.call('/schema/changes', {
    operations: [
      {
        op: 'update_object',
        object: 'task',
        calendar: { start: 'dueDate', blocks: { field: 'assignee' } },
      },
      {
        op: 'create_object',
        object: {
          nameSingular: 'deadline',
          namePlural: 'deadlines',
          labelSingular: 'Deadline',
          labelPlural: 'Deadlines',
          labelField: 'title',
          fields: [
            { name: 'title', label: 'Title', type: 'text' },
            { name: 'day', label: 'Day', type: 'date' },
          ],
          calendar: { start: 'day' },
        },
      },
    ],
  });
  await s.task('My day off', { dueDate: date, assignee: s.dana });
  await s.task('Omer day off', { dueDate: date, assignee: s.omer.id });
  await s.task('Unassigned reminder', { dueDate: date });
  await s.call('/objects/deadline/records', { values: { title: 'Open deadline', day: date } });
  const url = `${s.app}/calendar?date=${date}&period=agenda&zone=UTC`;
  await page.goto(url);
  const own = page.getByRole('button', { name: /My day off/ });
  const other = page.getByRole('button', { name: /Omer day off/ });
  const unassigned = page.getByRole('button', { name: /Unassigned reminder/ });
  const deadline = page.getByRole('button', { name: /Open deadline/ });
  const warning = page.getByText(/Availability incomplete for/);
  await expect(own).toBeVisible();
  await expect(other).toHaveCount(0);
  await expect(unassigned).toBeVisible();
  await expect(deadline).toBeVisible();
  await expect(page.getByText('Connect Google Calendar to see your meetings here')).toBeVisible();
  await expect(warning).toHaveCount(0);
  // With no calendar, the records that block time are the whole schedule.
  const agenda = page.getByRole('region', { name: 'Agenda' });
  const day = (name: string) =>
    agenda.locator('section').filter({ has: page.getByRole('button', { name: new RegExp(name) }) });
  await expect(day('Wednesday').getByText(/Free ·/)).toHaveCount(0);
  await expect(page.getByText(/Free ·/)).not.toHaveCount(0);
  await page.getByRole('button', { name: 'Calendars', exact: true }).click();
  await page.getByLabel('Add teammate calendar').selectOption(s.omer.id);
  await expect(other).toBeVisible();
  await expect(warning).toHaveCount(0);
  await expect(day('Wednesday').getByText(/Free ·/)).toHaveCount(0);
  await page.getByRole('button', { name: 'Remove Omer Katz calendar' }).click();
  await page.keyboard.press('Escape');
  await expect(other).toHaveCount(0);
  await unassigned.click();
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('button', { name: /^Edit .*Assignee/ }).click();
  const assignee = sheet.getByRole('combobox', { name: 'Assignee' });
  await assignee.fill('Omer Katz');
  await expect(sheet.getByRole('option', { name: 'Omer Katz', exact: true })).toBeAttached();
  await expect(assignee).toHaveAttribute('aria-activedescendant', /-0$/);
  await assignee.press('Enter');
  await expect(sheet.getByText("Blocks Omer Katz's time")).toBeVisible();
  await sheet.getByRole('button', { name: /^Edit .*Assignee/ }).click();
  // The second unfiltered option is No one, after Me.
  const noOne = sheet.getByRole('option', { name: 'No one' });
  await expect(noOne).toBeAttached();
  await assignee.press('ArrowDown');
  await assignee.press('ArrowDown');
  await expect(assignee).toHaveAttribute(
    'aria-activedescendant',
    (await noOne.getAttribute('id')) as string,
  );
  await assignee.press('Enter');
  await expect(sheet.getByText('Does not block time: nobody is assigned.')).toBeVisible();
  await expect(assignee).toHaveCount(0);
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(unassigned).toBeVisible();

  const calendar = await connectCalendar(a, s);
  const entry = await createRecord(
    a.owner,
    {
      workspaceId: s.workspace.id,
      actor: { type: 'user', id: s.dana },
      scopes: ['admin'],
    },
    'calendarEntry',
    {
      title: 'Planning tomorrow',
      startsAt: '2030-03-21T12:00:00Z',
      endsAt: '2030-03-21T13:00:00Z',
    },
  );
  await a.owner`insert into calendar_entry_calendars(workspace_id,calendar_id,record_id)
    values (${s.workspace.id},${calendar},${entry.id})`;
  await page.reload();
  await page.getByRole('button', { name: 'Calendars', exact: true }).click();
  const tasks = page.getByRole('button', { name: 'Tasks', exact: true });
  const mine = page.getByRole('button', { name: 'My calendar', exact: true });
  const meeting = page.getByRole('button', { name: /Planning tomorrow/ });
  await expect(mine).toHaveAttribute('aria-pressed', 'true');
  await expect(tasks).toHaveAttribute('aria-pressed', 'true');
  await expect(own).toBeVisible();
  await expect(meeting).toBeVisible();
  await expect(day('Wednesday').getByText(/Free ·/)).toHaveCount(0);
  await expect(day('Thursday').getByText(/Free ·/)).toHaveText(['Free · 4 hr', 'Free · 7 hr']);
  await tasks.press('Space');
  await mine.click();
  await expect(tasks).toHaveAttribute('aria-pressed', 'false');
  await expect(mine).toHaveAttribute('aria-pressed', 'false');
  await expect(own).toHaveCount(0);
  await expect(unassigned).toHaveCount(0);
  await expect(meeting).toHaveCount(0);
  await expect(deadline).toBeVisible();
  await expect(day('Wednesday').getByText(/Free ·/)).toHaveCount(0);
  await expect(day('Thursday').getByText(/Free ·/)).toHaveText(['Free · 4 hr', 'Free · 7 hr']);
  await page.keyboard.press('Escape');
  await shot(page, 'calendar-layers-hidden');

  for (const period of ['Week', 'Month', 'Day', 'Agenda'] as const) {
    await selectCalendarView(page, period);
    await expect(deadline).toBeVisible();
    await expect(own).toHaveCount(0);
    await expect(meeting).toHaveCount(0);
  }
  await page.reload();
  await page.getByRole('button', { name: 'Calendars', exact: true }).click();
  await expect(tasks).toHaveAttribute('aria-pressed', 'false');
  await expect(mine).toHaveAttribute('aria-pressed', 'false');
  await expect(own).toHaveCount(0);
  await expect(meeting).toHaveCount(0);
  await tasks.click();
  await mine.click();
  await expect(own).toBeVisible();
  await expect(meeting).toBeVisible();
  await page.keyboard.press('Escape');
  await shot(page, 'calendar-layers-shown');

  // The connection prompt does not silence other unknown-coverage reasons.
  for (const [update, message] of [
    [a.owner`update calendars set synced_at=null where id=${calendar}`, 'syncing'],
    [
      a.owner`update calendars set synced_at=now()-interval '2 hours' where id=${calendar}`,
      'out of date',
    ],
    [
      a.owner`update calendars set synced_at=now(),covered_to='2030-03-21' where id=${calendar}`,
      'outside its synced dates',
    ],
  ] as const) {
    await update;
    await page.reload();
    await expect(warning).toContainText(message);
    await expect(page.getByText(/Free ·/)).toHaveCount(0);
  }
  await a.owner`update calendars set covered_to='2030-03-30' where id=${calendar}`;
  // The choices belong to this browser. The account's other browser starts with every layer shown.
  await page.getByRole('button', { name: 'Calendars', exact: true }).click();
  await tasks.click();
  await mine.click();
  await page.goto(`${a.url}/app/account`);
  await chooseAccountLanguage(page, 'he');
  const mobile = await phone(browser);
  try {
    await a.signIn(mobile.context, s.profile);
    await mobile.page.clock.setFixedTime(new Date(`${date}T07:00:00Z`));
    await mobile.page.goto(url);
    await expect(mobile.page.locator('html')).toHaveAttribute('dir', 'rtl');
    await mobile.page.getByRole('button', { name: 'יומנים', exact: true }).tap();
    const layer = mobile.page.getByRole('button', { name: 'Tasks', exact: true });
    const ownCalendar = mobile.page.getByRole('button', { name: 'היומן שלי', exact: true });
    await expect(layer).toHaveAttribute('aria-pressed', 'true');
    await expect(ownCalendar).toHaveAttribute('aria-pressed', 'true');
    await layer.tap();
    await ownCalendar.tap();
    await expect(layer).toHaveAttribute('aria-pressed', 'false');
    await expect(ownCalendar).toHaveAttribute('aria-pressed', 'false');
    await expect(mobile.page.getByRole('button', { name: /My day off/ })).toHaveCount(0);
    await expect(
      mobile.page.getByText('שכבות מוסתרות עדיין נלקחות בחשבון בחישוב הזמינות.'),
    ).toBeVisible();
    await shot(mobile.page, 'calendar-layers-hidden-he-phone');
  } finally {
    await mobile.context.close();
  }
});
