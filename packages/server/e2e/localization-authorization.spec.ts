import { createHash, randomBytes } from 'node:crypto';
import type { Page, TestInfo } from '@playwright/test';
import { ensureCliClient } from '../src/accounts/cli-logins.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { CLAUDE_CLIENT_ID, CLAUDE_REDIRECT } from '../test/helpers/oauth.js';
import { expect, test } from './accounts-fixtures.js';
import { refreshVisiblePage } from './helpers.js';
import { chooseAccountLanguage, isolatedName } from './localization-helpers.js';

const owner = {
  sub: 'localization-approval-owner',
  name: 'דנה Levi · Acme Q4',
  email: 'localization-approval@example.test',
};
const mixed = 'Studio ירושלים · Q4';
const iso = isolatedName;

function authorize(
  origin: string,
  clientId: string,
  redirect: string,
  resource: string,
  scope: string,
  state = 'localization-test',
) {
  const verifier = randomBytes(32).toString('base64url');
  return `${origin}/account/auth/oauth2/authorize?${new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirect,
    state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    resource: `${origin}${resource}`,
    scope,
  })}`;
}

async function language(page: Page, origin: string, locale: 'en' | 'he') {
  await page.goto(`${origin}/app/account`);
  await chooseAccountLanguage(page, locale);
}

async function consent(page: Page, address: string) {
  await page.goto(address);
  await expect(page).toHaveURL(/\/app\/oauth\/consent\?/);
}

async function evidence(page: Page, info: TestInfo, name: string) {
  expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(
    page.viewportSize()?.width ?? 0,
  );
  await page.mouse.move(0, 0);
  const path = info.outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: true });
  await info.attach(name, { path, contentType: 'image/png' });
}

for (const width of [1440, 320]) {
  test.describe(`${width}px authorization`, () => {
    test.use({
      locale: 'en-GB',
      viewport: { width, height: width === 320 ? 800 : 1000 },
      hasTouch: width === 320,
      isMobile: width === 320,
      standaloneOAuth: true,
    });

    test('reviews personal and recorder access, preserving exact OAuth query and consent values', async ({
      page,
      context,
      accounts: a,
    }, info) => {
      await a.signIn(context, owner);
      const org = await createOrganization(a.owner, { name: 'Localization' });
      await setOrganizationMember(a.owner, {
        organization: org.id,
        email: owner.email,
        role: 'owner',
      });
      const workspace = await createWorkspace(a.owner, {
        organization: org.id,
        name: mixed,
        template: 'starter',
      });
      await createWorkspace(a.owner, {
        organization: org.id,
        name: 'Second workspace',
        template: 'starter',
      });
      const address = authorize(
        a.url,
        CLAUDE_CLIENT_ID,
        CLAUDE_REDIRECT,
        '/mcp',
        'read write offline_access',
      );
      const redirect = 'http://127.0.0.1:55245/callback';
      await page.route(`${redirect}?*`, (route) => route.fulfill({ body: 'Recorder callback' }));
      const recorderAddress = authorize(
        a.url,
        'retainer-companion',
        redirect,
        '/recorder',
        'recorder offline_access',
        randomBytes(32).toString('base64url'),
      );
      for (const locale of ['en', 'he'] as const) {
        await language(page, a.url, locale);
        await consent(page, address);
        await expect(
          page.getByRole('heading', {
            name:
              locale === 'he'
                ? `חיבור ${iso('Claude')} ל־Retainer`
                : `Connect ${iso('Claude')} to Retainer`,
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          page.getByRole('button', { name: locale === 'he' ? 'אישור' : 'Allow', exact: true }),
        ).toBeDisabled();
        await page.getByRole('radio', { name: mixed, exact: true }).check();
        const checkbox = page.getByRole('checkbox', {
          name:
            locale === 'he'
              ? 'לאפשר לאפליקציה לבקש ממך אישור לאוטומציות'
              : 'Let this app ask you to approve automations',
          exact: true,
        });
        await expect(checkbox).not.toBeChecked();
        await checkbox.check();
        await expect(page.getByText('claude.ai', { exact: true })).toBeVisible();
        await evidence(page, info, `personal-${locale}-${width}`);
        await consent(page, recorderAddress);
        await page.getByRole('radio', { name: mixed, exact: true }).check();
        const linkedIn = page.getByRole('checkbox', {
          name: locale === 'he' ? 'לאפשר סנכרון הודעות מ־LinkedIn' : 'Allow LinkedIn message sync',
        });
        await expect(linkedIn).not.toBeChecked();
        await linkedIn.check();
        await page.getByRole('radio', { name: 'Second workspace', exact: true }).check();
        await page.getByRole('radio', { name: mixed, exact: true }).check();
        await expect(linkedIn).not.toBeChecked();
        await linkedIn.check();
        await evidence(page, info, `recorder-${locale}-${width}`);
      }
      const recorderQuery = new URL(page.url()).search.slice(1);
      const recorderWrite = page.waitForRequest(
        (r) => r.method() === 'POST' && r.url().endsWith('/account/oauth/consent'),
      );
      await page.getByRole('button', { name: 'אישור', exact: true }).click();
      expect((await recorderWrite).postDataJSON()).toEqual({
        oauth_query: recorderQuery,
        accept: true,
        workspaceId: workspace.id,
        recorderSchedule: true,
        recorderLinkedIn: true,
      });
      await expect(page).toHaveURL(/127\.0\.0\.1:55245\/callback\?/);
      await expect
        .poll(
          async () =>
            await a.owner`select r.workspace_id,r.recorder_schedule,r.recorder_linkedin from oauth_consents c join oauth_grant_references r on r.id=c.reference_id where c.client_id='retainer-companion'`,
        )
        .toEqual([
          { workspace_id: workspace.id, recorder_schedule: true, recorder_linkedin: true },
        ]);

      await consent(page, address);
      await page.getByRole('radio', { name: mixed, exact: true }).check();
      await page
        .getByRole('checkbox', { name: 'לאפשר לאפליקציה לבקש ממך אישור לאוטומציות' })
        .check();
      const checkbox = page.getByRole('checkbox', {
        name: 'לאפשר לאפליקציה לבקש ממך אישור לאוטומציות',
      });
      const original = await checkbox.elementHandle();
      await page.route(
        '**/account/oauth/client?*',
        (route) =>
          route.fulfill({
            status: 503,
            json: { error: { code: 'unavailable', message: 'secret diagnostic' } },
          }),
        { times: 1 },
      );
      await refreshVisiblePage(page);
      await expect(page.getByText('לא ניתן לבדוק את בקשת החיבור')).toBeVisible();
      await expect(page.getByRole('button', { name: 'אישור', exact: true })).toBeDisabled();
      await expect(checkbox).toBeChecked();
      await evidence(page, info, `consent-refresh-he-${width}`);
      await page.getByRole('button', { name: 'ניסיון נוסף', exact: true }).click();
      await expect(page.getByRole('button', { name: 'אישור', exact: true })).toBeEnabled();
      expect(await checkbox.evaluate((current, previous) => current === previous, original)).toBe(
        true,
      );
      await expect(checkbox).toBeChecked();
      const query = new URL(page.url()).search.slice(1);
      let writes = 0;
      await page.route('**/account/oauth/consent', async (route) => {
        writes++;
        expect(route.request().postDataJSON()).toEqual({
          oauth_query: query,
          accept: true,
          workspaceId: workspace.id,
          clientDecisions: true,
        });
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        await route.fulfill({
          status: 503,
          json: { error: { code: 'unavailable', message: 'secret diagnostic' } },
        });
      });
      await page.getByRole('button', { name: 'אישור', exact: true }).click();
      await expect(
        page.getByText(
          'לא ניתן לוודא שהחיבור הושלם. יש לבדוק את האפליקציות המחוברות בחשבון שלך לפני יצירת חיבור נוסף.',
        ),
      ).toBeVisible();
      await expect(page.getByText('secret diagnostic')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'אישור', exact: true })).toBeDisabled();
      await expect(page.getByRole('button', { name: 'ביטול', exact: true })).toBeDisabled();
      expect(writes).toBe(1);
      await evidence(page, info, `consent-recovery-he-${width}`);
      expect(
        await a.owner`select reference_id from oauth_consents where client_id=${CLAUDE_CLIENT_ID}`,
      ).toEqual([{ reference_id: workspace.id }]);
      await page.getByRole('alert').getByRole('link', { name: 'החשבון שלך' }).click();
      await expect(page.getByRole('heading', { name: 'אפליקציות מחוברות' })).toBeVisible();
      await expect(
        page.getByRole('button', {
          name: `ניתוק ${iso('Claude')} של ${iso(owner.name)} בסביבת העבודה ${iso(mixed)}`,
          exact: true,
        }),
      ).toBeVisible();
    });

    test('installation consent reviews the same generation and restricts access to admins', async ({
      page,
      context,
      browser,
      accounts: a,
    }, info) => {
      const app = a.standalone;
      if (!app) throw new Error('Missing standalone fixture');

      await a.signIn(context, owner);
      const org = await createOrganization(a.owner, { name: 'Extensions test' });
      await setOrganizationMember(a.owner, {
        organization: org.id,
        email: owner.email,
        role: 'owner',
      });
      const workspace = await createWorkspace(a.owner, {
        organization: org.id,
        name: mixed,
        template: 'sales',
      });
      await page.goto(`${a.url}/app/w/${workspace.slug}/extensions`);
      await page.getByRole('link', { name: 'Set up browser-workspace-app', exact: true }).click();
      await page.getByRole('button', { name: 'Install', exact: true }).click();
      await expect(page.getByText('Active', { exact: true })).toBeVisible();
      const [installation] = await a.owner<
        { id: string; grant_generation: number }[]
      >`select id,grant_generation from extension_installations where workspace_id=${workspace.id}`;
      if (!installation) throw new Error('Missing installation');
      await page.route('https://workspace-app.example/**', (route) =>
        route.fulfill({ body: 'Workspace app callback' }),
      );
      const address = authorize(
        a.url,
        app.clientId,
        app.redirectUri,
        '/v1',
        'read write offline_access',
      );
      for (const locale of ['en', 'he'] as const) {
        await language(page, a.url, locale);
        await consent(page, address);
        await expect(
          page.getByRole('heading', {
            name:
              locale === 'he'
                ? `חיבור ${iso('Browser workspace app')} לסביבת העבודה הזאת`
                : `Connect ${iso('Browser workspace app')} to this workspace`,
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          page.getByRole('combobox', {
            name: locale === 'he' ? 'סביבת עבודה' : 'Workspace',
            exact: true,
          }),
        ).toHaveValue(workspace.id);
        await expect(
          page.getByRole('button', { name: locale === 'he' ? 'אישור' : 'Allow', exact: true }),
        ).toBeEnabled();
        await evidence(page, info, `installation-${locale}-${width}`);
      }
      const query = new URL(page.url()).search.slice(1);
      const write = page.waitForRequest(
        (r) => r.method() === 'POST' && r.url().endsWith('/account/oauth/consent'),
      );
      await page.getByRole('button', { name: 'אישור', exact: true }).click();
      expect((await write).postDataJSON()).toEqual({
        oauth_query: query,
        accept: true,
        workspaceId: workspace.id,
        installationId: installation.id,
        expectedGeneration: installation.grant_generation,
      });
      await expect(page).toHaveURL(/^https:\/\/workspace-app\.example\/callback\?/);
      expect(
        await a.owner`select installation_id from extension_credentials where installation_id=${installation.id} and kind='oauth' and not pending`,
      ).toEqual([{ installation_id: installation.id }]);
      const reader = await browser.newContext({ locale: 'he-IL' });
      try {
        await a.signIn(reader, {
          name: 'Viewer',
          email: 'localization-approval-viewer@example.test',
        });
        await setOrganizationMember(a.owner, {
          organization: org.id,
          email: 'localization-approval-viewer@example.test',
          role: 'member',
        });
        await setWorkspaceMember(a.owner, {
          workspace: workspace.id,
          email: 'localization-approval-viewer@example.test',
          role: 'viewer',
        });
        const other = await reader.newPage();
        await other.setViewportSize({ width, height: width === 320 ? 800 : 1000 });
        await consent(other, address);
        await expect(
          other.getByText('רק מנהל מערכת בסביבת העבודה יכול לחבר את האפליקציה הזאת.'),
        ).toBeVisible();
        await expect(other.getByRole('button', { name: 'אישור', exact: true })).toBeDisabled();
        await evidence(other, info, `installation-viewer-he-${width}`);
      } finally {
        await reader.close();
      }
    });

    test('CLI consent, no-passkey risk and uncertain decision recovery', async ({
      page,
      context,
      accounts: a,
    }, info) => {
      await a.signIn(context, owner);
      const org = await createOrganization(a.owner, { name: 'CLI localization' });
      await setOrganizationMember(a.owner, {
        organization: org.id,
        email: owner.email,
        role: 'owner',
      });
      const workspace = await createWorkspace(a.owner, {
        organization: org.id,
        name: mixed,
        template: 'starter',
      });
      await ensureCliClient(a.owner, a.url);
      const machine = 'MacBook · ירושלים';
      const state = `${randomBytes(32).toString('base64url')}.${Buffer.from(machine).toString('base64url')}`;
      const redirect = 'http://127.0.0.1:55245/callback';
      await page.route(`${redirect}?*`, (route) => route.fulfill({ body: 'CLI callback' }));
      const address = authorize(
        a.url,
        'retainer-cli',
        redirect,
        '/cli',
        'read offline_access',
        state,
      );
      for (const locale of ['en', 'he'] as const) {
        await language(page, a.url, locale);
        await consent(page, address);
        await expect(
          page.getByRole('heading', {
            name: locale === 'he' ? 'חיבור Retainer CLI' : 'Connect the Retainer CLI',
            exact: true,
          }),
        ).toBeVisible();
        await expect(page.getByText(machine, { exact: true })).toBeVisible();
        await expect(page.getByText(owner.name, { exact: true })).toBeVisible();
        await evidence(page, info, `cli-consent-${locale}-${width}`);
      }
      // A stale session can fail consent. The person must still be able to
      // sign out and resume the same signed request after signing back in.
      const signedQuery = new URL(page.url()).search;
      await page.route(
        '**/account/oauth/consent',
        (route) =>
          route.fulfill({
            status: 401,
            json: { error: { code: 'unauthorized', message: 'expired session' } },
          }),
        { times: 1 },
      );
      await page.getByRole('button', { name: 'אישור החיבור', exact: true }).click();
      await expect(page.getByText('יש להתחבר כדי להמשיך.', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'אישור החיבור', exact: true })).toBeDisabled();
      await expect(page.getByRole('button', { name: 'דחייה', exact: true })).toBeDisabled();
      const signOut = page.getByRole('button', { name: 'התנתקות', exact: true });
      await expect(signOut).toBeEnabled();
      await evidence(page, info, `cli-consent-access-he-${width}`);
      expect(await a.owner`select id from cli_logins`).toHaveLength(0);
      await signOut.click();
      await expect(
        page.getByRole('button', { name: 'Continue with Google', exact: true }),
      ).toBeVisible();
      expect(new URL(page.url()).search).toBe(signedQuery);
      await a.signIn(context, owner);
      await page.reload();
      await expect(
        page.getByRole('heading', { name: 'חיבור Retainer CLI', exact: true }),
      ).toBeVisible();
      await expect(page.getByRole('button', { name: 'אישור החיבור', exact: true })).toBeEnabled();
      const query = new URL(page.url()).search.slice(1);
      const write = page.waitForRequest(
        (r) => r.method() === 'POST' && r.url().endsWith('/account/oauth/consent'),
      );
      await page.getByRole('button', { name: 'אישור החיבור', exact: true }).click();
      expect((await write).postDataJSON()).toEqual({ oauth_query: query, accept: true });
      await expect(page).toHaveURL(/127\.0\.0\.1:55245\/callback\?/);
      const [login] = await a.owner<
        { id: string }[]
      >`select id from cli_logins where machine_name=${machine}`;
      if (!login) throw new Error('Missing CLI login');
      const [elevation, action] = await a.owner<
        { id: string }[]
      >`insert into cli_approvals(login_id,kind,workspace_id,action,action_hash,expires_at) values
        (${login.id},'elevation',${workspace.id},'{"operation":"elevate","arguments":{"minutes":30,"unattended":true,"reason":"Review duplicates · סקירה"}}','risk',now()+interval '10 minutes'),
        (${login.id},'action',${workspace.id},'{"operation":"archive job plan","arguments":{"name":"Renewals · לקוחות","id":"01900000-0000-7000-8000-000000000000"}}','archive',now()+interval '10 minutes') returning id`;
      if (!elevation || !action) throw new Error('Missing CLI requests');
      for (const locale of ['en', 'he'] as const) {
        await language(page, a.url, locale);
        await page.goto(`${a.url}/app/cli/approve/${elevation.id}`);
        await expect(
          page.getByRole('heading', {
            name: locale === 'he' ? 'גישת CLI ללא השגחה' : 'Unattended CLI access',
          }),
        ).toBeVisible();
        await expect(page.getByText('Review duplicates · סקירה', { exact: true })).toBeVisible();
        await expect(
          page.getByRole('button', { name: locale === 'he' ? 'אישור' : 'Allow', exact: true }),
        ).toBeDisabled();
        await page
          .getByText(locale === 'he' ? 'מה עדיין דורש אישור?' : 'What still needs approval?', {
            exact: true,
          })
          .click();
        await evidence(page, info, `cli-unattended-${locale}-${width}`);
        await page.goto(`${a.url}/app/cli/approve/${action.id}`);
        await expect(
          page.getByText(locale === 'he' ? /להעביר את תוכנית המשימות/ : /Archive job plan/),
        ).toBeVisible();
        await evidence(page, info, `cli-action-${locale}-${width}`);
      }
      let submissions = 0;
      await page.route(`**/account/cli/approvals/${action.id}/decide`, async (route) => {
        submissions++;
        expect(route.request().postDataJSON()).toEqual({ allow: false });
        expect((await route.fetch()).ok()).toBe(true);
        await route.fulfill({
          status: 503,
          json: { error: { code: 'unavailable', message: 'secret diagnostic' } },
        });
      });
      await page.getByRole('button', { name: 'דחייה', exact: true }).click();
      await expect(
        page.getByText('לא ניתן לוודא שההחלטה נשמרה. יש לבדוק את מצב הבקשה לפני קבלת החלטה נוספת.'),
      ).toBeVisible();
      await expect(page.getByRole('button', { name: 'אישור', exact: true })).toBeDisabled();
      await expect(page.getByRole('button', { name: 'דחייה', exact: true })).toBeDisabled();
      await evidence(page, info, `cli-decision-recovery-he-${width}`);
      await page.getByRole('button', { name: 'בדיקת מצב הבקשה' }).click();
      await expect(page.getByText('הבקשה הזאת נדחתה.')).toBeVisible();
      await expect(page.getByRole('button', { name: 'דחייה', exact: true })).toHaveCount(0);
      expect(submissions).toBe(1);
      expect(await a.owner`select status from cli_approvals where id=${action.id}`).toEqual([
        { status: 'denied' },
      ]);
      const cdp = await context.newCDPSession(page);
      await cdp.send('WebAuthn.enable');
      const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: {
          protocol: 'ctap2',
          transport: 'internal',
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
          automaticPresenceSimulation: true,
        },
      });
      try {
        await page.goto(`${a.url}/app/account`);
        await page.getByRole('button', { name: 'הוספת מפתח גישה', exact: true }).click();
        await expect.poll(async () => (await a.owner`select id from passkeys`).length).toBe(1);
        await page.goto(`${a.url}/app/cli/approve/${elevation.id}`);
        const allowWithPasskey = page.getByRole('button', {
          name: 'אישור עם מפתח גישה',
          exact: true,
        });
        await expect(allowWithPasskey).toBeEnabled();
        await evidence(page, info, `cli-passkey-he-${width}`);
        const decision = page.waitForRequest(
          (r) => r.method() === 'POST' && r.url().endsWith(`/cli/approvals/${elevation.id}/decide`),
        );
        await allowWithPasskey.click();
        expect((await decision).postDataJSON()).toMatchObject({
          allow: true,
          assertion: {
            id: expect.any(String),
            response: { authenticatorData: expect.any(String) },
          },
        });
        await expect(page.getByText('הבקשה אושרה. אפשר לחזור למסוף.')).toBeVisible();
        await expect(page.getByText('לא תועדו פעולות.')).toBeVisible();
        expect(
          await a.owner`select approval_id from cli_windows where approval_id=${elevation.id}`,
        ).toEqual([{ approval_id: elevation.id }]);
        await a.owner`insert into cli_notices(window_id,kind,detail,undo,urgent) values(${elevation.id},'Archived job plan','Archived synthetic Renewals plan.','This can''t be undone.',true)`;
        const command = `retainer workspace rename "Studio Jerusalem" --workspace ${workspace.id}`;
        const before = 'Studio Jerusalem';
        await a.owner`insert into cli_notices(window_id,kind,detail,undo,urgent,presentation)
          values(${elevation.id},'Renamed workspace','Renamed synthetic workspace',${command},false,
            ${a.owner.json({
              event: { type: 'renamed_workspace', before, after: mixed },
              undo: { kind: 'command', command },
            })})`;
        for (const locale of ['he', 'en'] as const) {
          if (locale === 'en') await language(page, a.url, locale);
          await page.goto(`${a.url}/app/cli/approve/${elevation.id}`);
          await expect(
            page.getByRole('heading', {
              name: locale === 'he' ? 'היסטוריה' : 'History',
              exact: true,
            }),
          ).toBeVisible();
          await expect(
            page.getByText('Archived synthetic Renewals plan.', { exact: true }),
          ).toBeVisible();
          await expect(
            page.getByText(locale === 'he' ? 'שם סביבת העבודה שונה' : 'Renamed workspace', {
              exact: true,
            }),
          ).toBeVisible();
          await expect(
            page.getByText(locale === 'he' ? /השם שונה מ־/ : /Renamed.*Studio Jerusalem/),
          ).toContainText(mixed);
          await expect(page.getByText(command, { exact: true })).toHaveAttribute('dir', 'ltr');
          await evidence(page, info, `cli-history-${locale}-${width}`);
        }
      } finally {
        await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId });
      }
    });
  });
}
