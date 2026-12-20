import type { Page, TestInfo } from '@playwright/test';
import { runCli } from '../src/operator/commands.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { expect, test } from './accounts-fixtures.js';
import {
  chooseAccountLanguage,
  enableHebrewPreview,
  isolatedName,
} from './localization-helpers.js';

const person = {
  sub: 'localization-account-dana',
  email: 'dana-localization@example.test',
  name: 'דנה Levi · Acme Q4',
};
const workspaceName = 'Studio ירושלים · Q4';
const appName = 'Claude · צוות';
const machine = 'MacBook דנה';
const passkeyName = 'מחשב Dana Q4';
const iso = isolatedName;

async function evidence(page: Page, info: TestInfo, name: string) {
  expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(
    page.viewportSize()?.width ?? 0,
  );
  const path = info.outputPath(`${name}.png`);
  await page.mouse.move(0, 0);
  await page.screenshot({ path, fullPage: !(await page.getByRole('dialog').isVisible()) });
  await info.attach(name, { path, contentType: 'image/png' });
}

for (const width of [1440, 320]) {
  test.describe(`${width}px account`, () => {
    test.use({
      locale: 'en-GB',
      viewport: { width, height: width === 320 ? 720 : 1000 },
      hasTouch: width === 320,
      isMobile: width === 320,
    });
    test(`populated account stays mounted and usable in English and Hebrew at ${width}px`, async ({
      page,
      context,
      accounts: a,
      browser,
    }, info) => {
      await enableHebrewPreview(context);
      await a.signIn(context, person);
      const other = await browser.newContext();
      try {
        await a.signIn(other, { email: 'owner@example.test', name: 'Riley Owner' });
        const org = await createOrganization(a.owner, { name: 'לקוחות Acme' });
        await setOrganizationMember(a.owner, {
          organization: org.id,
          email: person.email,
          role: 'member',
        });
        await setOrganizationMember(a.owner, {
          organization: org.id,
          email: 'owner@example.test',
          role: 'owner',
        });
        const workspace = await createWorkspace(a.owner, {
          organization: org.id,
          name: workspaceName,
          template: 'starter',
        });
        await setWorkspaceMember(a.owner, {
          workspace: workspace.id,
          email: person.email,
          role: 'viewer',
        });
        const owned = await createOrganization(a.owner, { name: 'Dana Studio' });
        await setOrganizationMember(a.owner, {
          organization: owned.id,
          email: person.email,
          role: 'owner',
        });
        const ownedWorkspace = await createWorkspace(a.owner, {
          organization: owned.id,
          name: 'Acme Sales',
          template: 'starter',
        });
        const [user] = await a.owner<
          { id: string }[]
        >`select id from users where email=${person.email}`;
        const [owner] = await a.owner<
          { id: string }[]
        >`select id from users where email='owner@example.test'`;
        if (!user || !owner) throw new Error('Missing users');
        await a.owner`insert into oauth_clients (client_id, name, redirect_uris) values ('synthetic-claude', ${appName}, ${['https://example.test/callback']})`;
        const [consent] = await a.owner<
          { id: string }[]
        >`insert into oauth_consents (client_id,user_id,reference_id,scopes,created_at,updated_at)
        values ('synthetic-claude', ${user.id}, ${workspace.id}, ${['read', 'write', 'schema:write']}, '2026-11-07T13:45:00Z', now()) returning id`;
        const [otherConsent] = await a.owner<
          { id: string }[]
        >`insert into oauth_consents (client_id,user_id,reference_id,scopes,created_at,updated_at)
        values ('synthetic-claude', ${owner.id}, ${workspace.id}, ${['read']}, now(), now()) returning id`;
        if (!otherConsent) throw new Error('Missing other consent');
        const [login] = await a.owner<
          { id: string }[]
        >`insert into cli_logins (user_id,machine_name) values (${user.id}, ${machine}) returning id`;
        if (!login || !consent) throw new Error('Missing app fixtures');
        const [elevation] = await a.owner<
          { id: string; expires_at: Date }[]
        >`insert into cli_approvals (login_id,kind,workspace_id,action,action_hash,status,expires_at)
        values (${login.id}, 'elevation', ${workspace.id}, '{"operation":"elevate","arguments":{"minutes":30}}','fixture','approved',now()+interval '30 minutes') returning id, expires_at`;
        if (!elevation) throw new Error('Missing CLI window');
        const [secondElevation] = await a.owner<
          { id: string }[]
        >`insert into cli_approvals (login_id,kind,workspace_id,action,action_hash,status,expires_at)
          values (${login.id}, 'elevation', ${ownedWorkspace.id}, '{"operation":"elevate","arguments":{"minutes":30}}','fixture-two','approved',now()+interval '30 minutes') returning id`;
        if (!secondElevation) throw new Error('Missing second CLI window');
        const [recorder] = await a.owner<
          { id: string }[]
        >`insert into oauth_grant_references (workspace_id,kind,recorder_schedule,recorder_linkedin) values (${workspace.id},'recorder',true,true) returning id`;
        if (!recorder) throw new Error('Missing recorder reference');
        await a.owner`insert into oauth_clients (client_id,name,redirect_uris) values ('synthetic-recorder','Retainer Recorder', ${['https://example.test/recorder']})`;
        await a.owner`insert into oauth_consents (client_id,user_id,reference_id,scopes,created_at,updated_at) values ('synthetic-recorder',${user.id},${recorder.id},${['recorder']},now(),now())`;
        await page.setViewportSize({ width, height: width === 320 ? 720 : 1000 });
        const cdp = await context.newCDPSession(page);
        await cdp.send('WebAuthn.enable');
        await cdp.send('WebAuthn.addVirtualAuthenticator', {
          options: {
            protocol: 'ctap2',
            transport: 'internal',
            hasResidentKey: true,
            hasUserVerification: true,
            isUserVerified: true,
            automaticPresenceSimulation: true,
          },
        });
        await page.goto(`${a.url}/app/account`);
        await chooseAccountLanguage(page, 'en');
        await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();
        await expect(page.getByText('You have no passkeys yet.')).toBeVisible();
        const connectionResponse = await page.request.get(`${a.url}/account/connections`);
        const { connections } = (await connectionResponse.json()) as {
          connections: { id: string; app: { name: string }; cliMachineName?: string }[];
        };
        expect(connections.find((c) => c.id === login.id)).toMatchObject({
          app: { name: `Retainer CLI on ${machine}` },
          cliMachineName: machine,
        });
        expect(connections.find((c) => c.id === consent.id)).not.toHaveProperty('cliMachineName');
        expect(connections.some((c) => c.id === otherConsent.id)).toBe(false);
        const refused = await page.request.delete(
          `${a.url}/account/connections/${otherConsent.id}`,
          { headers: { origin: a.url, 'x-retainer-client': 'web' } },
        );
        expect(refused.status()).toBe(403);
        if (width === 1440) {
          const settings = await other.newPage();
          await settings.goto(`${a.url}/app/w/${workspace.slug}/settings?tab=connections`);
          await expect(
            settings
              .getByRole('row', { name: /Riley Owner/ })
              .getByRole('button', { name: 'Disconnect', exact: true }),
          ).toBeVisible();
          await settings.close();
        }
        await expect(
          page.getByRole('button', {
            name: `Disconnect Retainer CLI on ${iso(machine)}`,
            exact: true,
          }),
        ).toBeVisible();
        const clock = new Intl.DateTimeFormat('en-GB', {
          hour: 'numeric',
          minute: '2-digit',
          second: '2-digit',
        }).format(elevation.expires_at);
        await expect(page.getByText(clock, { exact: true }).first()).toBeVisible();
        await page.getByRole('button', { name: 'Add a passkey', exact: true }).click();
        await expect
          .poll(async () => await a.owner`select id from passkeys where user_id=${user.id}`)
          .toHaveLength(1);
        const [key] = await a.owner<
          { id: string; name: string }[]
        >`select id,name from passkeys where user_id=${user.id}`;
        if (!key) throw new Error('Missing passkey');
        const rename = page.getByRole('button', { name: `Rename ${iso(key.name)}`, exact: true });
        await rename.click();
        const dialog = page.getByRole('dialog', { name: 'Rename passkey' });
        await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toBeFocused();
        await evidence(page, info, `rename-en-${width}`);
        await page.keyboard.press('Escape');
        await expect(rename).toBeFocused();
        await evidence(page, info, `account-en-${width}`);
        const mounted = await page.locator('main').evaluateHandle((node) => node);
        const accountRequests: string[] = [];
        page.on('request', (r) => {
          if (r.method() !== 'GET') accountRequests.push(r.url());
        });
        await chooseAccountLanguage(page, 'he');
        expect(
          await page.locator('main').evaluate((node, previous) => node === previous, mounted),
        ).toBe(true);
        await expect(page.getByRole('heading', { name: 'החשבון שלך' })).toBeVisible();
        const cliDisconnect = page.getByRole('button', {
          name: `ניתוק Retainer CLI במכשיר ${iso(machine)}`,
          exact: true,
        });
        await expect(cliDisconnect).toBeVisible();
        await expect(page.getByText(clock, { exact: true }).first()).toBeVisible();
        await expect(page.getByText('Riley Owner', { exact: true })).toHaveCount(0);
        await expect(page.getByRole('link', { name: workspaceName, exact: true })).toHaveAttribute(
          'href',
          `/app/w/${workspace.slug}/`,
        );
        await expect(
          page.getByText('כל סביבות העבודה שיש לך גישה אליהן', { exact: false }),
        ).toBeVisible();
        await expect(
          page.getByText('קריאת לוח הזמנים שלך וגישה להקלטות שלך', { exact: false }),
        ).toBeVisible();
        await expect(
          page.getByText('סנכרון הודעות LinkedIn עם אנשי קשר תואמים', { exact: false }),
        ).toBeVisible();
        await evidence(page, info, `account-he-${width}`);
        const heRename = page.getByRole('button', {
          name: `שינוי השם של ${iso(key.name)}`,
          exact: true,
        });
        await heRename.click();
        const heDialog = page.getByRole('dialog', { name: 'שינוי שם מפתח הגישה' });
        await expect(heDialog.getByRole('textbox', { name: 'שם', exact: true })).toBeFocused();
        await heDialog.getByRole('textbox').fill(passkeyName);
        await evidence(page, info, `rename-he-${width}`);
        const renameRequest = page.waitForRequest((r) =>
          r.url().endsWith('/passkey/update-passkey'),
        );
        await heDialog.getByRole('button', { name: 'שמירה', exact: true }).click();
        expect((await renameRequest).postDataJSON()).toEqual({ id: key.id, name: passkeyName });
        await expect(page.getByText(passkeyName, { exact: true })).toBeVisible();
        expect(await a.owner`select name from passkeys where id=${key.id}`).toEqual([
          { name: passkeyName },
        ]);
        const disconnect = page.getByRole('button', {
          name: `ניתוק ${iso(appName)} של ${iso(person.name)} בסביבת העבודה ${iso(workspaceName)}`,
          exact: true,
        });
        if (width === 320)
          expect((await disconnect.boundingBox())?.height).toBeGreaterThanOrEqual(44);
        await disconnect.click();
        const disconnectDialog = page.getByRole('dialog', {
          name: `לנתק את ${iso(appName)}?`,
          exact: true,
        });
        await expect(
          disconnectDialog.getByRole('button', { name: 'סגירה', exact: true }),
        ).toBeVisible();
        await evidence(page, info, `disconnect-he-${width}`);
        await page.keyboard.press('Escape');
        await expect(disconnect).toBeFocused();
        // The server commits the disconnect, but the response is lost. The UI
        // must ask the person to refresh the list, never submit another delete.
        await page.route(
          `**/account/connections/${consent.id}`,
          async (r) => {
            const response = await r.fetch();
            expect(response.status()).toBe(204);
            await r.fulfill({
              status: 502,
              json: { error: { code: 'internal_error', message: 'synthetic lost response' } },
            });
          },
          { times: 1 },
        );
        await disconnect.click();
        await disconnectDialog.getByRole('button', { name: 'ניתוק', exact: true }).click();
        await expect(
          page.getByText('לא ניתן לוודא שהאפליקציה נותקה.', { exact: false }),
        ).toBeVisible();
        await expect(disconnect).toBeDisabled();
        await expect(page.getByText('HTTP 502', { exact: true })).not.toBeVisible();
        await page.getByText('פרטים טכניים', { exact: true }).click();
        await expect(page.getByText('HTTP 502', { exact: true })).toBeVisible();
        await evidence(page, info, `disconnect-error-he-${width}`);
        await page.getByRole('button', { name: 'טעינת הרשימה מחדש' }).click();
        await expect(disconnect).toHaveCount(0);
        expect(
          accountRequests.filter((url) => url.endsWith(`/connections/${consent.id}`)),
        ).toHaveLength(1);
        expect(
          await a.owner`select id from oauth_consents where client_id='synthetic-claude'`,
        ).toHaveLength(1);
        const endRequest = page.waitForRequest((r) =>
          r.url().endsWith(`/cli/approvals/${elevation.id}/end`),
        );
        await page
          .getByRole('button', {
            name: `סיום חלון גישה של CLI במכשיר ${iso(machine)} עבור ${iso(workspaceName)}`,
            exact: true,
          })
          .click();
        expect((await endRequest).method()).toBe('POST');
        await expect(
          page.getByRole('button', {
            name: `סיום חלון גישה של CLI במכשיר ${iso(machine)} עבור ${iso(workspaceName)}`,
            exact: true,
          }),
        ).toHaveCount(0);
        if (width === 1440)
          await expect(
            page.getByRole('button', {
              name: `סיום חלון גישה של CLI במכשיר ${iso(machine)} עבור ${iso(ownedWorkspace.name)}`,
              exact: true,
            }),
          ).toBeFocused();
        expect(await a.owner`select status from cli_approvals where id=${elevation.id}`).toEqual([
          { status: 'ended' },
        ]);
        // Cancel the real device ceremony at the platform boundary, then retry
        // using the virtual authenticator. No remove write may be sent on cancel.
        await page.evaluate(
          `(() => { const original = navigator.credentials.get.bind(navigator.credentials); navigator.credentials.get = async (...args) => { navigator.credentials.get = original; throw new DOMException('Canceled', 'NotAllowedError'); }; })()`,
        );
        const remove = page.getByRole('button', { name: `הסרת ${iso(passkeyName)}`, exact: true });
        await remove.click();
        await expect(
          page.getByText('אימות המכשיר בוטל או שזמן האימות הסתיים. אפשר לנסות שוב.'),
        ).toBeVisible();
        await expect(remove).toBeEnabled();
        expect(await a.owner`select id from passkeys where id=${key.id}`).toHaveLength(1);
        expect(
          accountRequests.filter((url) => url.endsWith(`/passkeys/${key.id}/remove`)),
        ).toHaveLength(0);
        await remove.click();
        await expect(page.getByText('אין לך עדיין מפתחות גישה.')).toBeVisible();
        expect(await a.owner`select id from passkeys where id=${key.id}`).toHaveLength(0);
        if (width === 1440)
          await expect(
            page.getByRole('button', { name: 'הוספת מפתח גישה', exact: true }),
          ).toBeFocused();
        await cliDisconnect.click();
        const cliDialog = page.getByRole('dialog', {
          name: `לנתק את Retainer CLI במכשיר ${iso(machine)}?`,
          exact: true,
        });
        await cliDialog.getByRole('button', { name: 'ניתוק', exact: true }).click();
        await expect(cliDialog).not.toBeVisible();
        await expect(cliDisconnect).toHaveCount(0);
        await expect(
          page.getByRole('heading', { name: 'חלונות גישה פעילים של Retainer CLI' }),
        ).toHaveCount(0);
        expect(
          await a.owner`select status from cli_approvals where id=${secondElevation.id}`,
        ).toEqual([{ status: 'ended' }]);
        await page.getByRole('button', { name: 'יציאה מכל המכשירים', exact: true }).click();
        await expect(page.getByRole('dialog', { name: 'לצאת מכל המכשירים?' })).toBeVisible();
        await evidence(page, info, `sign-out-he-${width}`);
        await page.keyboard.press('Escape');
        await expect(
          page.getByRole('button', { name: 'יציאה מכל המכשירים', exact: true }),
        ).toBeFocused();
        await chooseAccountLanguage(page, 'en');
        await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();
      } finally {
        await other.close();
      }
    });
  });
}

test('recent sign-in and unknown sign-out result have localized recovery', async ({
  page,
  context,
  browser,
  accounts: a,
}, info) => {
  await enableHebrewPreview(context);
  await a.signIn(context, person);
  const second = await browser.newContext();
  try {
    await a.signIn(second, person);
    await page.goto(`${a.url}/app/account`);
    await chooseAccountLanguage(page, 'he');
    await expect(page.getByText('אין לך עדיין מפתחות גישה.')).toBeVisible();
    await a.owner`update sessions set created_at=now()-interval '2 days'`;
    await page.getByRole('button', { name: 'הוספת מפתח גישה' }).click();
    await expect(
      page.getByText('מטעמי אבטחה, הוספת מפתח גישה מחייבת כניסה עדכנית לחשבון.', { exact: false }),
    ).toBeVisible();
    await evidence(page, info, 'recent-sign-in-he');
    await chooseAccountLanguage(page, 'en');
    await expect(
      page.getByText('adding a passkey needs a recent sign-in', { exact: false }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in again', exact: true })).toBeVisible();
    await page.route(
      '**/account/auth/revoke-sessions',
      (r) => r.fulfill({ status: 502, json: { message: 'synthetic uncertain revoke' } }),
      { times: 1 },
    );
    await page.getByRole('button', { name: 'Sign out everywhere', exact: true }).click();
    await page
      .getByRole('dialog', { name: 'Sign out everywhere?' })
      .getByRole('button', { name: 'Sign out everywhere' })
      .click();
    await expect(
      page.getByText('Could not confirm that every session ended.', { exact: false }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reload page', exact: true })).toBeFocused();
    await chooseAccountLanguage(page, 'he');
    await expect(
      page.getByText('לא ניתן לוודא שכל החיבורים הסתיימו.', { exact: false }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'טעינת הדף מחדש' }).click();
    await page.getByRole('button', { name: 'יציאה מכל המכשירים', exact: true }).click();
    await page
      .getByRole('dialog', { name: 'לצאת מכל המכשירים?' })
      .getByRole('button', { name: 'יציאה מכל המכשירים' })
      .click();
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
    expect(await a.owner`select id from sessions`).toHaveLength(0);
    expect((await second.request.get(`${a.url}/account`)).status()).toBe(401);
  } finally {
    await second.close();
  }
});

test('read failures, permissions and a lost rename result recover with the real account list', async ({
  page,
  context,
  accounts: a,
}, info) => {
  await enableHebrewPreview(context);
  await a.signIn(context, person);
  const org = await createOrganization(a.owner, { name: 'Shared team' });
  await setOrganizationMember(a.owner, {
    organization: org.id,
    email: person.email,
    role: 'member',
  });
  const workspace = await createWorkspace(a.owner, {
    organization: org.id,
    name: 'Shared workspace',
    template: 'starter',
  });
  await setWorkspaceMember(a.owner, {
    workspace: workspace.id,
    email: person.email,
    role: 'editor',
  });
  await page.route('**/account/connections', (r) =>
    r.fulfill({
      status: 403,
      json: { error: { code: 'forbidden', message: 'private diagnostic' } },
    }),
  );
  await page.route('**/account/auth/passkey/list-user-passkeys', (r) =>
    r.fulfill({ status: 502, json: { code: 'UNKNOWN_ERROR', message: 'private diagnostic' } }),
  );
  await page.goto(`${a.url}/app/account`);
  await chooseAccountLanguage(page, 'he');
  await expect(page.getByText('לא ניתן לטעון את האפליקציות המחוברות')).toBeVisible();
  await expect(page.getByText('אין לך גישה למידע הזה.', { exact: true })).toBeVisible();
  await expect(page.getByText('לא ניתן לטעון את מפתחות הגישה שלך.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'הוספת מפתח גישה' })).toBeDisabled();
  await expect(page.getByText('private diagnostic')).toHaveCount(0);
  await evidence(page, info, 'read-errors-he');
  await page.unroute('**/account/auth/passkey/list-user-passkeys');
  await page.getByRole('button', { name: 'ניסיון נוסף', exact: true }).click();
  await expect(page.getByText('אין לך עדיין מפתחות גישה.')).toBeVisible();
  await page.unroute('**/account/connections');
  await page.reload();
  await expect(page.getByText('אין אפליקציות מחוברות')).toBeVisible();
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await page.getByRole('button', { name: 'הוספת מפתח גישה' }).click();
  await expect.poll(async () => await a.owner`select id from passkeys`).toHaveLength(1);
  const [key] = await a.owner<{ id: string; name: string }[]>`select id,name from passkeys`;
  if (!key) throw new Error('Missing passkey');
  await page.getByRole('button', { name: `שינוי השם של ${iso(key.name)}`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'שינוי שם מפתח הגישה' });
  await dialog.getByRole('textbox', { name: 'שם' }).fill('   ');
  await dialog.getByRole('button', { name: 'שמירה' }).click();
  await expect(dialog.getByText('יש להזין שם.')).toBeVisible();
  await dialog.getByRole('textbox', { name: 'שם' }).fill(passkeyName);
  await page.route(
    '**/account/auth/passkey/update-passkey',
    async (route) => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.fulfill({
        status: 502,
        json: { code: 'UNKNOWN_ERROR', message: 'synthetic lost response' },
      });
    },
    { times: 1 },
  );
  await dialog.getByRole('button', { name: 'שמירה' }).click();
  await expect(dialog.getByText('לא ניתן לוודא שהשם החדש נשמר.', { exact: false })).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'שם' })).toHaveValue(passkeyName);
  await expect(dialog.getByRole('button', { name: 'שמירה' })).toBeDisabled();
  await evidence(page, info, 'rename-error-he');
  await dialog.getByRole('button', { name: 'טעינת הדף מחדש' }).click();
  await expect(page.getByText(passkeyName, { exact: true })).toBeVisible();
  expect(await a.owner`select name from passkeys where id=${key.id}`).toEqual([
    { name: passkeyName },
  ]);
  // The actor's editor role and workspace ID have not changed.
  const response = await page.request.get(`${a.url}/account`);
  expect(await response.json()).toMatchObject({
    organizations: [{ workspaces: [{ id: workspace.id, role: 'editor' }] }],
  });
});

test.describe('staff account', () => {
  test.use({ platformAdmin: true, hostedOnboarding: true, withMicrosoft: false });
  test('localizes the staff link without granting workspace memberships', async ({
    page,
    context,
    accounts: a,
  }, info) => {
    await enableHebrewPreview(context);
    await a.signIn(context, person);
    const [user] = await a.owner<
      { id: string }[]
    >`select id from users where email=${person.email}`;
    if (!user) throw new Error('Missing staff user');
    expect(
      await runCli(['platform-admin', 'grant', '--user-id', user.id, '--json'], {
        sql: a.owner,
        out: () => {},
        err: (line) => {
          throw new Error(line);
        },
      }),
    ).toBe(0);
    await page.goto(`${a.url}/app/account`);
    await chooseAccountLanguage(page, 'en');
    await expect(
      page.getByRole('link', { name: 'Manage workspaces', exact: true }),
    ).toHaveAttribute('href', '/app/staff/workspaces');
    await expect(page.getByText("You're not in any workspace yet.")).toBeVisible();
    await chooseAccountLanguage(page, 'he');
    await expect(
      page.getByRole('link', { name: 'ניהול סביבות עבודה', exact: true }),
    ).toHaveAttribute('href', '/app/staff/workspaces');
    await expect(page.getByText('אין לך עדיין גישה לשום סביבת עבודה.')).toBeVisible();
    await expect(page.getByText('אין אפליקציות מחוברות')).toBeVisible();
    await evidence(page, info, 'staff-account-he');
    expect(
      await a.owner`select user_id from organization_members where user_id=${user.id}`,
    ).toHaveLength(0);
    expect(
      await a.owner`select user_id from workspace_members where user_id=${user.id}`,
    ).toHaveLength(0);
  });
});
