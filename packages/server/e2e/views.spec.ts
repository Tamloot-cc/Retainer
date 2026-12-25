import type { Locator } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { signIn } from './helpers.js';
import { isolatedName } from './localization-helpers.js';

function prepareView(
  retainer: { anthropic?: import('../../agent/test/fake-anthropic.js').FakeAnthropic | undefined },
  definition: object,
  target?: { id: string; expectedUpdatedAt: string },
) {
  retainer.anthropic?.enqueue({
    blocks: [
      {
        type: 'tool_use',
        id: 'toolu_prepare_view',
        name: 'prepare_build',
        input: { feature: 'view', definition, ...(target ? { target } : {}) },
      },
    ],
    stopReason: 'tool_use',
  });
  retainer.anthropic?.enqueue({
    blocks: [{ type: 'text', text: 'The view is ready for review.' }],
    stopReason: 'end_turn',
  });
}
const groupedDraft = {
  object: 'deal',
  kind: 'table',
  name: 'Proposal review',
  description: 'Current proposals grouped by stage.',
  groupBy: 'stage',
  hideEmptyGroups: true,
  filter: { or: [{ stage: 'proposal' }, { stage: 'qualified' }] },
};

test.describe('custom filters in saved views', () => {
  test.use({ workspaceTemplate: 'sales' });

  test('omits agent actions from the view and filter menus without an agent', async ({
    page,
    retainer: r,
  }) => {
    const view = await r.request('/objects/deal/views', {
      name: 'Open proposals',
      kind: 'table',
      filter: { not: { stage: 'lost' } },
    });
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/o/deal?view=${view.id}`);
    await page.getByRole('button', { name: 'View: Open proposals' }).click();
    await expect(page.getByRole('menuitem', { name: 'Show view settings' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Edit with the agent' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Filter', exact: true }).click();
    const panel = page.getByRole('dialog', { name: 'Add a filter' });
    await expect(panel.getByText('This view has a filter the menu can’t edit.')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Edit with agent' })).toHaveCount(0);
  });

  test('can clear two custom filters with no ordinary filter', async ({ page, retainer }) => {
    await retainer.request('/objects/deal/records', {
      values: { name: 'Closed deal', stage: 'won' },
    });
    const view = await retainer.request('/objects/deal/views', {
      name: 'Open proposals',
      kind: 'table',
      filter: {
        and: [{ or: [{ stage: 'proposal' }, { stage: 'qualified' }] }, { not: { stage: 'lost' } }],
      },
    });

    await signIn(page, retainer.url, retainer.keys.user);
    await page.goto(`${retainer.url}/app/o/deal?view=${view.id}`);
    await expect(page.getByRole('link', { name: 'Closed deal', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'View: Open proposals' }).click();
    await page.getByRole('menuitem', { name: 'Show view settings' }).click();
    await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
    await expect(page.getByRole('link', { name: 'Closed deal', exact: true })).toBeVisible();
  });
});

test.describe('views built in chat', () => {
  test.use({ agentFixture: true, workspaceTemplate: 'sales' });

  test('opens a prepared draft unsaved and keeps it private', async ({ page, retainer }) => {
    await retainer.request('/objects/deal/records', {
      values: { name: 'Proposal one', stage: 'proposal' },
    });
    await retainer.request('/objects/deal/records', {
      values: { name: 'Closed deal', stage: 'won' },
    });
    prepareView(retainer, groupedDraft);
    await signIn(page, retainer.url, retainer.keys.user);
    await page.getByRole('link', { name: 'Chat', exact: true }).click();
    await page.getByRole('textbox', { name: 'Message' }).fill('Draft my proposal review.');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Proposal review', exact: true })).toBeVisible();
    await expect(page.getByText('Proposal · 1', { exact: true })).toBeVisible();
    await expect(page.getByLabel('View settings')).toContainText(
      'Stage is Proposal or Stage is Qualified',
    );
    await page.getByRole('link', { name: 'Open', exact: true }).click();
    await expect(page).toHaveURL(/build=/);
    await expect(page.getByRole('link', { name: 'Proposal one', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Closed deal', exact: true })).toHaveCount(0);
    expect(
      (await retainer.request('/objects/deal/views', undefined, retainer.keys.user)).views,
    ).toEqual([]);

    await page.getByRole('link', { name: 'Review and save this view' }).click();
    await page.getByRole('button', { name: 'Save view', exact: true }).click();
    await expect(page.getByRole('link', { name: 'Open saved view' })).toBeVisible();
    const kept = await retainer.request('/objects/deal/views', undefined, retainer.keys.user);
    expect(kept.views).toMatchObject([
      { name: 'Proposal review', visibility: 'private', filter: groupedDraft.filter },
    ]);
  });

  test('displays five live records and keeps an ordinary draft from the card', async ({
    page,
    retainer,
  }) => {
    for (let n = 1; n <= 6; n++)
      await retainer.request('/objects/deal/records', { values: { name: `Preview row ${n}` } });
    const draft = {
      object: 'deal',
      name: 'Deal list',
      kind: 'table',
      description: 'A working list of deals.',
      sort: [{ field: 'name', direction: 'asc' }],
    };
    prepareView(retainer, draft);
    await signIn(page, retainer.url, retainer.keys.user);
    await page.getByRole('link', { name: 'Chat', exact: true }).click();
    await page.getByRole('textbox', { name: 'Message' }).fill('Draft a list of deals.');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByText('6 matching records')).toBeVisible();
    await expect(page.getByText(/^Preview row [1-6]$/)).toHaveCount(5);
    await expect(page.getByText('Preview row 6', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Save view', exact: true }).click();
    await expect
      .poll(
        async () =>
          (await retainer.request('/objects/deal/views', undefined, retainer.keys.user)).views,
      )
      .toMatchObject([{ name: 'Deal list', visibility: 'private' }]);
  });

  test('shows check problems and hides keep and open for an invalid draft', async ({
    page,
    retainer,
  }) => {
    prepareView(retainer, { ...groupedDraft, groupBy: 'nonexistent' });
    await signIn(page, retainer.url, retainer.keys.user);
    await page.getByRole('link', { name: 'Chat', exact: true }).click();
    await page.getByRole('textbox', { name: 'Message' }).fill('Show my proposed view.');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByText('The view is ready for review.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save view', exact: true })).toHaveCount(0);
  });

  test('starts an edit chat and updates the existing view', async ({ page, retainer }) => {
    const kept = await retainer.request(
      '/objects/deal/views',
      {
        name: 'Pipeline review',
        kind: 'table',
        visibility: 'private',
      },
      retainer.keys.user,
    );
    prepareView(retainer, { groupBy: 'stage' }, { id: kept.id, expectedUpdatedAt: kept.updatedAt });
    await signIn(page, retainer.url, retainer.keys.user);
    await page.goto(`${retainer.url}/app/o/deal?view=${kept.id}`);
    await page.getByRole('button', { name: 'View: Pipeline review' }).click();
    await page.getByRole('menuitem', { name: 'Edit with the agent' }).click();
    await expect(page.getByLabel('You')).toContainText(`"id": "${kept.id}"`);
    await page.getByRole('button', { name: 'Update view' }).click();
    await expect
      .poll(
        async () =>
          (await retainer.request(`/views/${kept.id}`, undefined, retainer.keys.user)).groupBy,
      )
      .toBe('stage');
    expect(
      (await retainer.request('/objects/deal/views', undefined, retainer.keys.user)).views,
    ).toMatchObject([{ id: kept.id, visibility: 'private' }]);
  });
});

test.describe('relation boards', () => {
  test.use({ workspaceTemplate: 'sales' });

  test('moves a card to another company column', async ({ page, retainer }) => {
    const acme = await retainer.request('/objects/company/records', { values: { name: 'Acme' } });
    const globex = await retainer.request('/objects/company/records', {
      values: { name: 'Globex' },
    });
    const moving = await retainer.request('/objects/deal/records', {
      values: { name: 'Move this deal', company: acme.id },
    });
    await retainer.request('/objects/deal/records', {
      values: { name: 'Globex deal', company: globex.id },
    });
    const kept = await retainer.request('/objects/deal/views', {
      name: 'By company',
      kind: 'board',
      groupBy: 'company',
      groupOrder: 'asc',
    });
    await signIn(page, retainer.url, retainer.keys.user);
    await page.goto(`${retainer.url}/app/o/deal?view=${kept.id}`);
    const card: Locator = page.getByRole('button', { name: 'Move this deal' });
    await card.focus();
    await page.keyboard.press('Space');
    const status = page
      .getByRole('status')
      .filter({ hasText: 'Move this deal is over the Acme column.' });
    await expect(status).toHaveCount(1);
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve)));
    await page.keyboard.press('ArrowRight');
    await expect(
      page.getByRole('status').filter({ hasText: 'Move this deal is over the Globex column.' }),
    ).toHaveCount(1);
    await page.keyboard.press('Space');
    await expect(page.getByRole('region', { name: 'Globex, 2' })).toContainText('Move this deal');
    await expect
      .poll(async () => (await retainer.request(`/records/${moving.id}`)).fields.company)
      .toBe(globex.id);

    await page.getByRole('button', { name: 'View: By company' }).click();
    await page.getByRole('menuitem', { name: 'Edit view…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit view' });
    await dialog.getByRole('button', { name: 'Table', exact: true }).click();
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('link', { name: 'Move this deal', exact: true })).toBeVisible();
    await expect.poll(async () => (await retainer.request(`/views/${kept.id}`)).groupBy).toBeNull();
  });

  test('chooses a valid board field when switching a date-grouped table to a board', async ({
    page,
    retainer,
  }) => {
    const kept = await retainer.request('/objects/deal/views', {
      name: 'By close month',
      kind: 'table',
      groupBy: 'closeDate',
      granularity: 'month',
    });
    await signIn(page, retainer.url, retainer.keys.user);
    await page.goto(`${retainer.url}/app/o/deal?view=${kept.id}`);
    await page.getByRole('button', { name: 'View: By close month' }).click();
    await page.getByRole('menuitem', { name: 'Edit view…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit view' });
    await dialog.getByRole('button', { name: 'Board', exact: true }).click();
    await expect(dialog.getByRole('button', { name: /^Group by/ })).toContainText('Stage');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect
      .poll(async () => await retainer.request(`/views/${kept.id}`))
      .toMatchObject({ kind: 'board', groupBy: 'stage', granularity: null });
  });

  test('loads grouped rows and footers beyond the aggregate measure limit', async ({
    page,
    retainer,
  }) => {
    const measures = Array.from({ length: 51 }, (_, index) => ({
      name: `measure${index + 1}`,
      label: `Measure ${index + 1}`,
      type: 'number',
      isFilterable: true,
    }));
    await retainer.request(
      '/schema/changes',
      {
        operations: measures.map((field) => ({ op: 'create_field', object: 'deal', field })),
      },
      retainer.keys.user,
    );
    const totals = Object.fromEntries(measures.map(({ name }) => [name, 'sum']));
    await retainer.request('/objects/deal/records', {
      values: {
        name: 'Deal with totals',
        stage: 'lead',
        ...Object.fromEntries(measures.map(({ name }, index) => [name, index + 1])),
      },
    });
    const kept = await retainer.request('/objects/deal/views', {
      name: 'Deal totals',
      kind: 'table',
      groupBy: 'stage',
      hideEmptyGroups: true,
      groupAggregate: { field: 'name', op: 'countNotEmpty' },
      columns: { order: ['stage'], aggregates: totals },
    });
    await signIn(page, retainer.url, retainer.keys.user);
    await page.goto(`${retainer.url}/app/o/deal?view=${kept.id}`);
    await expect(page.getByRole('link', { name: 'Deal with totals', exact: true })).toBeVisible();
    await expect(page.getByText(/Measure 51.*Sum.*51/)).toBeVisible();
  });
});

test.describe('the views starter', () => {
  test.use({ agentFixture: true, workspaceTemplate: 'sales' });

  test('Ask the agent to create a view opens the chat’s starter for the object', async ({
    page,
    retainer,
  }) => {
    retainer.anthropic?.enqueue({
      blocks: [{ type: 'text', text: 'Two ideas: Stalled deals, … Which one should I draft?' }],
      stopReason: 'end_turn',
    });
    await signIn(page, retainer.url, retainer.keys.user);
    await page.goto(`${retainer.url}/app/o/deal`);
    await page.getByRole('button', { name: 'Add view' }).click();
    await expect(page.getByRole('menuitem', { name: 'New view…' })).toBeVisible();
    await page.getByRole('menuitem', { name: 'Ask the agent to create a view' }).click();
    await expect(page).toHaveURL(/\/chat\?new=view&object=deal$/);
    await page.getByRole('button', { name: /^About / }).click();
    await expect(page.getByRole('tooltip')).toContainText('Save the view to keep it.');
    await page.keyboard.press('Escape');
    await expect(
      page.getByRole('button', { name: 'Remove View · \u2068Deals\u2069 skill' }),
    ).toBeVisible();
    const message = page.getByRole('textbox', { name: 'Message' });
    await message.fill('Suggest a few useful views');
    await message.press('Enter');
    await expect(page).toHaveURL(/\/chat\/[0-9a-f-]+$/);
    await expect(page.getByLabel('You')).toContainText('Use the "deal" record type.');
    await expect(page.getByText(/Which one should I draft\?/)).toBeVisible();
  });
});

test('overflow keeps the selected tab in sight and a pin takes precedence over the last visit', async ({
  page,
  retainer: r,
}) => {
  for (let i = 1; i <= 10; i++) {
    await r.request('/objects/person/views', { name: `Follow-up group ${i}`, kind: 'table' });
  }
  await signIn(page, r.url, r.keys.user);
  const url = `${r.url}/app/o/person`;
  await page.goto(url);
  const controls = page.getByRole('group', { name: 'View controls' });
  await controls.getByRole('button', { name: 'All views' }).click();
  await page.getByRole('menuitemradio', { name: 'Follow-up group 10' }).click();
  const selected = controls.getByRole('button', { name: 'View: Follow-up group 10' });
  await expect(selected).toBeInViewport({ ratio: 0.99 });
  await selected.click();
  await page.getByRole('menuitem', { name: 'Pin as default' }).click();
  await controls.getByRole('button', { name: 'All views' }).click();
  await page.getByRole('menuitemradio', { name: `All ${isolatedName('People')}` }).click();
  await expect(
    controls.getByRole('button', { name: `View: All ${isolatedName('People')}` }),
  ).toBeVisible();
  await page.goto(url);
  await expect(selected).toBeInViewport({ ratio: 0.99 });
  await selected.click();
  await page.getByRole('menuitem', { name: 'Unpin default view' }).click();
  const before = await controls.boundingBox();
  await controls.getByRole('button', { name: 'Search this view' }).click();
  await expect(controls.getByRole('searchbox')).toBeFocused();
  expect((await controls.boundingBox())?.height).toBe(before?.height);
});

test.describe('view toolbar layout stability', () => {
  test.use({ workspaceTemplate: 'sales' });
  test('search, pins and layout changes preserve control hit areas', async ({
    page,
    retainer: r,
  }) => {
    await r.request('/objects/deal/views', { name: 'Stages', kind: 'board', groupBy: 'stage' });
    await r.request('/objects/deal/views', {
      name: 'Upcoming',
      kind: 'calendar',
      dateField: 'closeDate',
    });
    await signIn(page, r.url, r.keys.user);
    await page.goto(`${r.url}/app/o/deal`);
    const group = page.getByRole('group', { name: 'View controls' });
    const button = (name: string) => group.getByRole('button', { name, exact: true });
    const labels = [`All ${isolatedName('Deals')}`, 'Stages', 'Upcoming'];
    const targets = [
      ...labels.map((name) => group.getByText(name, { exact: true })),
      ...['Add view', 'Search this view', 'Filter', 'Sort'].map(button),
    ];
    const boxes = () =>
      Promise.all(
        targets.map((target) =>
          target.evaluate((el) => {
            const { x, y, width, height } = (el.closest('button') ?? el).getBoundingClientRect();
            return { x, y, width, height };
          }),
        ),
      );
    await expect(button('Upcoming')).toBeVisible();
    const initial = await boxes();
    expect(new Set(initial.slice(0, labels.length).map((box) => box.width)).size).toBe(1);
    const left = (name: string) => button(name).evaluate((el) => el.getBoundingClientRect().left);
    expect(await left('Search this view')).toBeLessThan(await left('Filter'));
    await button('Search this view').click();
    await expect(group.getByRole('searchbox')).toBeFocused();
    expect(await boxes()).toEqual(initial);
    await page.keyboard.press('Escape');
    const columns = await button('Columns and row height').boundingBox();
    await button('Stages').click();
    await expect(button('Board options')).toBeVisible();
    expect(await button('Card fields').boundingBox()).toEqual(columns);
    expect(await boxes()).toEqual(initial);
    await button('View: Stages').click();
    await page.getByRole('menuitem', { name: 'Pin as default' }).click();
    await expect(button('View: Stages').locator('.lucide-pin')).toBeVisible();
    expect(await boxes()).toEqual(initial);
    await button('Upcoming').click();
    await expect(button('Calendar options')).toBeVisible();
    expect(await boxes()).toEqual(initial);
  });
});

test('tabs share the longest label width within the minimum and maximum', async ({
  page,
  retainer: r,
}) => {
  await signIn(page, r.url, r.keys.user);
  const url = `${r.url}/app/o/person`;
  await page.goto(url);
  const controls = page.getByRole('group', { name: 'View controls' });
  const all = controls.getByRole('button', { name: `View: All ${isolatedName('People')}` });
  await expect(all).toHaveCSS('width', '168px');
  const medium = 'Follow-up group 100';
  const long = 'People with follow-up appointments that need to be rescheduled this month';
  for (const name of [medium, long]) {
    await r.request('/objects/person/views', { name, kind: 'table' });
    await page.reload();
    const tab = controls.getByRole('button', { name, exact: true });
    await expect(tab).toBeVisible();
    const width = await tab.evaluate((el) => el.getBoundingClientRect().width);
    expect((await all.boundingBox())?.width).toBe(width);
    const clipped = await tab
      .getByText(name, { exact: true })
      .evaluate((el) => el.scrollWidth > el.clientWidth);
    if (name === medium) {
      expect(width).toBeGreaterThan(168);
      expect(width).toBeLessThan(240);
      expect(clipped).toBe(false);
    } else {
      expect(width).toBe(240);
      expect(clipped).toBe(true);
      await tab.hover();
      await expect(page.getByRole('tooltip')).toContainText(long);
    }
  }
});

test('switching, dragging and moving tabs keeps keyboard focus and personal order', async ({
  page,
  retainer: r,
}) => {
  await r.request('/objects/person/views', {
    name: 'Leaders',
    kind: 'table',
    filter: { jobTitle: 'CTO' },
  });
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/o/person`);
  const controls = page.getByRole('group', { name: 'View controls' });
  const button = (name: string) => controls.getByRole('button', { name, exact: true });
  await button('Leaders').press('Enter');
  const current = button('View: Leaders');
  await expect(current).toBeFocused();
  const all = button(`All ${isolatedName('People')}`);
  await current.dragTo(all);
  const first = () => controls.getByRole('button').first();
  await expect(first()).toHaveAccessibleName('View: Leaders');
  await page.reload();
  await expect(first()).toHaveAccessibleName('View: Leaders');
  await current.press('Enter');
  await page.getByRole('menuitem', { name: 'Move later' }).press('Enter');
  await expect(first()).toHaveAccessibleName(`All ${isolatedName('People')}`);
  await expect(current).toBeFocused();
  await button('Filter').click();
  const panel = page.getByRole('dialog', { name: 'Add a filter' });
  await panel.getByRole('button', { name: /Remove filter: .*CTO/ }).click();
  await expect(panel.getByText('Active filters')).toBeHidden();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  await button('Filter').click();
  await expect(panel.getByText(/Job title .*CTO/)).toBeVisible();
});

test('columns and filters preview together until explicitly saved', async ({
  page,
  retainer: r,
}) => {
  const view = await r.request('/objects/person/views', {
    name: 'Directory',
    kind: 'table',
    filter: { jobTitle: 'CTO' },
  });
  await signIn(page, r.url, r.keys.user);
  await page.goto(`${r.url}/app/o/person`);
  await page.getByRole('button', { name: 'Directory', exact: true }).click();
  await page.getByRole('button', { name: 'Columns and row height' }).click();
  await page.getByRole('checkbox', { name: 'Emails', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  await page.getByRole('button', { name: /Remove filter: .*CTO/ }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('columnheader', { name: /^Emails/ })).toHaveCount(0);
  const read = () => r.request(`/views/${view.id}`);
  expect(await read()).toMatchObject({ columns: view.columns, filter: view.filter });
  const save = page.getByRole('button', { name: 'Save view', exact: true });
  await save.click();
  await expect(save).toBeHidden();
  const saved = await read();
  expect(saved.filter).toBeNull();
  expect(saved.columns.order).not.toContain('emails');
  await page.reload();
  await expect(page.getByRole('button', { name: 'View: Directory' })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: /^Emails/ })).toHaveCount(0);
});
