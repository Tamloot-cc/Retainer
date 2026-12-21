import { expect, test } from './fixtures.js';
import { captureSimple, selectViewLevel as level, signIn } from './helpers.js';
import { isolatedName } from './localization-helpers.js';

test.use({ workspaceTemplate: 'sales' });

test('Simple search intersects saved and temporary terms across every layout and preserves the Standard draft', async ({
  page,
  retainer: r,
}) => {
  const { record: workshop } = await r.request('/objects/company/records', {
    values: { name: 'Harbor Workshop' },
  });
  const create = (name: string, stage: string, closeDate?: string) =>
    r.request('/objects/deal/records', {
      values: {
        name,
        stage,
        ...(stage === 'qualified' && { company: workshop.id }),
        ...(closeDate && { closeDate }),
      },
    });
  await create('Implant Shiri March', 'qualified', '2030-03-15');
  await create('Implant Shiri undated', 'qualified');
  await create('Implant Shiri second', 'qualified', '2030-03-19');
  await create('Z Implant only lead', 'lead');
  await create('Implant only', 'qualified', '2030-03-16');
  await create('Shiri only', 'qualified', '2030-03-17');
  await create('Other business', 'qualified', '2030-03-18');
  // A matching row lies beyond the first page, and typed results also have a second page.
  for (let i = 0; i < 50; i++)
    await create(`Z Implant Shiri ${String(i).padStart(2, '0')}`, 'lead');
  const saved = await Promise.all(
    [
      { name: 'Table search', kind: 'table' },
      { name: 'Grouped search', kind: 'table', groupBy: 'stage' },
      { name: 'Board search', kind: 'board', groupBy: 'stage' },
      { name: 'Calendar search', kind: 'calendar', dateField: 'closeDate' },
    ].map((layout) =>
      r.request('/objects/deal/views', {
        ...layout,
        search: 'implant',
        filter:
          layout.kind === 'board'
            ? { company: { eq: workshop.id } }
            : { stage: { in: ['lead', 'qualified'] } },
        sort: [{ field: 'name', direction: 'asc' }],
      }),
    ),
  );
  await signIn(page, r.url, r.keys.user);
  await level(page, 'Simple');
  const open = async (i: number, stage: 'qualified' | 'lead' | null = 'qualified') => {
    const params = new URLSearchParams({ view: saved[i].id, month: '2030-03' });
    if (stage) params.set('filter', JSON.stringify(JSON.stringify({ stage: { eq: stage } })));
    await page.goto(`${r.url}/app/o/deal?${params}`);
    // Simple opens its search from the toolbar button, like Standard.
    await page.getByRole('button', { name: 'Search this view' }).click();
    await expect(page.getByRole('searchbox', { name: 'Search this view' })).toHaveValue('');
  };
  const query = page.getByRole('searchbox', { name: 'Search this view' });
  // An empty search closes on blur, as in Standard; reopen it from the toolbar.
  const type = async (text: string) => {
    if (!(await query.isVisible()))
      await page.getByRole('button', { name: 'Search this view' }).click();
    await query.fill(text);
  };
  const row = (name: string) => page.getByRole('link', { name, exact: true });

  await open(0, null);
  await expect(page.getByText('1–50 of 55', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByText('51–55 of 55', { exact: true })).toBeVisible();
  await type('Shiri');
  await expect(page.getByText('1–50 of 53', { exact: true })).toBeVisible();
  await expect(row('Implant only')).toHaveCount(0);
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByText('51–53 of 53', { exact: true })).toBeVisible();
  await type('');
  await expect(page.getByText('1–50 of 55', { exact: true })).toBeVisible();

  await open(0);
  // A filter from the link narrows the saved view, so Simple says so.
  await expect(page.getByRole('region', { name: 'Active filters' })).toContainText('Qualified');
  await expect(row('Implant only')).toBeVisible();
  await type('Shiri');
  await expect(row('Implant Shiri March')).toBeVisible();
  await expect(row('Implant only')).toHaveCount(0);
  await expect(row('Shiri only')).toHaveCount(0);
  await expect(page.getByText('1–3 of 3', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Filter', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Columns and row height' })).toHaveCount(0);
  await captureSimple(page, 'simple-saved-search', 'desktop');

  await level(page, 'Standard');
  await expect(page.getByRole('searchbox', { name: 'Additional search' })).toHaveValue('Shiri');
  await expect(row('Implant only')).toHaveCount(0);
  await page.getByRole('searchbox', { name: 'Search this view' }).fill('March');
  await expect(row('Implant Shiri March')).toBeVisible();
  await expect(row('Implant Shiri undated')).toHaveCount(0);
  for (const view of ['Developer', 'Agent'] as const) {
    await level(page, view);
    await expect(page.getByRole('searchbox', { name: 'Additional search' })).toHaveValue('Shiri');
    await expect(page.getByRole('searchbox', { name: 'Search this view' })).toHaveValue('March');
    await expect(row('Implant Shiri March')).toBeVisible();
    await expect(row('Implant Shiri undated')).toHaveCount(0);
  }
  await level(page, 'Simple');
  await expect(query).toHaveValue('Shiri');
  await expect(row('Implant Shiri March')).toBeVisible();
  await expect(row('Implant Shiri undated')).toHaveCount(0);
  await type('');
  await expect(row('Implant Shiri March')).toBeVisible();
  await level(page, 'Standard');
  await expect(page.getByRole('searchbox', { name: 'Search this view' })).toHaveValue('March');
  await expect(page.getByRole('button', { name: 'Save view', exact: true })).toBeVisible();
  await expect(page).toHaveURL(/filter=/);
  await level(page, 'Simple');

  await open(1);
  await expect(page.getByText('4 records', { exact: true })).toBeVisible();
  await type('Shiri');
  await expect(page.getByText('3 records', { exact: true })).toBeVisible();
  await expect(row('Implant Shiri March')).toBeVisible();
  await expect(row('Implant only')).toHaveCount(0);

  // A saved view's own filters stay out of the toolbar, as in Standard.
  await open(2, null);
  await expect(page.getByRole('region', { name: 'Active filters' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Qualified, 4' })).toBeVisible();
  await type('Shiri');
  await expect(page.getByRole('region', { name: 'Qualified, 3' })).toContainText(
    'Implant Shiri March',
  );
  await expect(page.getByRole('button', { name: 'Implant only', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Shiri only', exact: true })).toHaveCount(0);
  await captureSimple(page, 'simple-saved-board', 'desktop');

  // Subsequent group and board pages keep both terms, including when the URL narrows the view.
  await open(1, 'lead');
  await type('Shiri');
  const group = page
    .locator('details')
    .filter({ has: page.getByText('Lead · 50', { exact: true }) });
  await expect(group).toBeVisible();
  await expect(row('Z Implant Shiri 49')).toHaveCount(0);
  await group.getByRole('button', { name: 'Show more' }).click();
  await expect(row('Z Implant Shiri 49')).toBeVisible();
  await expect(row('Z Implant only lead')).toHaveCount(0);
  await open(2, 'lead');
  await type('Shiri');
  const lane = page.getByRole('region', { name: 'Lead, 50' });
  await expect(lane).toBeVisible();
  await lane.getByRole('button', { name: 'Show more' }).click();
  await expect(lane.getByRole('button', { name: 'Z Implant Shiri 49' })).toBeVisible();
  await expect(lane.getByRole('button', { name: 'Z Implant only lead' })).toHaveCount(0);

  // Use the real server with a one-record page to exercise the month loader's next cursor.
  await page.route('**/v1/objects/deal/query', async (route) => {
    const body = route.request().postDataJSON();
    await route.continue(
      body.limit === 200 ? { postData: JSON.stringify({ ...body, limit: 1 }) } : {},
    );
  });
  await open(3);
  await expect(page.getByRole('button', { name: /Implant only/ })).toBeVisible();
  await type('Shiri');
  await expect(page.getByRole('button', { name: /Implant Shiri March/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Implant Shiri second/ })).toBeVisible();
  await expect(page.getByText(/1 without/)).toBeVisible();
  await captureSimple(page, 'simple-saved-calendar', 'desktop');
  await expect(page.getByRole('button', { name: /Implant only|Shiri only/ })).toHaveCount(0);
  await type('');
  await expect(page.getByRole('button', { name: /Implant only/ })).toBeVisible();
  await page.unroute('**/v1/objects/deal/query');

  for (const view of saved) expect((await r.request(`/views/${view.id}`)).search).toBe('implant');
  await open(0);
  await expect(row('Implant only')).toBeVisible();
  await page.getByRole('button', { name: `All ${isolatedName('Deals')}`, exact: true }).click();
  await expect(row('Shiri only')).toBeVisible();
  await expect(page).not.toHaveURL(/view=|filter=/);
  // On All, a filter from a link can be cleared even though the All tab is already active.
  await page.goto(
    `${r.url}/app/o/deal?${new URLSearchParams({ filter: JSON.stringify(JSON.stringify({ stage: { eq: 'lead' } })) })}`,
  );
  const summary = page.getByRole('region', { name: 'Active filters' });
  await expect(summary).toContainText('Lead');
  await summary.getByRole('button', { name: 'Clear filters' }).click();
  await expect(summary).toHaveCount(0);
  await expect(page).not.toHaveURL(/filter=/);
  await expect(row('Shiri only')).toBeVisible();
  // Sorting a saved view leaves its own filters out of the toolbar.
  await open(0, null);
  await page
    .getByRole('region', { name: 'Deals', exact: true })
    .getByRole('button', { name: 'Stage', exact: true })
    .click();
  await expect(page).toHaveURL(/sort=/);
  await expect(summary).toHaveCount(0);
  // No agent runtime is configured in this fixture. Standard is a usable
  // fallback for an authorized person who wants to create a view.
  await page.getByRole('button', { name: 'Add view' }).click();
  await expect(page.getByRole('menuitem', { name: /Ask Chat/ })).toHaveCount(0);
  await page.getByRole('menuitem', { name: 'Create a view in Standard' }).click();
  await expect(page.getByRole('button', { name: 'Filter', exact: true })).toBeVisible();
});

test('Simple respects a reader and preserves populated details on edits', async ({
  page,
  retainer: r,
}) => {
  const { record } = await r.request('/objects/company/records', {
    values: { name: 'Harbor Workshop', industry: 'Repairs' },
  });
  await signIn(page, r.url, r.keys.reader);
  await level(page, 'Simple');
  await page.goto(`${r.url}/app/o/company`);
  await expect(page.getByRole('button', { name: `New ${isolatedName('Company')}` })).toHaveCount(0);
  await page.getByRole('link', { name: 'Harbor Workshop', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Harbor Workshop' });
  await expect(sheet.getByText('Repairs', { exact: true })).toBeVisible();
  await expect(sheet.getByRole('button', { name: `Edit ${isolatedName('Industry')}` })).toHaveCount(
    0,
  );
  await expect(sheet.getByRole('button', { name: 'Show all details' })).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Facts' })).toHaveCount(0);
  await level(page, 'Agent');
  await expect(sheet.getByRole('button', { name: 'Agent context', exact: true })).toBeVisible();
  await expect(sheet.getByRole('button', { name: `Edit ${isolatedName('Industry')}` })).toHaveCount(
    0,
  );
  expect((await r.request(`/records/${record.id}`)).fields.industry).toBe('Repairs');
});

test('keeps the form and its draft when the level changes and preserves other record values', async ({
  page,
  retainer: r,
}) => {
  const { record } = await r.request(
    '/objects/company/records',
    {
      values: { name: 'Harbor Glass', industry: 'Production' },
    },
    r.keys.user,
  );
  await signIn(page, r.url, r.keys.user);
  await level(page, 'Simple');
  // The first-visit hint disappears after visiting higher levels, so exercise
  // this entry point while it is still available.
  await page.goto(`${r.url}/app/r/${record.id}`);
  await page.getByRole('button', { name: `Edit ${isolatedName('Name')}`, exact: true }).click();
  const firstDraft = page.getByRole('textbox', { name: 'Name', exact: true });
  await firstDraft.fill('Unfinished name');
  await page.getByRole('button', { name: 'Switch to Standard', exact: true }).click();
  await expect(firstDraft).toHaveValue('Unfinished name');
  expect((await r.request(`/records/${record.id}`)).fields.name).toBe('Harbor Glass');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await level(page, 'Simple');
  await page.goto(`${r.url}/app/o/company`);
  await page.getByRole('button', { name: `New ${isolatedName('Company')}`, exact: true }).click();
  const form = page.getByRole('dialog', { name: `New ${isolatedName('Company')}` });
  await form.getByRole('textbox', { name: 'Name', exact: true }).fill('Harbor Steel');
  await form.getByRole('button', { name: 'More details' }).click();
  // The draft is held by the existing field editor through all four levels.
  await form.getByRole('textbox', { name: 'Industry', exact: true }).fill('Metalwork');
  await page.keyboard.press('ControlOrMeta+.');
  await expect(form.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue(
    'Harbor Steel',
  );
  await expect(form.getByRole('button', { name: 'Industry Metalwork', exact: true })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+.');
  await expect(form.getByText('industry', { exact: true }).first()).toBeVisible();
  for (let cycle = 0; cycle < 2; cycle++) await page.keyboard.press('ControlOrMeta+.');
  await expect(form.getByRole('textbox', { name: 'Industry', exact: true })).toHaveValue(
    'Metalwork',
  );
  await form
    .getByRole('button', { name: `Create ${isolatedName('Company')}`, exact: true })
    .click();
  await expect(page.getByRole('dialog', { name: 'Harbor Steel' })).toBeVisible();
  await page.goto(`${r.url}/app/r/${record.id}`);
  await expect(page.getByText('Production', { exact: true })).toBeVisible();
  const details = page.getByRole('button', { name: 'Show all details' });
  await expect(details).toBeVisible();
  await details.click();
  await page.getByRole('button', { name: `Edit ${isolatedName('Name')}`, exact: true }).click();
  const edit = page.getByRole('textbox', { name: 'Name', exact: true });
  await edit.fill('Harbor Glassworks');
  await level(page, 'Developer');
  await page.getByRole('button', { name: 'Leave Developer view' }).click();
  await expect(edit).toHaveValue('Harbor Glassworks');
  expect((await r.request(`/records/${record.id}`)).fields.name).toBe('Harbor Glass');
  await expect(
    page.getByRole('button', { name: `History of ${isolatedName('Industry')}` }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  const palette = page.getByRole('dialog', { name: 'Search and commands' });
  await palette.getByRole('combobox').fill('Simple view');
  await palette.getByRole('option', { name: /Switch to Simple view/ }).click();
  await expect(edit).toHaveValue('Harbor Glassworks');
  expect((await r.request(`/records/${record.id}`)).fields.name).toBe('Harbor Glass');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Harbor Glassworks', exact: true })).toBeVisible();
  expect((await r.request(`/records/${record.id}`)).fields).toMatchObject({
    name: 'Harbor Glassworks',
    industry: 'Production',
  });
  await page.goto(`${r.url}/app/o/company`);
  await page.getByText('Production', { exact: true }).hover();
  await page
    .getByRole('button', {
      name: `Edit ${isolatedName(`${isolatedName('Industry')} of ${isolatedName('Harbor Glassworks')}`)}`,
    })
    .click();
  const gridEdit = page.getByRole('textbox', { name: 'Industry', exact: true });
  await gridEdit.fill('Machining');
  await level(page, 'Standard');
  await expect(gridEdit).toHaveValue('Machining');
  expect((await r.request(`/records/${record.id}`)).fields.industry).toBe('Production');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Machining', { exact: true })).toBeVisible();
  expect((await r.request(`/records/${record.id}`)).fields.industry).toBe('Machining');
  await level(page, 'Simple');
  await page.goto(`${r.url}/app/r/${record.id}`);
  await page.getByRole('button', { name: `Edit ${isolatedName('Industry')}`, exact: true }).click();
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(
    page.getByRole('button', { name: `Edit ${isolatedName('Industry')}`, exact: true }),
  ).toBeVisible();
  expect((await r.request(`/records/${record.id}`)).fields.industry ?? null).toBeNull();
});

test('the same search constraint works for conversation lists', async ({ page, retainer: r }) => {
  for (const title of [
    'Implant consultation Shiri',
    'Implant consultation Dana',
    'Shiri follow-up',
  ])
    await r.request('/events', {
      type: 'conversation',
      title,
      channel: 'phone',
      occurredAt: '2026-10-20T10:00:00Z',
    });
  const saved = await r.request('/objects/conversation/views', {
    name: 'Implants',
    kind: 'table',
    search: 'implant',
  });
  await signIn(page, r.url, r.keys.user);
  await level(page, 'Simple');
  await page.goto(`${r.url}/app/o/conversation?view=${saved.id}`);
  const query = page.getByRole('searchbox', { name: 'Search this view' });
  await expect(page.getByText('Implant consultation Dana', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Search this view' }).click();
  await query.fill('Shiri');
  await expect(page.getByText('Implant consultation Shiri', { exact: true })).toBeVisible();
  await expect(page.getByText('Implant consultation Dana', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Shiri follow-up', { exact: true })).toHaveCount(0);
  await query.clear();
  await expect(page.getByText('Implant consultation Dana', { exact: true })).toBeVisible();
  expect((await r.request(`/views/${saved.id}`)).search).toBe('implant');
});

test.describe('View controls on a touchscreen', () => {
  test.use({
    initialView: null,
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });

  test('changing View from mobile navigation preserves an inline draft', async ({
    page,
    retainer: r,
  }) => {
    const { record } = await r.request(
      '/objects/company/records',
      {
        values: { name: 'Harbor Glass', industry: 'Production' },
      },
      r.keys.user,
    );
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/r/${record.id}`);
    await page.getByRole('button', { name: 'Details', exact: true }).tap();
    await page.getByRole('button', { name: `Edit ${isolatedName('Name')}`, exact: true }).tap();
    const edit = page.getByRole('textbox', { name: 'Name', exact: true });
    await edit.fill('Harbor Glassworks');

    const open = page.getByRole('button', { name: 'Open navigation' });
    await expect(open).toHaveAttribute('data-view-level-control', '');
    await open.tap();
    const account = page.getByRole('button', { name: /^Account: / });
    await expect(account).toHaveAttribute('data-view-level-control', '');
    await account.tap();
    const menu = page.getByRole('menu', { name: 'Account' });
    await expect(menu).toHaveAttribute('data-view-level-control', '');
    await menu.getByRole('menuitemradio', { name: 'Standard', exact: true }).tap();
    const close = page.getByRole('button', { name: 'Close navigation' });
    await expect(close).toHaveAttribute('data-view-level-control', '');
    await close.tap();
    await expect(edit).toHaveValue('Harbor Glassworks');
    expect((await r.request(`/records/${record.id}`)).fields.name).toBe('Harbor Glass');
    await page.getByRole('button', { name: 'Save', exact: true }).tap();
    await expect(
      page.getByRole('heading', { name: 'Harbor Glassworks', exact: true }),
    ).toBeVisible();
    expect((await r.request(`/records/${record.id}`)).fields.name).toBe('Harbor Glassworks');
  });
});

test('Simple shows and clears a search typed in Standard on a view without one', async ({
  page,
  retainer: r,
}) => {
  for (const name of ['Harbor renewal', 'Other deal'])
    await r.request('/objects/deal/records', { values: { name, stage: 'lead' } });
  const view = await r.request('/objects/deal/views', { name: 'Plain', kind: 'table' });
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/o/deal?view=${view.id}`);
  const row = (name: string) => page.getByRole('link', { name, exact: true });
  await expect(row('Other deal')).toBeVisible();
  await page.getByRole('button', { name: 'Search this view' }).click();
  await page.getByRole('searchbox', { name: 'Search this view' }).fill('Harbor');
  await expect(row('Other deal')).toHaveCount(0);

  // The text still narrows the list in Simple, so Simple says so and can clear it.
  await level(page, 'Simple');
  await expect(row('Other deal')).toHaveCount(0);
  const summary = page.getByRole('region', { name: 'Active filters' });
  await expect(summary).toContainText('Harbor');
  await summary.getByRole('button', { name: 'Clear filters' }).click();
  await expect(row('Other deal')).toBeVisible();
  await expect(row('Harbor renewal')).toBeVisible();
});
