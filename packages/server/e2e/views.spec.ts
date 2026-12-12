import type { Locator } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { signIn } from './helpers.js';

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

  test('New view with the agent opens the chat’s starter for the object', async ({
    page,
    retainer,
  }) => {
    retainer.anthropic?.enqueue({
      blocks: [{ type: 'text', text: 'Two ideas: Stalled deals, … Which one should I draft?' }],
      stopReason: 'end_turn',
    });
    await signIn(page, retainer.url, retainer.keys.user);
    await page.goto(`${retainer.url}/app/o/deal`);
    await page.getByRole('button', { name: /^View: / }).click();
    await expect(page.getByRole('menuitem', { name: 'New view…' })).toBeVisible();
    await page.getByRole('menuitem', { name: 'New view with the agent' }).click();
    await expect(page).toHaveURL(/\/chat\?new=view&object=deal$/);
    await expect(page.getByText(/Save it to keep it/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Remove View · Deals skill' })).toBeVisible();
    const message = page.getByRole('textbox', { name: 'Message' });
    await message.fill('Suggest a few useful views');
    await message.press('Enter');
    await expect(page).toHaveURL(/\/chat\/[0-9a-f-]+$/);
    await expect(page.getByLabel('You')).toContainText('Use the "deal" record type.');
    await expect(page.getByText(/Which one should I draft\?/)).toBeVisible();
  });
});
