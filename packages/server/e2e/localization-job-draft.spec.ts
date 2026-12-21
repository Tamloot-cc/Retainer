import type { JobDraftReference, JobPlanVersionInput } from '@retainer/shared';
import { expect, test } from './accounts-fixtures.js';
import { chooseAccountLanguage, isolatedName } from './localization-helpers.js';

const profile = {
  name: 'דנה Levi',
  sub: 'browser-jobs-owner',
  email: 'localization-jobs@example.test',
};
const version = {
  name: 'דנה Levi · Follow-up Q4',
  goal: 'Check the synthetic handoff.',
  completionCriteria: 'The handoff was checked.',
  source:
    'export async function main(): Promise<JobReport> { return { ending: { kind: "finish", outcome: "Checked" }, notes: {}, log: "", changed: false }; }',
  inputSchema: { type: 'object', additionalProperties: false },
  grantCeiling: { records: [], tools: [], model: false },
  limits: { maxRuns: 2, maxDays: 3, maxSends: 0 },
  intentSteps: {},
} satisfies JobPlanVersionInput;

test.use({ jobsAuthoring: true, withMicrosoft: false, initialView: 'off' });

for (const width of [1440, 320]) {
  test.describe(`job draft language at ${width}px`, () => {
    test.use({
      viewport: { width, height: 850 },
      locale: 'en-GB',
      hasTouch: width === 320,
      isMobile: width === 320,
    });
    test('shows the same scheduled draft in both languages', async ({
      accounts,
      context,
      page,
    }, info) => {
      await accounts.signIn(context, profile);
      const created = await context.request.post(`${accounts.url}/account/workspaces`, {
        headers: { origin: accounts.url, 'x-retainer-client': 'web' },
        data: { name: 'Localization job workspace', template: 'sales' },
      });
      expect(created.status()).toBe(201);
      const workspace = (await created.json()) as { id: string; slug: string };
      const response = await context.request.post(`${accounts.url}/v1/job-drafts`, {
        headers: {
          origin: accounts.url,
          'x-retainer-client': 'web',
          'x-retainer-workspace': workspace.id,
        },
        data: {
          kind: 'shared',
          version,
          triggers: [{ mode: 'start', source: { kind: 'schedule', cron: '0 9 * * 1' } }],
        },
      });
      expect(response.ok(), await response.text()).toBe(true);
      const draft = (await response.json()) as JobDraftReference;
      await accounts.checkJobDrafts(workspace.id);
      for (const locale of ['en', 'he'] as const) {
        await page.goto(`${accounts.url}/app/account`);
        await chooseAccountLanguage(page, locale);
        await page.goto(new URL(draft.reviewPath, accounts.url).href);
        await expect(page.getByRole('heading', { name: version.name, exact: true })).toBeVisible();
        await expect(
          page.getByRole('region', {
            name:
              locale === 'he'
                ? `להפעיל את ${isolatedName(version.name)}?`
                : `Turn on ${isolatedName(version.name)}?`,
          }),
        ).toBeVisible();
        await expect(
          page.getByRole('link', { name: locale === 'he' ? 'פתיחת החלטה' : 'Open decision' }),
        ).toBeVisible();
        await expect(
          page.getByRole('region', { name: locale === 'he' ? 'מתי מתחילה' : 'When it starts' }),
        ).toBeVisible();
        await expect(
          page.getByRole('region', { name: locale === 'he' ? 'פעולות אפשריות' : 'What it can do' }),
        ).toBeVisible();
        await page.screenshot({ path: info.outputPath(`job-draft-${locale}-${width}.png`) });
        expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(
          true,
        );
      }
    });
  });
}
