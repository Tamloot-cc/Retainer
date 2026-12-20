import type { Page, TestInfo } from '@playwright/test';
import { personalAccount, workAccount } from '../test/helpers/microsoft.js';
import { expect, test } from './accounts-fixtures.js';
import { enableHebrewPreview, isolatedName } from './localization-helpers.js';

const mixed = 'דנה Levi · Acme Q4';
const email = 'dana@example.test';

async function evidence(page: Page, info: TestInfo, name: string, width: number) {
  expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(width);
  const path = info.outputPath(`${name}.png`);
  await page.mouse.move(0, 0);
  await page.screenshot({ path });
  await info.attach(name, { path, contentType: 'image/png' });
}

for (const width of [1440, 320]) {
  test(`sign-in and invitation use the same stored names on ${width}px in both languages`, async ({
    browser,
    accounts: a,
  }, info) => {
    const owner = await browser.newContext();
    try {
      await a.signIn(owner, { email: 'owner@example.test', name: 'Riley Owner' });
      const headers = { origin: a.url, 'x-retainer-client': 'web' };
      const created = await owner.request.post(`${a.url}/account/workspaces`, {
        headers,
        data: { name: mixed, template: 'starter' },
      });
      expect(created.status()).toBe(201);
      const workspace = await created.json();
      const rename = await owner.request.patch(
        `${a.url}/account/organizations/${workspace.organizationId}`,
        {
          headers,
          data: { name: mixed },
        },
      );
      expect(rename.ok()).toBeTruthy();
      const invited = await owner.request.post(
        `${a.url}/account/organizations/${workspace.organizationId}/invitations`,
        {
          headers,
          data: {
            email,
            role: 'member',
            workspaces: [{ workspaceId: workspace.id, role: 'viewer' }],
          },
        },
      );
      expect(invited.status()).toBe(201);
      const { link } = await invited.json();
      for (const locale of ['en', 'he'] as const) {
        const hebrew = locale === 'he';
        const context = await browser.newContext({
          locale: hebrew ? 'he-IL' : 'en-US',
          viewport: { width, height: width === 320 ? 700 : 1000 },
          isMobile: width === 320,
          hasTouch: width === 320,
        });
        try {
          await enableHebrewPreview(context);
          const page = await context.newPage();
          await page.goto(link);
          const google = page.getByRole('button', {
            name: hebrew ? 'המשך עם Google' : 'Continue with Google',
            exact: true,
          });
          await expect(google).toBeVisible();
          const microsoft = page.getByRole('button', {
            name: hebrew ? 'המשך עם Microsoft' : 'Continue with Microsoft',
            exact: true,
          });
          await expect(microsoft).toBeVisible();
          await expect(page.locator('html')).toHaveAttribute('dir', hebrew ? 'rtl' : 'ltr');
          await evidence(page, info, `signin-${locale}-${width}`, width);

          // A real failed provider callback leaves the sign-in choices available.
          a.microsoft?.signInNextAs(workAccount('unverified@contoso.test', { verified: false }));
          await microsoft.click();
          await expect(
            page.getByText(
              hebrew
                ? /אין לחשבון הזה כתובת דוא״ל מאומתת/
                : /That account has no verified email address/,
            ),
          ).toBeVisible();
          await expect(microsoft).toBeEnabled();
          await evidence(page, info, `signin-error-${locale}-${width}`, width);

          await a.signIn(context, {
            sub: 'entry-wrong',
            email: 'wrong@example.test',
            name: 'Wrong person',
          });
          await page.goto(link);
          await expect(
            page.getByText(hebrew ? /ההזמנה מיועדת לכתובת/ : /This invitation is for/),
          ).toBeVisible();
          await expect(
            page.getByRole('button', { name: hebrew ? 'קבלת ההזמנה' : 'Accept', exact: true }),
          ).toHaveCount(0);
          await evidence(page, info, `wrong-account-${locale}-${width}`, width);
          await page
            .getByRole('button', { name: hebrew ? 'התנתקות' : 'Sign out', exact: true })
            .click();
          await expect(google).toBeVisible();
          await expect(page).toHaveURL(link);

          await a.signIn(context, { sub: 'entry-dana', email, name: mixed });
          await page.goto(link);
          await expect(
            page.getByRole('heading', {
              name: `${hebrew ? 'הצטרפות ל־' : 'Join '}${isolatedName(mixed)}`,
              exact: true,
            }),
          ).toBeVisible();
          await expect(page.getByText(mixed, { exact: true }).first()).toBeVisible();
          const accept = page.getByRole('button', {
            name: hebrew ? 'קבלת ההזמנה' : 'Accept',
            exact: true,
          });
          await expect(accept).toBeEnabled();
          await expect(
            page.getByText(
              hebrew
                ? 'צופה: ניתן לראות את כל המידע בסביבת העבודה'
                : 'Viewer: can see everything in this workspace',
              { exact: false },
            ),
          ).toBeVisible();
          await evidence(page, info, `invitation-${locale}-${width}`, width);

          // A workspace the person hasn't joined cannot be opened by URL.
          const workspaceUrl = `${a.url}/app/w/${workspace.slug}/`;
          await page.goto(workspaceUrl);
          await expect(
            page.getByRole('heading', {
              name: hebrew
                ? 'אין אפשרות לפתוח את סביבת העבודה הזו'
                : "You can't open this workspace",
              exact: true,
            }),
          ).toBeVisible();
          await evidence(page, info, `no-access-${locale}-${width}`, width);

          // Test recovery from an expired/unknown invitation.
          await page.goto(`${a.url}/app/invite/unknown-token`);
          await expect(
            page.getByText(
              hebrew
                ? 'לא ניתן לטעון את ההזמנה. כדאי לבדוק את הקישור או לבקש הזמנה חדשה.'
                : 'Could not load the invitation. Check the link or ask for a new invitation.',
              { exact: true },
            ),
          ).toBeVisible();
          await evidence(page, info, `expired-invitation-${locale}-${width}`, width);
          if (hebrew) {
            await page.goto(link);
            const request = page.waitForRequest(
              (r) =>
                r.method() === 'POST' &&
                r.url().includes('/account/invitations/') &&
                r.url().endsWith('/accept'),
            );
            if (width === 320) await accept.tap();
            else await accept.press('Enter');
            expect((await request).url()).toContain('/account/invitations/');
            await expect(page).toHaveURL(workspaceUrl);
            const account = await context.request.get(`${a.url}/account`);
            const data = await account.json();
            expect(data.organizations[0].workspaces[0]).toMatchObject({
              id: workspace.id,
              name: mixed,
              role: 'viewer',
            });
          }
        } finally {
          await context.close();
        }
      }
    } finally {
      await owner.close();
    }
  });
}

test('preview off ignores a Hebrew browser and keeps the legacy sign-in', async ({
  browser,
  accounts: a,
}) => {
  const context = await browser.newContext({ locale: 'he-IL' });
  try {
    const page = await context.newPage();
    await page.goto(`${a.url}/app/`);
    await expect(
      page.getByRole('button', { name: 'Continue with Google', exact: true }),
    ).toBeVisible();
    await expect(page.locator('html')).toHaveCSS('direction', 'ltr');
    a.microsoft?.signInNextAs(personalAccount('mia@example.test', 'Mia'));
    await page.getByRole('button', { name: 'Continue with Microsoft', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Welcome, Mia', exact: true })).toBeVisible();
  } finally {
    await context.close();
  }
});

test('the root boot failure has localized recovery and the same page can be reloaded', async ({
  browser,
  accounts: a,
}, info) => {
  for (const locale of ['en', 'he'] as const) {
    const context = await browser.newContext({ locale: locale === 'he' ? 'he-IL' : 'en-US' });
    try {
      await enableHebrewPreview(context);
      const page = await context.newPage();
      await page.route(`${a.url}/account`, (route) =>
        route.fulfill({
          status: 500,
          json: { error: { code: 'internal_error', message: 'synthetic diagnostic' } },
        }),
      );
      await page.goto(`${a.url}/app/`);
      await expect(
        page
          .getByRole('alert')
          .getByText(
            locale === 'he'
              ? 'לא ניתן להתחבר ל־Retainer. יש לרענן את הדף ולנסות שוב.'
              : 'Retainer could not be reached. Reload the page to try again.',
            { exact: true },
          ),
      ).toBeVisible();
      await evidence(page, info, `boot-error-${locale}-1440`, 1440);
      await page.unroute(`${a.url}/account`);
      await page.reload();
      await expect(
        page.getByRole('button', {
          name: locale === 'he' ? 'המשך עם Google' : 'Continue with Google',
          exact: true,
        }),
      ).toBeVisible();
    } finally {
      await context.close();
    }
  }
});
