import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { openRecordType, signIn, signOut } from './helpers.js';
import { isolatedName } from './localization-helpers.js';

const usd = (dollars: number) => ({ currency: 'USD', amountMicros: dollars * 1_000_000 });

/** What a drag announces to screen readers. */
const announced = (page: Page, text: string) => page.getByRole('status').filter({ hasText: text });

/** Space picks an item up, an arrow carries it to the next target that way, Space drops it. */
async function moveByKeyboard(
  page: Page,
  item: Locator,
  arrow: 'ArrowLeft' | 'ArrowRight',
  from: string,
  to: string,
) {
  const name = await item.getAttribute('aria-label');
  await item.focus();
  await page.keyboard.press('Space');
  await expect(announced(page, `${name} is over ${from}.`)).toHaveCount(1);
  // The drag listens for keys from the task after the pick-up; a person
  // can't press that fast, but a test can.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve)));
  await page.keyboard.press(arrow);
  await expect(announced(page, `${name} is over ${to}.`)).toHaveCount(1);
  await page.keyboard.press('Space');
}

test('searches the workspace with the command palette and keeps list filters in the URL', async ({
  page,
  retainer: r,
}) => {
  await r.request('/objects/person/records', { values: { name: 'Dana Levi', jobTitle: 'CTO' } });
  await r.request('/objects/person/records', { values: { name: 'Other person', jobTitle: 'CEO' } });
  await signIn(page, r.url, r.keys.user);
  await openRecordType(page, 'People');
  await page
    .getByRole('group', { name: 'View controls' })
    .getByRole('button', { name: 'Filter', exact: true })
    .click();
  await page.getByRole('combobox', { name: 'Filter by' }).fill('job');
  await page.getByRole('option', { name: 'Job title' }).click();
  await page.getByLabel('Job title', { exact: true }).fill('CTO');
  await page.getByRole('button', { name: 'Apply filter' }).click();
  await expect(page.getByRole('link', { name: 'Dana Levi' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Other person' })).not.toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Remove filter \u2068Job title\u2069' }),
  ).toBeVisible();
  expect(page.url()).toContain('filter=');
  await page.reload();
  await expect(page.getByRole('link', { name: 'Dana Levi' })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByLabel('Search the workspace').fill('Other');
  await page.getByRole('dialog').getByRole('option').filter({ hasText: 'Other person' }).click();
  await expect(page.getByRole('heading', { name: 'Other person' })).toBeVisible();
});

test('the full-page crumb goes back to the list it came from, past record tabs', async ({
  page,
  retainer: r,
}) => {
  await r.request('/objects/person/records', { values: { name: 'Dana Levi', jobTitle: 'CTO' } });
  await r.request('/objects/person/records', { values: { name: 'Other person', jobTitle: 'CEO' } });
  await signIn(page, r.url, r.keys.user);
  await openRecordType(page, 'People');
  const grid = page.getByRole('region', { name: 'People' });
  await grid.getByRole('button', { name: 'Job title', exact: true }).click();
  await expect(page).toHaveURL(/sort=/);
  const list = page.url();
  const row = grid.getByRole('row', { name: /Dana Levi/ });
  await row.hover();
  await row.getByRole('link', { name: 'Open full page' }).click();
  const heading = page.getByRole('heading', { name: 'Dana Levi', exact: true });
  await expect(heading).toBeVisible();
  await page.getByRole('button', { name: /^Comments/ }).click();
  await expect(page).toHaveURL(/tab=|comments/);
  await heading.locator('..').getByRole('link').click();
  await expect(page).toHaveURL(list);
  await expect(grid.getByRole('link', { name: 'Dana Levi', exact: true })).toBeVisible();
});

test('a narrow records table keeps the name and data visible and preserves its place', async ({
  page,
  retainer: r,
}) => {
  await r.request('/objects/person/records', { values: { name: 'Dana Levi', jobTitle: 'CTO' } });
  await r.request('/objects/person/records', { values: { name: 'Other person', jobTitle: 'CEO' } });
  await signIn(page, r.url, r.keys.user);
  await openRecordType(page, 'People');
  await page.setViewportSize({ width: 320, height: 568 });
  await page
    .getByRole('group', { name: 'View controls' })
    .getByRole('button', { name: 'View tools' })
    .click();
  await page.getByRole('menuitem', { name: 'Filter', exact: true }).click();
  await page.getByRole('combobox', { name: 'Filter by' }).fill('job');
  await page.getByRole('option', { name: 'Job title' }).click();
  await page.getByLabel('Job title', { exact: true }).fill('CTO');
  await page.getByRole('button', { name: 'Apply filter' }).click();
  await expect(page.getByRole('button', { name: 'View tools' })).toHaveAccessibleDescription(
    '1 active filter',
  );
  const grid = page.getByRole('region', { name: 'People' });
  await expect(grid.getByRole('link', { name: 'Other person' })).toHaveCount(0);
  const rowHeader = grid.getByRole('rowheader', { name: /Dana Levi/ });
  const record = rowHeader.getByRole('link', { name: 'Dana Levi' });
  for (const viewport of [
    { width: 320, height: 568 },
    { width: 667, height: 375 },
  ]) {
    await page.setViewportSize(viewport);
    const left = await grid.evaluate((el) => {
      el.scrollLeft = 500;
      return el.scrollLeft;
    });
    expect(left).toBeGreaterThan(0);
    await expect(record).toBeInViewport();
    const [gridBox, headerBox] = await Promise.all([grid.boundingBox(), rowHeader.boundingBox()]);
    expect(
      gridBox && headerBox && gridBox.x + gridBox.width - headerBox.x - headerBox.width,
    ).toBeGreaterThanOrEqual(125);
    // A phone opens the record as a full page; its crumb goes back to the same place.
    await record.click();
    const heading = page.getByRole('heading', { name: 'Dana Levi', exact: true });
    await expect(heading).toBeVisible();
    await heading.locator('..').getByRole('link').click();
    await expect(record).toBeVisible();
    await expect(grid.getByRole('link', { name: 'Other person' })).toHaveCount(0);
    await expect(record).toBeFocused();
    expect(await grid.evaluate((el) => el.scrollLeft)).toBe(left);
    await expect(
      page.getByRole('button', { name: 'Remove filter \u2068Job title\u2069' }),
    ).toBeInViewport();
    expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
  }
});

test('sorts from column headers, resizes columns, and collapses the sidebar', async ({
  page,
  retainer: r,
}) => {
  for (const [name, jobTitle] of [
    ['Bravo person', 'B title'],
    ['Alpha person', 'C title'],
    ['Charlie person', 'A title'],
  ])
    await r.request('/objects/person/records', { values: { name, jobTitle } });
  await signIn(page, r.url, r.keys.user);
  await openRecordType(page, 'People');
  const grid = page.getByRole('region', { name: 'People' });
  const header = grid.getByRole('columnheader', { name: 'Job title' });
  await page.setViewportSize({ width: 1000, height: 900 });
  await header.scrollIntoViewIfNeeded();
  const left = await grid.evaluate((element) => element.scrollLeft);
  await header.getByRole('button').click();
  await expect(header).toHaveAttribute('aria-sort', 'ascending');
  await expect(grid.getByRole('link', { name: / person$/ })).toHaveText([
    'Charlie person',
    'Bravo person',
    'Alpha person',
  ]);
  await expect(header.getByRole('button')).toBeFocused();
  expect(await grid.evaluate((element) => element.scrollLeft)).toBe(left);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await header.getByRole('button').click();
  await expect(header).toHaveAttribute('aria-sort', 'descending');
  await expect(grid.getByRole('link', { name: / person$/ }).first()).toHaveText('Alpha person');
  await header.getByRole('button').click();
  await expect(header).not.toHaveAttribute('aria-sort', /.+/);
  expect(page.url()).not.toContain('sort=');

  const resize = grid.getByRole('separator', { name: 'Resize \u2068Job title\u2069' });
  const before = Number(await resize.getAttribute('aria-valuenow'));
  await resize.focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(resize).toHaveAttribute('aria-valuenow', String(before + 32));
  await page.reload();
  await expect(
    page.getByRole('separator', { name: 'Resize \u2068Job title\u2069' }),
  ).toHaveAttribute('aria-valuenow', String(before + 32));

  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  await expect(page.getByRole('button', { name: 'Expand sidebar' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Expand sidebar' })).toBeVisible();
  await page.getByRole('link', { name: /^Home/ }).click();
  await page.getByRole('link', { name: /^Needs review/ }).click();
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
});

test('selects rows in a list to delete them together or merge two', async ({
  page,
  retainer: r,
}) => {
  const change = await r.request('/schema/changes', {
    operations: [
      {
        op: 'create_field',
        object: 'person',
        field: {
          name: 'employer',
          label: 'Employer',
          type: 'relation',
          settings: {
            targetObject: 'company',
            inverseField: 'staff',
            relationCardinality: 'many_to_one',
            onDelete: 'cascade',
          },
        },
      },
    ],
  });
  expect(change.status).toBe('applied');
  const company = async (name: string) =>
    (await r.request('/objects/company/records', { values: { name } })).record.id as string;
  const one = await company('One'),
    two = await company('Two');
  await company('Three');
  for (const [name, employer] of [
    ['Dana Levi', one],
    ['Avi Katz', two],
    ['Noa Cohen', two],
  ])
    await r.request('/objects/person/records', { values: { name, employer } });

  await signIn(page, r.url, r.keys.user);
  await openRecordType(page, 'Companies');
  const grid = page.getByRole('region', { name: 'Companies' });
  await grid.getByRole('checkbox', { name: 'Select \u2068One\u2069' }).check();
  await grid.getByRole('checkbox', { name: 'Select \u2068Two\u2069' }).check();
  await expect(page.getByText('2 selected')).toBeVisible();
  // Checking a box selects; it does not open the record.
  expect(new URL(page.url()).searchParams.get('record')).toBeNull();
  await expect(
    grid.getByRole('checkbox', { name: 'Select all rows on this page' }),
  ).toHaveJSProperty('indeterminate', true);
  await page.screenshot({ path: '/tmp/retainer-web-list-selection.png' });

  // The warning counts what both deletes cascade to, once each.
  await page.getByRole('button', { name: `Delete 2 ${isolatedName('Companies')}…` }).click();
  const confirm = page.getByRole('dialog', { name: `Delete 2 ${isolatedName('Companies')}?` });
  await expect(
    confirm.getByText(`Deleting them also deletes 3 ${isolatedName('People')} linked to them.`),
  ).toBeVisible();
  await confirm
    .getByRole('button', { name: `Delete 2 ${isolatedName('Companies')}`, exact: true })
    .click();
  await expect(
    page.getByText(`Deleted 2 ${isolatedName('Companies')} and 3 linked records.`),
  ).toBeVisible();
  await expect(grid.getByRole('link', { name: 'Three' })).toBeVisible();
  await expect(grid.getByRole('link', { name: 'One' })).not.toBeVisible();
  await expect(page.getByText('2 selected')).not.toBeVisible();
  expect((await r.request(`/objects/person/query`, {})).records).toHaveLength(0);

  // Exactly two selected offers a merge.
  const older = (await r.request('/objects/person/records', { values: { name: 'Yael Mizrahi' } }))
    .record;
  const newer = (await r.request('/objects/person/records', { values: { name: 'Yael Mizrachi' } }))
    .record;
  await openRecordType(page, 'People');
  const people = page.getByRole('region', { name: 'People' });
  await people.getByRole('checkbox', { name: 'Select all rows on this page' }).check();
  await expect(page.getByText('2 selected')).toBeVisible();
  await page.getByRole('button', { name: 'Merge…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Merge duplicate records' });
  await dialog.getByRole('button', { name: 'Merge records' }).click();
  await expect(page.getByText('Merged Yael Mizrachi into')).toBeVisible();
  await expect(people.getByRole('link', { name: /^Yael/ })).toHaveCount(1);
  expect((await r.request(`/records/${newer.id}`)).id).toBe(older.id);
});

test('aligns the footer on a wide grid and edits a cell in place', async ({
  page,
  retainer: r,
}) => {
  await page.setViewportSize({ width: 900, height: 800 });
  await r.request('/objects/person/records', { values: { name: 'Dana Levi', jobTitle: 'CTO' } });
  await r.request('/objects/person/records', { values: { name: 'Noa Cohen', jobTitle: 'CFO' } });
  const avi = (await r.request('/objects/person/records', { values: { name: 'Avi Katz' } })).record;
  await signIn(page, r.url, r.keys.user);
  await openRecordType(page, 'People');
  const grid = page.getByRole('region', { name: 'People' });
  await expect(page.getByText('1–3 of 3')).toBeVisible();

  await expect(grid.getByRole('button', { name: /^Calculate / })).toHaveCount(0);
  const scrollLeft = await grid.evaluate((el) => {
    el.scrollLeft = 64;
    return el.scrollLeft;
  });
  expect(scrollLeft).toBeGreaterThan(0);
  const accountFooter = page.getByRole('button', { name: /^Account:/ }).locator('..');
  const gridFooter = page.locator('footer').filter({ hasText: '1–3 of 3' });
  await expect(accountFooter).toBeVisible();
  const accountTop = (await accountFooter.boundingBox())?.y;
  expect((await gridFooter.boundingBox())?.y).toBe(accountTop);
  await grid.evaluate((el) => {
    el.scrollLeft = 0;
  });

  // The pencil edits in place without opening the record.
  const row = grid.getByRole('row').filter({ hasText: 'Avi Katz' });
  await row.hover();
  await row
    .getByRole('button', {
      name: `Edit ${isolatedName(`${isolatedName('Job title')} of ${isolatedName('Avi Katz')}`)}`,
    })
    .click();
  const input = page.getByRole('textbox', { name: 'Job title', exact: true });
  await expect(input).toBeFocused();
  await page.screenshot({ path: '/tmp/retainer-web-grid-edit.png' });
  await input.fill('CEO');
  await input.press('Enter');
  await expect(input).not.toBeVisible();
  await expect(row.getByText('CEO', { exact: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.get('record')).toBeNull();
  expect((await r.request(`/records/${avi.id}`)).fields.jobTitle).toBe('CEO');

  // Escape drops a draft.
  await row.hover();
  await row
    .getByRole('button', {
      name: `Edit ${isolatedName(`${isolatedName('Job title')} of ${isolatedName('Avi Katz')}`)}`,
    })
    .click();
  await input.fill('Discarded');
  await page.keyboard.press('Escape');
  await expect(input).not.toBeVisible();
  await expect(row.getByText('CEO', { exact: true })).toBeVisible();
});

test('explains field labels, edits table cells, and copies contact values', async ({
  page,
  context,
  retainer: r,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: r.url });
  const { record } = await r.request('/objects/person/records', {
    values: {
      name: 'Avi Katz',
      jobTitle: 'CTO',
      emails: { primary: 'avi@example.test', additional: ['other@example.test'] },
    },
  });
  await signIn(page, r.url, r.keys.user);
  await openRecordType(page, 'People');
  const grid = page.getByRole('region', { name: 'People' });
  const header = grid.getByRole('columnheader', { name: /^Emails\b/ });
  await header.getByText('Emails', { exact: true }).hover();
  await expect(page.getByRole('tooltip')).toHaveText(
    'Unique: an email identifies exactly one person.',
  );
  await page.keyboard.press('Escape');

  const row = grid.getByRole('row').filter({ hasText: 'Avi Katz' });
  const email = row.getByRole('cell').filter({ hasText: 'avi@example.test' });
  const copy = email.getByRole('button', {
    name: `Copy ${isolatedName(`${isolatedName('Emails')} of ${isolatedName('Avi Katz')}`)}`,
  });
  await expect(copy).toHaveCSS('opacity', '0');
  await email.hover();
  await expect(copy).toHaveCSS('opacity', '1');
  await copy.click();
  await expect(copy.locator('..').getByRole('status')).toHaveText('Copied');
  await expect
    .poll(() => page.evaluate<string>('navigator.clipboard.readText()'))
    .toBe('avi@example.test');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  const jobTitle = row.getByRole('cell', { name: /CTO/ });
  const pencil = jobTitle.getByRole('button', {
    name: `Edit ${isolatedName(`${isolatedName('Job title')} of ${isolatedName('Avi Katz')}`)}`,
  });
  await expect(pencil).toHaveCSS('opacity', '0');
  await jobTitle.getByText('CTO', { exact: true }).click();
  const input = page.getByRole('textbox', { name: 'Job title', exact: true });
  await expect(input).toBeFocused();
  await input.fill('CEO');
  await input.press('Enter');
  await expect(row.getByText('CEO', { exact: true })).toBeVisible();
  expect((await r.request(`/records/${record.id}`)).fields.jobTitle).toBe('CEO');

  await row.getByRole('link', { name: 'Avi Katz' }).click();
  const sheet = page.getByRole('dialog', { name: 'Avi Katz' });
  await sheet.getByText('Emails', { exact: true }).focus();
  // Focus from script after a click opens no tooltip, so arrive by keyboard.
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('tooltip')).toHaveText(
    'Unique: an email identifies exactly one person.',
  );
});

test('copies a primary link used as a record label and still opens the record', async ({
  page,
  context,
  retainer: r,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: r.url });
  const change = await r.request(
    '/schema/changes',
    {
      operations: [
        {
          op: 'create_object',
          object: {
            nameSingular: 'site',
            namePlural: 'sites',
            labelSingular: 'Site',
            labelPlural: 'Sites',
            labelField: 'website',
            fields: [{ name: 'website', label: 'Website', type: 'links' }],
          },
        },
      ],
    },
    r.keys.user,
  );
  expect(change.status).toBe('applied');
  const url = 'https://example.test/docs';
  const { record } = await r.request('/objects/site/records', { values: { website: url } });
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/o/site`);
  const grid = page.getByRole('region', { name: 'Sites' });
  const cell = grid.getByRole('rowheader').filter({ hasText: url });
  await cell.hover();
  await cell
    .getByRole('button', {
      name: `Copy ${isolatedName(`${isolatedName('Website')} of ${isolatedName(url)}`)}`,
    })
    .click();
  await expect.poll(() => page.evaluate<string>('navigator.clipboard.readText()')).toBe(url);
  expect(new URL(page.url()).searchParams.get('record')).toBeNull();
  await cell.getByRole('link', { name: url }).click();
  await expect(page.getByRole('dialog', { name: url })).toBeVisible();
  expect(new URL(page.url()).searchParams.get('record')).toBe(record.id);
});

test('finds records, facts and events across objects with the command palette', async ({
  page,
  retainer: r,
}) => {
  const dana = (await r.request('/objects/person/records', { values: { name: 'Dana Levi' } }))
    .record;
  await r.request('/objects/company/records', { values: { name: 'Levi Logistics' } });
  const event = await r.request('/events', {
    type: 'conversation',
    channel: 'phone',
    fields: { medium: 'call' },
    occurredAt: '2026-10-20T10:00:00Z',
    title: 'Quarterly pricing review',
    participants: [{ recordId: dana.id }],
  });
  await r.request(`/records/${dana.id}/facts`, {
    text: 'Wants quarterly invoices',
    source: event.id,
  });
  await signIn(page, r.url, r.keys.user);
  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Search and commands' });
  await palette.getByLabel('Search the workspace').fill('Levi');
  await expect(palette.getByRole('option').filter({ hasText: 'Dana Levi' })).toContainText(
    'Person',
  );
  await expect(palette.getByRole('option').filter({ hasText: 'Levi Logistics' })).toContainText(
    'Company',
  );
  await palette.getByLabel('Search the workspace').fill('quarterly');
  await expect(
    palette.getByRole('option').filter({ hasText: 'Quarterly pricing review' }),
  ).toBeVisible();
  await palette.getByRole('option').filter({ hasText: 'Wants quarterly invoices' }).click();
  await expect(page.getByRole('heading', { name: 'Dana Levi' })).toBeVisible();
  expect(page.url()).toContain('tab=facts');
  await expect(page.getByText('Wants quarterly invoices')).toBeVisible();
});

test.describe('Sales workspace', () => {
  test.use({ workspaceTemplate: 'sales' });

  test('sorts a money column from its heading with missing values last', async ({
    page,
    retainer: r,
  }) => {
    await r.request('/objects/deal/records', { values: { name: 'Expansion', amount: usd(10) } });
    await r.request('/objects/deal/records', { values: { name: 'Unscoped' } });
    await r.request('/objects/deal/records', { values: { name: 'Pilot', amount: usd(9) } });
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/o/deals`);

    const grid = page.getByRole('region', { name: 'Deals' });
    const header = grid.getByRole('columnheader', { name: 'Amount' });
    const deals = grid.getByRole('link', { name: /^(Expansion|Unscoped|Pilot)$/ });
    await header.getByRole('button').click();
    await expect(header).toHaveAttribute('aria-sort', 'ascending');
    await expect(deals).toHaveText(['Pilot', 'Expansion', 'Unscoped']);
    await header.getByRole('button').click();
    await expect(header).toHaveAttribute('aria-sort', 'descending');
    await expect(deals).toHaveText(['Expansion', 'Pilot', 'Unscoped']);
  });

  test('saves a board view, totals its columns, and moves a card from the keyboard', async ({
    page,
    retainer: r,
  }) => {
    for (const [name, stage, amount] of [
      ['Acme renewal', 'lead', 10_000],
      ['Globex pilot', 'lead', 5_000],
      ['Hooli platform', 'qualified', 20_000],
    ] as const)
      await r.request('/objects/deal/records', { values: { name, stage, amount: usd(amount) } });
    await r.request('/objects/deal/records', { values: { name: 'Unscoped inbound' } });
    await signIn(page, r.url, r.keys.user);
    // By the plural name, which the address also takes; views are the object's either way.
    await page.goto(`${r.url}/app/o/deals`);

    await page.getByRole('button', { name: 'Add view' }).click();
    await page.getByRole('menuitem', { name: 'New view…' }).click();
    const dialog = page.getByRole('dialog', { name: 'New view' });
    await dialog.getByRole('textbox', { name: 'Name' }).fill('Pipeline');
    await dialog.getByRole('button', { name: 'Board', exact: true }).click();
    // The object's only single select is the default.
    await expect(dialog.getByRole('button', { name: /^Group by/ })).toContainText('Stage');
    await dialog.getByRole('button', { name: 'Create view' }).click();
    await expect(dialog).not.toBeVisible();
    await expect(page.getByRole('button', { name: 'View: Pipeline' })).toBeVisible();
    const viewId = new URL(page.url()).searchParams.get('view');
    expect(viewId).toBeTruthy();

    await expect(page.getByRole('region', { name: 'Lead, 2' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Qualified, 1' })).toBeVisible();
    await expect(
      page.getByRole('region', { name: `No ${isolatedName('Stage')}, 1` }),
    ).toBeVisible();

    // A column total is a view setting, saved for everyone.
    await page.getByRole('button', { name: 'Board options' }).click();
    await page.getByRole('button', { name: /^Column total/ }).click();
    await page.getByRole('option', { name: 'Sum of Amount' }).click();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('region', { name: 'Lead, 2' })).toContainText('Sum');
    expect((await r.request(`/views/${viewId}`)).groupAggregate).toBeNull();
    await page.getByRole('button', { name: 'Save view', exact: true }).click();
    await expect
      .poll(async () => (await r.request(`/views/${viewId}`)).groupAggregate)
      .toEqual({ field: 'amount', op: 'sum' });

    await moveByKeyboard(
      page,
      page.getByRole('button', { name: 'Globex pilot' }),
      'ArrowRight',
      'the Lead column',
      'the Qualified column',
    );
    await expect(page.getByRole('region', { name: 'Qualified, 2' })).toContainText('Globex pilot');
    await expect(page.getByRole('region', { name: 'Lead, 1' })).toBeVisible();
    // The card moves at once; the write lands just after.
    await expect
      .poll(async () => {
        const found = await r.request('/objects/deal/query', {
          filter: { name: { eq: 'Globex pilot' } },
        });
        return [found.records[0].fields.stage, found.records[0].updatedBy];
      })
      .toEqual(['qualified', { type: 'user', id: 'dana' }]);
    const card = page.getByRole('button', { name: 'Globex pilot' });
    await card.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Globex pilot' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Globex pilot' })).toBeHidden();
    await expect(card).toBeFocused();
    await page.screenshot({ path: '/tmp/retainer-web-board.png' });

    // Coming back to the object opens the view used last.
    await openRecordType(page, 'People');
    await openRecordType(page, 'Deals');
    await expect(page.getByRole('button', { name: 'View: Pipeline' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Qualified, 2' })).toBeVisible();
  });

  test('places records on a calendar and moves one to another day', async ({
    page,
    retainer: r,
  }) => {
    await r.request('/objects/deal/records', {
      values: { name: 'Acme renewal', closeDate: '2026-03-11' },
    });
    await r.request('/objects/deal/records', { values: { name: 'Undated deal' } });
    const view = await r.request(
      '/objects/deal/views',
      { name: 'Closing', kind: 'calendar', dateField: 'closeDate' },
      r.keys.user,
    );
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/o/deal?view=${view.id}&month=2026-03`);
    await expect(page.getByText('March 2026')).toBeVisible();
    await expect(page.getByText(`1 without a ${isolatedName('Close date')}`)).toBeVisible();
    const day = (label: string) =>
      page.getByRole('heading', { name: label, exact: true }).locator('..');
    const entry = day('Wednesday, March 11').getByRole('button', { name: 'Acme renewal' });
    await expect(entry).toBeVisible();

    await moveByKeyboard(page, entry, 'ArrowRight', 'Wednesday, March 11', 'Thursday, March 12');
    await expect(
      day('Thursday, March 12').getByRole('button', { name: 'Acme renewal' }),
    ).toBeVisible();
    await expect
      .poll(async () => {
        const found = await r.request('/objects/deal/query', {
          filter: { name: { eq: 'Acme renewal' } },
        });
        return found.records[0].fields.closeDate;
      })
      .toBe('2026-03-12');
    await expect(page.getByRole('dialog')).not.toBeVisible();

    // Clicking an entry opens the record; the month is in the address.
    const movedEntry = page.getByRole('button', { name: 'Acme renewal' });
    await movedEntry.click();
    await expect(page.getByRole('dialog', { name: 'Acme renewal' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Acme renewal' })).toBeHidden();
    await expect(movedEntry).toBeFocused();
    const nextMonth = page.getByRole('button', { name: 'Next month' });
    const position = await nextMonth.boundingBox();
    await nextMonth.click();
    await expect(page.getByText('April 2026')).toBeVisible();
    expect(await nextMonth.boundingBox()).toEqual(position);
    expect(new URL(page.url()).searchParams.get('month')).toBe('2026-04');
    await page.screenshot({ path: '/tmp/retainer-web-calendar.png' });
  });

  test('moves a record from a busy day\'s "more" panel', async ({ page, retainer: r }) => {
    for (const name of ['Alpha deal', 'Beta deal', 'Gamma deal', 'Delta deal']) {
      await r.request('/objects/deal/records', { values: { name, closeDate: '2026-03-11' } });
    }
    const view = await r.request(
      '/objects/deal/views',
      { name: 'Closing', kind: 'calendar', dateField: 'closeDate' },
      r.keys.user,
    );
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/o/deal?view=${view.id}&month=2026-03`);
    const day = (label: string) =>
      page.getByRole('heading', { name: label, exact: true }).locator('..');
    // Three fit; the day shows two and "2 more".
    const more = day('Wednesday, March 11').getByRole('button', { name: '2 more' });
    await more.click();
    const panel = page.getByRole('dialog', { name: 'Wednesday, March 11' });
    const last = panel.getByRole('button', { name: 'Delta deal' });
    await expect(last).toBeVisible();
    await last.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Delta deal' })).toBeVisible();
    await expect(panel).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
    await more.click();

    // From the keyboard it starts over its own day, not the days the panel covers.
    await moveByKeyboard(page, last, 'ArrowRight', 'Wednesday, March 11', 'Thursday, March 12');
    await expect(
      day('Thursday, March 12').getByRole('button', { name: 'Delta deal' }),
    ).toBeVisible();
    await expect
      .poll(async () => {
        const found = await r.request('/objects/deal/query', {
          filter: { name: { eq: 'Delta deal' } },
        });
        return found.records[0].fields.closeDate;
      })
      .toBe('2026-03-12');
  });
});

test('keeps a changed filter as unsaved until the view is saved or reset', async ({
  page,
  retainer: r,
}) => {
  await r.request('/objects/person/records', { values: { name: 'Dana Levi', jobTitle: 'CTO' } });
  await r.request('/objects/person/records', { values: { name: 'Noa Cohen', jobTitle: 'CFO' } });
  const view = await r.request(
    '/objects/person/views',
    { name: 'Executives', kind: 'table', filter: { jobTitle: { eq: 'CTO' } } },
    r.keys.user,
  );
  const grid = page.getByRole('region', { name: 'People' });
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/o/person?view=${view.id}`);
  await expect(grid.getByText('Dana Levi')).toBeVisible();
  await expect(grid.getByText('Noa Cohen')).not.toBeVisible();
  await expect(page.getByRole('button', { name: 'Save view' })).not.toBeVisible();

  // A filter in the address runs over the view's, and can be reset or saved.
  // The router writes a JSON string param as a quoted string.
  const changed = `${r.url}/app/o/person?view=${view.id}&filter=${encodeURIComponent(
    JSON.stringify(JSON.stringify({ jobTitle: { eq: 'CFO' } })),
  )}`;
  await page.goto(changed);
  await expect(grid.getByText('Noa Cohen')).toBeVisible();
  await expect(grid.getByText('Dana Levi')).not.toBeVisible();
  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  await expect(grid.getByText('Dana Levi')).toBeVisible();
  await expect.poll(() => new URL(page.url()).searchParams.get('filter')).toBeNull();

  await page.goto(changed);
  await page.getByRole('button', { name: 'Save view' }).click();
  await expect(page.getByRole('button', { name: 'Save view' })).not.toBeVisible();
  await expect(grid.getByText('Noa Cohen')).toBeVisible();
  await expect.poll(() => new URL(page.url()).searchParams.get('filter')).toBeNull();
  expect((await r.request(`/views/${view.id}`)).filter).toEqual({ jobTitle: { eq: 'CFO' } });

  // A reader runs the view but cannot change or save it.
  await signOut(page);
  await signIn(page, r.url, r.keys.reader);
  await page.goto(changed);
  await expect(grid.getByText('Noa Cohen')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save view' })).not.toBeVisible();
  await page.getByRole('button', { name: 'View: Executives' }).click();
  await expect(page.getByRole('menuitem', { name: 'New view…' })).not.toBeVisible();
});

test('fits as many of a list as its column holds, and counts the rest', async ({
  page,
  retainer: r,
}) => {
  const [first, ...additional] = [
    'ada.one@example.test',
    'ada.two@example.test',
    'ada.three@example.test',
  ] as const;
  const emails = [first, ...additional];
  await r.request('/objects/person/records', {
    values: { name: 'Ada person', emails: { primary: first, additional } },
  });
  await signIn(page, r.url, r.keys.user);
  await openRecordType(page, 'People');
  const grid = page.getByRole('region', { name: 'People' });
  const row = grid.getByRole('row').filter({ hasText: 'Ada person' });
  const cell = row.getByRole('cell').filter({ hasText: first });
  const resize = grid.getByRole('separator', { name: 'Resize \u2068Emails\u2069' });

  // Narrow: one address and a count of the rest, all on one line.
  const narrow = Number(await resize.getAttribute('aria-valuenow'));
  await expect(cell.getByText(additional[0])).toHaveCount(0);
  await expect(cell.getByText('+2', { exact: true })).toBeVisible();
  const lineHeight = (await cell.boundingBox())?.height;

  // Wider: every address, and no count.
  await resize.focus();
  for (let i = 0; i < 30; i++) await page.keyboard.press('ArrowRight');
  await expect(resize).not.toHaveAttribute('aria-valuenow', String(narrow));
  for (const email of emails) await expect(cell.getByText(email)).toBeVisible();
  await expect(cell.getByText(/^\+\d+$/)).toHaveCount(0);
  expect((await cell.boundingBox())?.height).toBe(lineHeight);

  // Narrower than one address: it is cut short with an ellipsis, not clipped.
  for (let i = 0; i < 60; i++) await page.keyboard.press('ArrowLeft');
  const cut = cell.getByText(first);
  await expect(cut).toHaveCSS('text-overflow', 'ellipsis');
  expect(await cut.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);

  // On the record itself every address shows, and long ones wrap.
  await grid.getByRole('link', { name: 'Ada person' }).click();
  const sheet = page.getByRole('dialog', { name: 'Ada person' });
  for (const email of emails) await expect(sheet.getByText(email)).toBeVisible();
  await expect(sheet.getByText(first)).toHaveCSS('white-space', 'normal');
});

test('text uses resized column width and supports persistent two-line rows', async ({
  page,
  retainer: r,
}, testInfo) => {
  const title =
    'Follow-up meeting with Shir on GTM Teardown feedback and the next steps for our conference presentation';
  const hebrew = 'לתאם פגישה עם הצוות ולעבור על התוצאות של המצגת והצעדים הבאים לקראת הכנס הבא';
  for (const text of [title, hebrew, 'X'.repeat(180)])
    await r.request('/objects/task/records', { values: { title: text, status: 'todo' } });
  await signIn(page, r.url, r.keys.user);
  await openRecordType(page, 'Tasks');
  const grid = page.getByRole('region', { name: 'Tasks', exact: true });
  const text = grid.getByText(title, { exact: true });
  const size = () =>
    text.evaluate((el) => {
      const box = el.closest('a')?.lastElementChild ?? el;
      return {
        width: box.getBoundingClientRect().width,
        height: box.getBoundingClientRect().height,
      };
    });
  await expect(text).toBeVisible();
  const compact = await size();
  expect(compact.height).toBeLessThanOrEqual(20);
  const resize = page.getByRole('separator', { name: 'Resize \u2068Title\u2069', exact: true });
  await resize.focus();
  for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowRight');
  await expect.poll(async () => (await size()).width).toBeGreaterThan(compact.width + 100);
  await resize.focus();
  for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowLeft');
  await page.screenshot({ path: testInfo.outputPath('compact.png') });
  await page.getByRole('button', { name: 'Columns and row height' }).click();
  await page.getByRole('button', { name: '2 lines', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await size()).height).toBe(40);
  for (const value of [hebrew, 'X'.repeat(180)])
    await expect
      .poll(() =>
        grid.getByText(value, { exact: true }).evaluate((el) => el.getBoundingClientRect().height),
      )
      .toBe(40);
  await page.screenshot({ path: testInfo.outputPath('expanded.png') });
  await page.reload();
  await page.getByRole('button', { name: 'Columns and row height' }).click();
  await expect(page.getByRole('button', { name: '2 lines', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await size()).height).toBe(40);
  await openRecordType(page, 'People');
  await page.getByRole('button', { name: 'Columns and row height' }).click();
  await expect(page.getByRole('button', { name: '1 line', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.keyboard.press('Escape');
  await openRecordType(page, 'Tasks');
  await page.getByRole('button', { name: 'Columns and row height' }).click();
  await expect(page.getByRole('button', { name: '2 lines', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.keyboard.press('Escape');
  await grid.getByRole('checkbox', { name: `Select \u2068${title}\u2069`, exact: true }).check();
  await expect(
    grid.getByRole('checkbox', { name: `Select \u2068${title}\u2069`, exact: true }),
  ).toBeChecked();
  await grid.getByRole('checkbox', { name: `Select \u2068${title}\u2069`, exact: true }).uncheck();
  await page.getByRole('button', { name: 'Columns and row height' }).click();
  await page.getByRole('button', { name: '3 lines', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect
    .poll(() =>
      grid
        .getByText('X'.repeat(180), { exact: true })
        .evaluate((el) => el.getBoundingClientRect().height),
    )
    .toBe(60);
  await page.getByRole('button', { name: 'Columns and row height' }).click();
  await page.getByRole('button', { name: '1 line', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await size()).height).toBe(compact.height);
  await grid.getByRole('link', { name: title, exact: true }).click();
  await expect(
    page.getByRole('dialog').getByRole('heading', { name: title, exact: true }),
  ).toBeVisible();
});
