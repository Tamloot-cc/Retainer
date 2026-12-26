import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { callTool } from '../test/helpers/app.js';
import { expect, test } from './fixtures.js';
import { expectHint, refreshVisiblePage, signIn, submitKey } from './helpers.js';

const program = [
  'root = Dashboard("Company snapshot", [count, Metric("Deals tracked", pipeline.total), chart])',
  'companies = Query("aggregate_records", { object: "company" }, { total: 0 })',
  'pipeline = Query("aggregate_records", { object: "deal", groupBy: "stage" }, { total: 0, groups: [] })',
  'count = Metric("Companies tracked", companies.total)',
  'chart = BarChart("Pipeline by stage", pipeline.groups.label, pipeline.groups.total)',
].join('\n');

function prepareDashboard(
  retainer: { anthropic?: import('../../agent/test/fake-anthropic.js').FakeAnthropic | undefined },
  definition: { name: string; program: string },
  target?: { id: string; expectedUpdatedAt: string },
) {
  retainer.anthropic?.enqueue({
    blocks: [
      {
        type: 'tool_use',
        id: 'toolu_prepare_dashboard',
        name: 'prepare_build',
        input: { feature: 'dashboard', definition, ...(target ? { target } : {}) },
      },
    ],
    stopReason: 'tool_use',
  });
  retainer.anthropic?.enqueue({
    blocks: [{ type: 'text', text: 'The dashboard is ready for review.' }],
    stopReason: 'end_turn',
  });
}

test.describe('saved dashboards', () => {
  test.use({ agentFixture: true, workspaceTemplate: 'sales' });

  test('brings back a dashboard and a view a person deleted', async ({ page, retainer }) => {
    const key = retainer.keys.user;
    const dashboard = await retainer.request('/dashboards', { name: 'Pipeline', program }, key);
    await retainer.request('/objects/company/views', { name: 'Leads', kind: 'table' }, key);
    await signIn(page, retainer.url, key);
    await page.getByRole('link', { name: 'Dashboards', exact: true }).click();
    // The page opens on a dashboard, and its tab is its menu.
    await expect(page).toHaveURL(new RegExp(`/dashboards/${dashboard.id}$`));
    await page.getByRole('button', { name: 'Dashboard: Pipeline' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByText('Deleted Pipeline.')).toBeVisible();
    await expect(page.getByText('What do you want to keep an eye on?')).toBeVisible();
    if (process.env.RETAINER_AUTOMATION_SCREENSHOTS)
      await page.screenshot({
        animations: 'disabled',
        path: `${process.env.RETAINER_AUTOMATION_SCREENSHOTS}/deleted-dashboard.png`,
      });
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(page.getByText('Restored.')).toBeVisible();
    // It opens again at its old address.
    await expect(page).toHaveURL(new RegExp(`/dashboards/${dashboard.id}$`));

    await page.getByRole('link', { name: 'Companies', exact: true }).click();
    await page.getByRole('button', { name: /^(View: )?Leads$/ }).click();
    // The open view's own tab is its menu.
    await page.getByRole('button', { name: /^(View: )?Leads$/ }).click();
    await page.getByRole('menuitem', { name: /^Delete/ }).click();
    await page.getByRole('button', { name: 'Delete view' }).click();
    await expect(page.getByText('Deleted Leads.')).toBeVisible();
    await page.getByRole('button', { name: 'Undo', exact: true }).last().click();
    await expect(page.getByRole('button', { name: /^(View: )?Leads$/ })).toBeVisible();
  });

  test('opens on a dashboard and switches between them in tabs', async ({ page, retainer }) => {
    const key = retainer.keys.user;
    const make = (name: string, visibility: string) =>
      retainer.request('/dashboards', { name, program, visibility }, key);
    const first = await make('Pipeline', 'workspace');
    const second = await make('Team activity', 'workspace');
    const third = await make('Renewals', 'private');
    const at = (id: string) => new RegExp(`/dashboards/${id}$`);
    const shot = async (name: string) => {
      if (process.env.RETAINER_DASHBOARD_SHOTS)
        await page.screenshot({
          animations: 'disabled',
          path: `${process.env.RETAINER_DASHBOARD_SHOTS}/${name}.png`,
        });
    };
    const sidebar = page.getByRole('link', { name: 'Dashboards', exact: true });
    await signIn(page, retainer.url, key);
    await sidebar.click();
    await expect(page).toHaveURL(at(first.id));
    await expect(page.getByRole('region', { name: 'Companies tracked' })).toBeVisible();
    await shot('tabs');

    // The last one open comes back, until one is chosen to open first.
    await page.getByRole('button', { name: 'Renewals', exact: true }).click();
    await expect(page).toHaveURL(at(third.id));
    await expect(page.getByRole('region', { name: 'Companies tracked' })).toBeVisible();
    await page.getByRole('link', { name: 'Home', exact: true }).click();
    await sidebar.click();
    await expect(page).toHaveURL(at(third.id));
    await page.getByRole('button', { name: 'Team activity', exact: true }).click();
    const open = page.getByRole('button', { name: 'Dashboard: Team activity' });
    await open.click();
    await shot('tab-menu');
    await page.getByRole('menuitem', { name: 'Open this one first' }).click();
    await page.getByRole('button', { name: 'Pipeline', exact: true }).click();
    await expect(page).toHaveURL(at(first.id));
    await page.goto(`${retainer.url}/app/dashboards`);
    await expect(page).toHaveURL(at(second.id));

    await open.click();
    await page.getByRole('menuitem', { name: 'Rename' }).click();
    await page.getByRole('textbox', { name: 'Name' }).fill('Team');
    await page.getByRole('dialog').getByRole('button', { name: 'Rename' }).click();
    await expect(page.getByRole('button', { name: 'Dashboard: Team', exact: true })).toBeVisible();

    // On a phone the open tab's menu holds the others.
    await page.setViewportSize({ width: 390, height: 844 });
    await shot('phone');
    await page.getByRole('button', { name: 'Dashboard: Team', exact: true }).click();
    await shot('phone-menu');
    await page.getByRole('menuitemradio', { name: 'Renewals' }).click();
    await expect(page).toHaveURL(at(third.id));
    expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
  });

  test('starts a first dashboard from a suggestion', async ({ page, retainer }) => {
    retainer.anthropic?.enqueue({
      blocks: [{ type: 'text', text: 'Here is a first draft.' }],
      stopReason: 'end_turn',
    });
    await signIn(page, retainer.url, retainer.keys.user);
    await page.getByRole('link', { name: 'Dashboards', exact: true }).click();
    const suggestion = page.getByRole('button', { name: 'Deals by Stage' });
    await expect(suggestion).toBeVisible();
    if (process.env.RETAINER_DASHBOARD_SHOTS)
      await page.screenshot({ path: `${process.env.RETAINER_DASHBOARD_SHOTS}/first.png` });
    await suggestion.click();
    await expect(page).toHaveURL(/\/chat\/[0-9a-f-]+$/);
    await expect(page.getByLabel('You')).toContainText('Deals by Stage');
    await expect(page.getByText('Here is a first draft.')).toBeVisible();
  });

  test('hides a metric default while loading and displays a successful zero', async ({
    page,
    retainer,
  }) => {
    const key = retainer.keys.user;
    const dashboard = await retainer.request(
      '/dashboards',
      {
        name: 'Company count',
        program: [
          'root = Dashboard("Company count", [Metric("Companies tracked", companies.total)])',
          'companies = Query("aggregate_records", {object: "company"}, {total: 0})',
        ].join('\n'),
      },
      key,
    );
    await signIn(page, retainer.url, key);
    let release: () => void = () => {};
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/v1/objects/company/aggregate', async (route) => {
      await delayed;
      await route.continue();
    });
    try {
      await page.getByRole('link', { name: 'Dashboards', exact: true }).click();
      const metric = page.getByRole('region', { name: 'Companies tracked' });
      await expect(metric.getByRole('progressbar', { name: 'Loading data' })).toBeVisible();
      await expect(metric.getByText('0', { exact: true })).toHaveCount(0);
      release();
      await expect(metric.getByText('0', { exact: true })).toBeVisible();
      await expect(metric.getByRole('progressbar')).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(`/dashboards/${dashboard.id}$`));
      const detail = `**/v1/dashboards/${dashboard.id}`;
      await page.route(detail, (route) => route.abort());
      await refreshVisiblePage(page);
      await expect(page.getByText('Couldn’t refresh this dashboard')).toBeVisible();
      await expect(metric.getByText('0', { exact: true })).toBeVisible();
      await page.unroute(detail);
      await page.getByRole('button', { name: 'Try again' }).click();
      await expect(page.getByText('Couldn’t refresh this dashboard')).toHaveCount(0);

      const tab = page.getByRole('button', { name: 'Dashboard: Company count' });
      await expect(tab).toBeVisible();
      await page.route('**/v1/dashboards', (route) => route.abort());
      await refreshVisiblePage(page);
      await expect(page.getByText('Couldn’t refresh dashboards')).toBeVisible();
      await expect(tab).toBeVisible();
      await page.unroute('**/v1/dashboards');
      await page.getByRole('button', { name: 'Try again' }).click();
      await expect(page.getByText('Couldn’t refresh dashboards')).toHaveCount(0);
      await expect(tab).toBeVisible();
    } finally {
      release();
    }
  });

  test('streams, pins, refreshes and edits a shared dashboard in the viewer’s own chat', async ({
    page,
    browser,
    retainer,
  }) => {
    await retainer.request('/objects/company/records', { values: { name: 'Acme' } });
    await retainer.request('/objects/deal/records', {
      values: { name: 'First deal', stage: 'lead' },
    });
    prepareDashboard(retainer, { name: 'Company snapshot', program });
    await signIn(page, retainer.url, retainer.keys.user);
    await page.getByRole('link', { name: 'Chat', exact: true }).click();
    const previewSignal = page.waitForResponse(
      (response) =>
        response.url().endsWith('/v1/feature-activity') &&
        response.request().postDataJSON().event === 'preview',
    );
    await page.getByRole('textbox', { name: 'Message' }).fill('Show a company dashboard.');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    const preview = page.getByRole('region', { name: 'Companies tracked' });
    await expect(preview.getByText('1', { exact: true })).toBeVisible();
    const activity = await previewSignal;
    expect(activity.status()).toBe(204);
    const keepSignal = page.waitForResponse(
      (response) => response.url().includes('/v1/builds/') && response.url().endsWith('/keep'),
    );
    await page.getByRole('button', { name: 'Save dashboard', exact: true }).click();
    const keepResponse = await keepSignal;
    expect(keepResponse.request().postDataJSON()).toEqual({ action: 'pin' });
    expect(activity.request().postDataJSON().build.draftKey).toContain(
      (await keepResponse.json()).draftId,
    );
    const saved = page.getByRole('link', { name: 'Open dashboard' });
    await expect(saved).toBeVisible();
    const ownerChat = new URL(page.url()).pathname;
    await page.reload();
    await expect(saved).toBeVisible();
    const visitSignal = page.waitForResponse(
      (response) =>
        response.url().endsWith('/v1/feature-activity') &&
        response.request().postDataJSON().event === 'open',
    );
    await page.getByRole('link', { name: 'Dashboards', exact: true }).click();
    const visit = await visitSignal;
    expect(visit.status()).toBe(204);
    expect(visit.request().postDataJSON()).toMatchObject({
      feature: 'dashboard',
      targetId: new URL(page.url()).pathname.split('/').at(-1),
    });
    await expect(preview.getByText('1', { exact: true })).toBeVisible();
    const url = page.url();
    const callsBefore = retainer.anthropic?.requests.length;
    await retainer.request('/objects/company/records', { values: { name: 'Globex' } });
    await page.reload();
    await expect(preview.getByText('2', { exact: true })).toBeVisible();
    const chart = page.getByRole('region', { name: 'Pipeline by stage', exact: true }).first();
    await chart.getByText('View data table').click();
    await expect(chart.getByRole('cell', { name: 'Lead', exact: true })).toBeVisible();
    expect(retainer.anthropic?.requests.length).toBe(callsBefore);

    const openTab = page.getByRole('button', { name: 'Dashboard: Company snapshot' });
    await openTab.click();
    await page.getByRole('menuitem', { name: 'Share with workspace' }).click();
    await openTab.click();
    await expect(page.getByText(/Shared with workspace/)).toBeVisible();
    await page.keyboard.press('Escape');

    const second = await browser.newPage();
    try {
      await signIn(second, retainer.url, retainer.keys.writer);
      // Simulate a viewer whose access excludes the deal object. The company
      // query still reaches the real workspace and renders independently.
      await second.route('**/v1/objects/deal/aggregate', (route) =>
        route.fulfill({
          status: 403,
          json: { error: { code: 'forbidden', message: 'You can’t read deals' } },
        }),
      );
      await second.goto(url);
      await expect(
        second.getByRole('region', { name: 'Companies tracked' }).getByText('2', { exact: true }),
      ).toBeVisible();
      const denied = second.getByRole('region', { name: 'Deals tracked' });
      await denied.getByText('This part couldn’t load').click();
      await expect(denied.getByText('You can’t read deals')).toBeVisible();
      await expect(denied.getByText('0', { exact: true })).toHaveCount(0);

      const id = url.split('/').at(-1) ?? '';
      const current = await retainer.request(`/dashboards/${id}`, undefined, retainer.keys.writer);
      prepareDashboard(
        retainer,
        { name: current.name, program: program.replace('Companies tracked', 'Companies in CRM') },
        { id, expectedUpdatedAt: current.updatedAt },
      );
      await second.getByRole('button', { name: 'Edit with agent' }).click();
      const updatedMetric = second.getByRole('region', { name: 'Companies in CRM' });
      await expect(updatedMetric.getByText('2', { exact: true })).toBeVisible();
      expect(new URL(second.url()).pathname).not.toBe(ownerChat);
      const last = retainer.anthropic?.requests.findLast((request) =>
        JSON.stringify(request.body).includes('starting point'),
      )?.body as { messages?: unknown[] };
      expect(JSON.stringify(last.messages)).toContain('starting point');
      await second.getByRole('button', { name: 'Update dashboard' }).click();
      await expect(second.getByRole('link', { name: 'Open dashboard' })).toBeVisible();
      await page.reload();
      await expect(
        page.getByRole('region', { name: 'Companies in CRM' }).getByText('2', { exact: true }),
      ).toBeVisible();
    } finally {
      await second.close();
    }
  });
  test('edits the selected dashboard when several were saved from the same chat', async ({
    page,
    retainer,
  }) => {
    const key = retainer.keys.user;
    const chatId = await retainer.createLegacyChat(key);
    const longName = `תמונת מצב ${'QuarterlyPipeline'.repeat(5)}`;
    const selectedProgram = program.replace('Company snapshot', longName);
    const selected = await retainer.request(
      '/dashboards',
      {
        name: longName,
        program: selectedProgram,
        chatId,
      },
      key,
    );
    const otherProgram = program.replace('Company snapshot', 'Latest snapshot');
    const latest = await retainer.request(
      '/dashboards',
      {
        name: 'Latest snapshot',
        program: otherProgram,
        chatId,
      },
      key,
    );
    prepareDashboard(
      retainer,
      {
        name: selected.name,
        program: selectedProgram.replace('Companies tracked', 'Companies in CRM'),
      },
      { id: selected.id, expectedUpdatedAt: selected.updatedAt },
    );
    await signIn(page, retainer.url, key);
    await page.goto(`${retainer.url}/app/dashboards/${selected.id}`);
    await page.getByRole('button', { name: `Dashboard: ${longName}` }).click();
    await page.getByRole('menuitem', { name: 'Open source chat' }).click();
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === `/app/chat/${chatId}` &&
        url.searchParams.get('dashboard') === selected.id &&
        url.searchParams.get('dashboardRevision') === selected.updatedAt,
    );
    await page.goBack();
    await page.getByRole('button', { name: 'Edit with agent' }).click();
    await expect(page).toHaveURL(/\/chat\/[0-9a-f-]+$/);
    expect(new URL(page.url()).pathname).not.toBe(`/app/chat/${chatId}`);
    await page.setViewportSize({ width: 320, height: 720 });
    const update = page.getByRole('button', { name: 'Update dashboard', exact: true });
    await expect(update).toBeVisible();
    await expect(page.getByText(longName, { exact: true }).first()).toBeVisible();
    const action = await update.boundingBox();
    expect(action?.x).toBeGreaterThanOrEqual(0);
    expect((action?.x ?? 320) + (action?.width ?? 1)).toBeLessThanOrEqual(320);
    expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
    await update.click();
    await expect(page.getByRole('link', { name: 'Open dashboard' })).toHaveAttribute(
      'href',
      `/app/dashboards/${selected.id}`,
    );
    const changed = await retainer.request(`/dashboards/${selected.id}`, undefined, key);
    const untouched = await retainer.request(`/dashboards/${latest.id}`, undefined, key);
    expect(changed.program).toContain('Companies in CRM');
    expect(untouched.updatedAt).toBe(latest.updatedAt);
  });
  test('previews an MCP draft after sign-in and resolves renamed objects by ID', async ({
    page,
    retainer,
  }) => {
    const client = new Client({ name: 'browser-test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${retainer.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${retainer.keys.agent}` } },
      }),
    );
    try {
      const result = await callTool(client, 'prepare_build', {
        feature: 'dashboard',
        definition: { name: 'Company snapshot', program },
      });
      expect(result.body.ok).toBe(true);
      await retainer.request(
        '/schema/changes',
        {
          operations: [
            {
              op: 'rename_object',
              object: 'company',
              nameSingular: 'client',
              namePlural: 'clients',
            },
          ],
        },
        retainer.keys.user,
      );
      await retainer.request('/objects/client/records', { values: { name: 'Acme' } });
      await page.goto(`${retainer.url}${result.body.previewPath}`);
      await submitKey(page, retainer.keys.user);
      await expect(
        page.getByRole('region', { name: 'Companies tracked' }).getByText('1', { exact: true }),
      ).toBeVisible();
      await page.getByRole('button', { name: 'Save dashboard', exact: true }).click();
      await expect(page.getByRole('link', { name: 'Open dashboard' })).toBeVisible();
    } finally {
      await client.close();
    }
  });

  test('New dashboard opens chat with the dashboard skill selected', async ({ page, retainer }) => {
    retainer.anthropic?.enqueue({
      blocks: [{ type: 'text', text: 'I can show how deals are distributed across stages.' }],
      stopReason: 'end_turn',
    });
    await signIn(page, retainer.url, retainer.keys.user);
    await page.getByRole('link', { name: 'Dashboards', exact: true }).click();
    await page.getByRole('link', { name: 'Describe your own' }).click();
    await expect(page).toHaveURL(/\/chat\?new=dashboard$/);
    await expectHint(page, 'Chat', 'Save the dashboard to keep it.');
    await expect(page.getByRole('button', { name: 'Remove Dashboard skill' })).toBeVisible();
    const message = page.getByRole('textbox', { name: 'Message' });
    await expect(message).toBeEmpty();
    await message.fill('Show deals by stage');
    await message.press('Enter');
    await expect(page).toHaveURL(/\/chat\/[0-9a-f-]+$/);
    await expect(page.getByLabel('You')).toContainText('Help me build a dashboard');
    await expect(page.getByLabel('You')).toContainText('Show deals by stage');
    await expect(
      page.getByText('I can show how deals are distributed across stages.'),
    ).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    await message.press('/');
    const skills = page.getByRole('listbox', { name: 'Skills' });
    await expect(skills).toBeInViewport();
    await page.keyboard.type('v');
    await skills.getByRole('option', { name: /\/view/ }).click();
    await expect(page.getByRole('button', { name: 'Remove View skill' })).toBeVisible();
    await expect(message).toBeFocused();
  });
});
