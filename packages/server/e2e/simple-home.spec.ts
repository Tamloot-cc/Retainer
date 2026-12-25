import { expect, test } from './fixtures.js';
import { refreshVisiblePage, signIn, signOut } from './helpers.js';
import { isolatedName } from './localization-helpers.js';

test.use({ initialView: null, workspaceTemplate: 'clinic' });

/** A patient whose saved phone an agent suggests replacing. */
async function suggestPhone(
  r: {
    request: (path: string, body?: unknown, key?: string, method?: string) => Promise<any>;
    keys: { user: string; agent: string };
  },
  name: string,
) {
  const patient = await r.request(
    '/objects/patient/records',
    { values: { name, phones: '+12025550101' } },
    r.keys.user,
  );
  await r.request(
    `/records/${patient.id}`,
    { values: { phones: '+12025550102' } },
    r.keys.agent,
    'PATCH',
  );
  return patient;
}

test('a fresh scope ignores the old key and remembers each of the four levels independently', async ({
  page,
  retainer: r,
}) => {
  await page.addInitScript(() => localStorage.setItem('retainer:view-level:v1', 'agent'));
  await signIn(page, r.url, r.keys.user);
  const account = page.getByRole('button', { name: /^Account: / });
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(account).toContainText('Simple view');
  await expect(page.getByRole('heading', { name: 'Needs you' })).toBeVisible();
  await expect(navigation.getByRole('group', { name: 'Records' })).toHaveCount(0);
  await expect(navigation.getByRole('link', { name: 'Patients' })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox').fill('add patient');
  await expect(page.getByRole('option', { name: /^Add Patient/ })).toBeVisible();
  await page.keyboard.press('Escape');
  const levels = ['Simple', 'Standard', 'Developer', 'Agent'] as const;
  for (const level of levels) {
    await page.goto(`${r.url}/app/briefing`);
    await expect(page.getByRole('heading', { name: 'Connection instructions' })).toBeVisible();
    await account.click();
    await expect(page.getByRole('menuitemradio', { name: level, exact: true })).toBeChecked();
    await page.keyboard.press('Escape');
    await expect(navigation.getByRole('link', { name: 'Agent briefing' })).toHaveCount(
      level === 'Agent' ? 1 : 0,
    );
    await expect(page.getByRole('button', { name: /^Leave (Developer|Agent) view$/ })).toHaveCount(
      level === 'Developer' || level === 'Agent' ? 1 : 0,
    );
    await page.keyboard.press('ControlOrMeta+.');
  }
  await expect(account).toContainText('Simple view');
  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByRole('option', { name: /Switch to Standard view/ })).toBeVisible();
  await expect(page.getByRole('option', { name: /Switch to Developer view/ })).toBeVisible();
  await expect(page.getByRole('option', { name: /Switch to Agent view/ })).toBeVisible();
  await expect(page.getByRole('option', { name: /^Schema / })).toHaveCount(0);
  await page.getByRole('option', { name: /Switch to Developer view/ }).click();
  await expect(account).toContainText('Developer view');
  await page.reload();
  await expect(account).toContainText('Developer view');
  await signOut(page);
  await signIn(page, r.url, r.keys.reader);
  await expect(account).toContainText('Simple view');
  await signOut(page);
  await signIn(page, r.url, r.keys.other);
  await expect(account).toContainText('Simple view');
  await signOut(page);
  await signIn(page, r.url, r.keys.user);
  await expect(account).toContainText('Developer view');
});

test('Simple Home combines decisions and calendar, keeps paging and remains after the last decision', async ({
  page,
  retainer: r,
}) => {
  for (let i = 0; i < 6; i++) {
    await suggestPhone(r, `Shiri Cohen ${i}`);
  }
  await signIn(page, r.url, r.keys.user);
  await expect(page).toHaveURL(/\/app\/$/);
  await expect(page.getByRole('heading', { name: 'Needs you · 6' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Update number' })).toHaveCount(5);
  await expect(page.getByRole('button', { name: 'Accept selected' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Show more', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Update number' })).toHaveCount(6);
  await page.keyboard.press('a');
  await expect(page.getByRole('button', { name: 'Update number' })).toHaveCount(6);
  for (let i = 6; i > 0; i--) {
    await page.getByRole('button', { name: 'Keep current' }).first().click();
    await expect(page.getByRole('button', { name: 'Keep current' })).toHaveCount(i - 1);
  }
  await expect(page.getByText("You're all caught up")).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Today' })).toBeVisible();
  await expect(page).toHaveURL(/\/app\/$/);
  await page.getByRole('link', { name: 'Open activity' }).click();
  await expect(page).toHaveURL(/home=activity/);
  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('link', { name: 'Home' })
    .click();
  await expect(page.getByRole('heading', { name: 'Needs you' })).toBeVisible();
});

test('Simple Home on a narrow screen keeps the four radio choices reachable', async ({
  page,
  retainer: r,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, r.url, r.keys.user);
  await expect(page.getByRole('heading', { name: 'Today' })).toBeVisible();
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.getByRole('button', { name: /^Account: / }).click();
  for (const level of ['Simple', 'Standard', 'Developer', 'Agent'])
    await expect(page.getByRole('menuitemradio', { name: level, exact: true })).toBeInViewport();
});

test('a failure in a review source leaves Today usable and cannot announce all caught up', async ({
  page,
  retainer: r,
}) => {
  let fail = true;
  await page.route('**/v1/schema/changes?*', async (route) => {
    if (fail)
      return route.fulfill({
        status: 503,
        json: { error: { message: 'Unavailable', code: 'unavailable' } },
      });
    return route.continue();
  });
  await signIn(page, r.url, r.keys.user);
  await expect(page.getByText('Couldn’t load structure changes')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Today' })).toBeVisible();
  await expect(page.getByText("You're all caught up")).toHaveCount(0);
  fail = false;
  await page.getByRole('button', { name: 'Try again' }).first().click();
  await expect(page.getByText("You're all caught up")).toBeVisible();
});

test('expanded structure proposals follow current cursors after a new arrival', async ({
  page,
  retainer: r,
}) => {
  const propose = (i: number) =>
    r.request('/schema/changes', {
      operations: [
        {
          op: 'create_field',
          object: 'patient',
          field: {
            name: `extraField${i}`,
            label: `Extra field ${i}`,
            type: 'text',
            isUnique: true,
          },
        },
      ],
    });
  for (let i = 0; i < 7; i++) await propose(i);
  await signIn(page, r.url, r.keys.user);
  await expect(page.getByRole('heading', { name: 'Needs you · 7' })).toBeVisible();
  await page.getByRole('button', { name: 'Show more' }).click();
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(7);
  await propose(7);
  await refreshVisiblePage(page);
  await expect(page.getByRole('heading', { name: 'Needs you · 8' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(8);
  for (let i = 0; i < 8; i++)
    await expect(
      page.getByRole('heading', { name: new RegExp(`Add a field.*Extra field ${i}`) }),
    ).toBeVisible();
});

test('legacy activity links stay in Activity when filters clear, and Standard Home opens on navigation', async ({
  page,
  retainer: r,
}) => {
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/?q=invoice`);
  const search = page.getByRole('searchbox', { name: /Search activity/ });
  await expect(search).toHaveValue('invoice');
  await search.clear();
  await expect(page).toHaveURL(/home=activity/);
  await expect(search).toBeVisible();
  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('link', { name: 'Home' })
    .click();
  await expect(page.getByRole('heading', { name: 'Needs you' })).toBeVisible();
  await page.getByRole('button', { name: 'Switch to Standard' }).click();
  await expect(page.getByRole('heading', { name: 'Needs you' })).toBeVisible();
  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('link', { name: 'Home' })
    .click();
  await expect(page.getByText('Your workspace story starts here')).toBeVisible();
});

test('a read-only reviewer can see all record and structure decisions with recovery paths', async ({
  page,
  retainer: r,
}) => {
  const patient = await suggestPhone(r, 'Dana Cohen');
  await r.request('/schema/changes', {
    operations: [
      {
        op: 'create_field',
        object: 'patient',
        field: {
          name: 'insuranceProvider',
          label: 'Insurance provider',
          type: 'text',
          isUnique: true,
        },
      },
    ],
  });
  for (const name of ['Noa Levi', 'Noa Levy'])
    await r.request('/objects/patient/records', { values: { name, phones: '+12025550103' } });
  await r.consolidate();
  const removed = await r.request('/objects/patient/records', {
    values: { name: 'Former patient', emails: 'former@example.test' },
  });
  await r.request(`/records/${removed.id}`, undefined, r.keys.user, 'DELETE');
  await r.request('/events', {
    type: 'conversation',
    channel: 'whatsapp',
    title: 'Conversation needing a contact',
    occurredAt: new Date().toISOString(),
    participants: [{ handle: 'former@example.test' }],
  });
  await r.request('/deletion-requests', { recordIds: [patient.id], reason: 'Check this example' });
  await signIn(page, r.url, r.keys.reader);
  await expect(
    page.getByText('Only someone with write access can act on record decisions.'),
  ).toBeVisible();
  await expect(
    page.getByText('Only a workspace admin can act on structure changes.'),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: /Update phone number.*Dana Cohen/ }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: /Add a field.*Insurance provider/ }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Possible duplicate', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('heading', { name: /Delete 1 record/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Who joined this activity?' })).toBeVisible();
  for (const name of ['Update number', 'Approve', 'Compare'])
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  await expect(
    page.getByRole('link', { name: /Open activity.*Conversation needing a contact/ }),
  ).toBeVisible();
});

test('an off-preview suggestion opens at its own card and reports which value won', async ({
  page,
  retainer: r,
}) => {
  let target = '';
  for (let i = 0; i < 7; i++) {
    target = (await suggestPhone(r, `Patient ${i}`)).id;
  }
  const queue = await r.request('/review', undefined, r.keys.user);
  const suggestion = queue.pendingAssertions.find(
    (item: { recordId: string }) => item.recordId === target,
  );
  expect(suggestion).toBeTruthy();
  await r.request(
    `/records/${target}`,
    { values: { phones: '+12025550103' } },
    r.keys.user,
    'PATCH',
  );
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/review?assertion=${suggestion.id}`);
  const card = page.locator(`#review-${suggestion.id}`);
  await expect(card).toBeFocused();
  await expect(card).toBeInViewport();
  await card.getByRole('button', { name: 'Update number' }).click();
  await expect(page.getByText('Accepted; a newer value remains current')).toBeVisible();
  const row = await r.request(`/records/${target}`, undefined, r.keys.user);
  expect(JSON.stringify(row.fields.phones)).toContain('12025550103');
});

test('the view shortcut keeps an open record editor and its unsaved input', async ({
  page,
  retainer: r,
}) => {
  const record = await r.request(
    '/objects/patient/records',
    {
      values: { name: 'Shiri Cohen', jobTitle: 'Current title' },
    },
    r.keys.user,
  );
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/r/${record.id}`);
  await page.getByRole('button', { name: `Edit ${isolatedName('Job title')}` }).click();
  const input = page.getByRole('textbox', { name: 'Job title', exact: true });
  await input.fill('Unfinished draft');
  for (let i = 0; i < 4; i++) {
    await input.press('ControlOrMeta+.');
    await expect(input).toHaveValue('Unfinished draft');
    await expect(input).toBeFocused();
    await expect(page).toHaveURL(new RegExp(`/r/${record.id}$`));
  }
  expect((await r.request(`/records/${record.id}`, undefined, r.keys.user)).fields.jobTitle).toBe(
    'Current title',
  );
});

test('Simple shows actual renamed business lists and removes deprecated lists after refresh', async ({
  page,
  retainer: r,
}) => {
  await r.request(
    '/schema/changes',
    {
      operations: [
        { op: 'update_object', object: 'appointment', labelPlural: 'ביקורים' },
        {
          op: 'create_object',
          object: {
            class: 'event',
            nameSingular: 'memo',
            namePlural: 'memos',
            labelSingular: 'Memo',
            labelPlural: 'Memos',
            fields: [],
          },
        },
      ],
    },
    r.keys.user,
  );
  await signIn(page, r.url, r.keys.user);
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(nav.getByRole('link', { name: 'ביקורים' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Memos' })).toBeVisible();
  await expect(nav.getByRole('group', { name: 'Events' })).toHaveCount(0);
  await nav.getByRole('link', { name: 'Memos' }).click();
  await expect(
    page.getByText('Logged by agents and integrations.', { exact: false }),
  ).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Needs you' })).toBeVisible();
  await r.request(
    '/schema/changes',
    { operations: [{ op: 'delete_object', object: 'memo' }] },
    r.keys.user,
  );
  await refreshVisiblePage(page);
  await expect(nav.getByRole('link', { name: 'Memos' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Switch to Standard' }).click();
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox').fill('home');
  await page.getByRole('option', { name: /^Home / }).click();
  await expect(page.getByText('Your workspace story starts here')).toBeVisible();
});

test.describe('a key workspace awaiting setup', () => {
  test.use({ workspaceTemplate: 'empty' });
  test('preserves the existing setup surface in Simple', async ({ page, retainer: r }) => {
    await signIn(page, r.url, r.keys.user);
    await expect(page.getByRole('button', { name: /^Account: / })).toContainText('Simple view');
    await expect(page.getByText('Your workspace story starts here')).toBeVisible();
    await page
      .getByRole('navigation', { name: 'Main navigation' })
      .getByRole('link', { name: 'Settings' })
      .click();
    await page
      .getByRole('navigation', { name: 'Settings sections' })
      .getByRole('button', { name: 'Schema' })
      .click();
    await expect(page).toHaveURL(/\/schema$/);
    await expect(page.getByRole('button', { name: /^Account: / })).toContainText('Simple view');
  });
});
