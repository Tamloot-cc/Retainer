import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { callTool } from '../test/helpers/app.js';
import { expect, test } from './fixtures.js';
import { signIn } from './helpers.js';
import { chooseKeyLanguage } from './localization-helpers.js';

for (const width of [1440, 320]) {
  test.describe(`views and automation navigation at ${width}px`, () => {
    test.use({
      workspaceTemplate: 'sales',
      agentFixture: true,
      recordButtonFixture: true,
      initialView: 'off',
      locale: 'en-GB',
      viewport: { width, height: 850 },
      isMobile: width === 320,
      hasTouch: width === 320,
    });

    test('preserves records and view IDs across both interface languages', async ({
      page,
      retainer: r,
    }, info) => {
      const { record } = await r.request(
        '/objects/deal/records',
        {
          values: { name: 'דנה Levi · Acme Q4', stage: 'proposal' },
        },
        r.keys.user,
      );
      const view = await r.request(
        '/objects/deal/views',
        {
          name: 'דנה Levi · Pipeline',
          kind: 'table',
          filter: { stage: 'proposal' },
        },
        r.keys.user,
      );
      const dashboard = await r.request(
        '/dashboards',
        {
          name: 'דנה Levi · Snapshot',
          program: [
            'root = Dashboard("Company snapshot", [Metric("Companies tracked", companies.total)])',
            'companies = Query("aggregate_records", {object: "company"}, {total: 0})',
          ].join('\n'),
        },
        r.keys.user,
      );
      const extension = await r.installRecordButton();
      const client = new Client({ name: 'localization-browser-test', version: '1' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${r.url}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${r.keys.agent}` } },
        }),
      );
      let previewPath: string;
      try {
        const result = await callTool(client, 'prepare_build', {
          feature: 'dashboard',
          definition: {
            name: 'דנה Levi · Draft',
            program: [
              'root = Dashboard("דנה Levi · Draft", [Metric("Companies tracked", companies.total)])',
              'companies = Query("aggregate_records", {object: "company"}, {total: 0})',
            ].join('\n'),
          },
        });
        expect(result.body.ok).toBe(true);
        previewPath = result.body.previewPath;
      } finally {
        await client.close();
      }
      await signIn(page, r.url, r.keys.user);
      const path = `${r.url}/app/o/deal?view=${view.id}`;
      await page.goto(path);
      for (const locale of ['en', 'he'] as const) {
        const he = locale === 'he';
        if (he) {
          if (width === 320) await page.getByRole('button', { name: 'Open navigation' }).tap();
          await chooseKeyLanguage(page, 'he');
          if (width === 320) await page.keyboard.press('Escape');
        }
        await expect(page.locator('html')).toHaveAttribute('dir', he ? 'rtl' : 'ltr');
        await expect(page.getByText('דנה Levi · Acme Q4', { exact: true })).toBeVisible();
        expect(page.url()).toContain(`view=${view.id}`);
        await page.screenshot({ path: info.outputPath(`view-${locale}-${width}.png`) });
        if (width === 320) {
          await page.getByRole('button', { name: he ? 'כלי תצוגה' : 'View tools' }).tap();
          await page.getByRole('menuitem', { name: he ? 'מיון' : 'Sort', exact: true }).tap();
        } else {
          await page.getByRole('button', { name: he ? 'מיון' : 'Sort', exact: true }).click();
        }
        await expect(
          page.getByRole('dialog', { name: he ? 'מיון רשומות' : 'Sort records' }),
        ).toBeVisible();
        await page.screenshot({ path: info.outputPath(`view-sort-${locale}-${width}.png`) });
        await page.keyboard.press('Escape');
        expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(
          true,
        );

        await page.goto(`${r.url}/app/dashboards/${dashboard.id}`);
        await expect(page.getByRole('heading', { name: 'דנה Levi · Snapshot' })).toBeVisible();
        await expect(
          page.getByRole('region', { name: 'Companies tracked' }).getByText('0', { exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole('button', { name: he ? 'פעולות בלוח המחוונים' : 'Dashboard actions' }),
        ).toBeVisible();
        await page.screenshot({ path: info.outputPath(`dashboard-${locale}-${width}.png`) });

        await page.goto(`${r.url}/app/calendar`);
        await expect(
          page.getByRole('heading', { name: he ? 'לוח שנה' : 'Calendar', exact: true }),
        ).toBeVisible();
        await page.screenshot({ path: info.outputPath(`calendar-${locale}-${width}.png`) });

        await page.goto(`${r.url}/app/automations`);
        await expect(
          page.getByRole('heading', { name: he ? 'אוטומציות' : 'Automations', exact: true }),
        ).toBeVisible();
        await page.screenshot({ path: info.outputPath(`automations-${locale}-${width}.png`) });
        await page.goto(`${r.url}/app/extensions/${extension}?tab=runs`);
        await expect(
          page.getByRole('region', { name: he ? 'היסטוריית הרצות' : 'Run history' }),
        ).toBeVisible();
        await page.screenshot({ path: info.outputPath(`extensions-${locale}-${width}.png`) });

        await page.goto(`${r.url}${previewPath}`);
        await expect(
          page.getByRole('region', { name: 'Companies tracked' }).getByText('0', { exact: true }),
        ).toBeVisible();
        await page.screenshot({ path: info.outputPath(`build-preview-${locale}-${width}.png`) });
        await page.goto(path);
      }
      const result = await r.request(`/records/${record.id}`, undefined, r.keys.user);
      expect(result.fields.name).toBe('דנה Levi · Acme Q4');
    });
  });
}
