import { runCli } from '../src/operator/commands.js';
import { createOrganization } from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { expect, test } from './accounts-fixtures.js';
import { chooseAccountLanguage, enableHebrewPreview } from './localization-helpers.js';

const mixed = 'דנה Levi · Acme Q4';
const person = { email: 'staff-localization@example.test', name: 'Staff Dana' };
for (const width of [1440, 320]) {
  test.describe(`staff directory at ${width}px`, () => {
    test.use({
      platformAdmin: true,
      hostedOnboarding: true,
      withMicrosoft: false,
      locale: 'en-GB',
      viewport: { width, height: 850 },
      hasTouch: width === 320,
      isMobile: width === 320,
    });
    test('searches the same authorized workspace, including empty and recoverable failure states', async ({
      page,
      context,
      accounts: a,
    }, info) => {
      await enableHebrewPreview(context);
      await a.signIn(context, person);
      const [staff] = await a.owner<
        { id: string }[]
      >`select id from users where email=${person.email}`;
      if (!staff) throw new Error('Staff user not created');
      expect(
        await runCli(['platform-admin', 'grant', '--user-id', staff.id, '--json'], {
          sql: a.owner,
          out: () => {},
          err: (line) => {
            throw new Error(line);
          },
        }),
      ).toBe(0);
      const org = await createOrganization(a.owner, { name: 'לקוחות Acme' });
      const workspace = await createWorkspace(a.owner, {
        name: mixed,
        organization: org.id,
        template: 'sales',
      });
      for (const locale of ['en', 'he'] as const) {
        const he = locale === 'he';
        await page.goto(`${a.url}/app/account`);
        await chooseAccountLanguage(page, locale);
        await page.goto(`${a.url}/app/staff/workspaces`);
        const search = page.getByRole('searchbox', {
          name: he ? 'שם הארגון או סביבת העבודה' : 'Organization or workspace name',
          exact: true,
        });
        await search.fill('Levi');
        await search.press('Enter');
        const result = page.getByRole('link').filter({ hasText: mixed });
        await expect(result).toHaveAttribute('href', `/app/staff/w/${workspace.slug}/`);
        await expect(result).toBeVisible();
        await page.screenshot({ path: info.outputPath(`staff-directory-${locale}-${width}.png`) });
        await search.fill('nothingmatches');
        await search.press('Enter');
        await expect(
          page.getByText(he ? 'לא נמצאו סביבות עבודה.' : 'No workspaces found.', { exact: true }),
        ).toBeVisible();
        await page.route('**/account/platform-admin/workspaces?**', (route) =>
          route.fulfill({
            status: 500,
            json: { error: { code: 'internal_error', message: 'fixture read failure' } },
          }),
        );
        await search.fill('Acme Q4');
        await search.press('Enter');
        const error = page.getByRole('alert');
        await expect(error).toContainText(
          he ? 'לא ניתן לטעון את סביבות העבודה.' : 'Couldn’t load workspaces.',
        );
        await page.unroute('**/account/platform-admin/workspaces?**');
        await error
          .getByRole('button', { name: he ? 'ניסיון נוסף' : 'Try again', exact: true })
          .click();
        await expect(result).toBeVisible();
        expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(
          width,
        );
      }
    });
  });
}
