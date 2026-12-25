import type { Page, TestInfo } from '@playwright/test';
import {
  createOrganization,
  setOrganizationLimits,
  setOrganizationMember,
  setWorkspaceMember,
} from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { expect, test } from './accounts-fixtures.js';
import { refreshVisiblePage } from './helpers.js';
import { chooseAccountLanguage, isolatedName } from './localization-helpers.js';

const mixed = 'דנה Levi · Acme Q4';
const workspaceName = 'Studio ירושלים · Q4';
const orgName = 'לקוחות Acme';
const owner = { name: 'Riley Owner', email: 'owner-settings@example.test' };
const member = { name: mixed, email: 'member-settings@example.test' };
const candidate = { name: 'Ben Candidate', email: 'candidate-settings@example.test' };
const appName = 'Claude · צוות';
const iso = isolatedName;

async function evidence(page: Page, info: TestInfo, filename: string) {
  expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(
    page.viewportSize()?.width ?? 0,
  );
  const path = info.outputPath(`${filename}.png`);
  await page.mouse.move(0, 0);
  await page.screenshot({ path, fullPage: !(await page.getByRole('dialog').isVisible()) });
  await info.attach(filename, { path, contentType: 'image/png' });
}

async function openAccountLanguage(page: Page, url: string, language: 'en' | 'he') {
  await page.goto(`${url}/app/account`);
  await chooseAccountLanguage(page, language);
}

for (const width of [1440, 320]) {
  test.describe(`${width}px Settings`, () => {
    test.use({
      locale: 'en-GB',
      viewport: { width, height: width === 320 ? 800 : 1000 },
      hasTouch: width === 320,
      isMobile: width === 320,
      jobsAuthoring: true,
      whatsappFixture: true,
    });
    test('owner manages the same workspace and organization in English and Hebrew', async ({
      page,
      context,
      browser,
      accounts: a,
    }, info) => {
      await a.signIn(context, owner);
      const reader = await browser.newContext({ locale: 'he-IL' });
      const other = await browser.newContext({ locale: 'he-IL' });
      try {
        await a.signIn(reader, member);

        await a.signIn(other, candidate);
        const org = await createOrganization(a.owner, { name: orgName });
        const workspace = await createWorkspace(a.owner, {
          organization: org.id,
          name: workspaceName,
          template: 'starter',
        });
        await createWorkspace(a.owner, {
          organization: org.id,
          name: 'Second workspace',
          template: 'starter',
        });
        for (const [person, role] of [
          [owner, 'owner'],
          [member, 'member'],
          [candidate, 'member'],
        ] as const)
          await setOrganizationMember(a.owner, { organization: org.id, email: person.email, role });
        await setWorkspaceMember(a.owner, {
          workspace: workspace.id,
          email: member.email,
          role: 'editor',
        });
        const [target] = await a.owner<
          { id: string }[]
        >`select id from users where email=${member.email}`;
        if (!target) throw new Error('Missing member fixture');
        await a.owner`insert into oauth_clients (client_id, name, redirect_uris) values ('settings-claude', ${appName}, ${['https://example.test/callback']})`;
        const [consent] = await a.owner<
          { id: string }[]
        >`insert into oauth_consents (client_id,user_id,reference_id,scopes,created_at,updated_at) values ('settings-claude', ${target.id}, ${workspace.id}, ${['read']}, '2026-11-07T13:45:00Z', now()) returning id`;
        if (!consent) throw new Error('Missing connection fixture');
        const [candidateUser] = await a.owner<
          { id: string }[]
        >`select id from users where email=${candidate.email}`;
        if (!candidateUser) throw new Error('Missing candidate fixture');
        const settings = `${a.url}/app/w/${workspace.slug}/settings`;
        const memberPath = `/account/workspaces/${workspace.id}/members/${target.id}`;
        const invitationPath = `/account/organizations/${org.id}/invitations`;
        const keysPath = `/account/workspaces/${workspace.id}/keys`;
        const activate = async (locator: ReturnType<Page['getByRole']>) =>
          width === 320 ? locator.tap() : locator.click();
        await openAccountLanguage(page, a.url, 'en');
        await page.goto(settings);
        await expect(page.getByRole('heading', { name: 'Members', exact: true })).toBeVisible();
        await expect(page.getByText(mixed, { exact: true })).toBeVisible();
        await expect(page.getByLabel('Workspace name', { exact: true })).toHaveValue(workspaceName);
        await evidence(page, info, `workspace-en-${width}`);
        const sections = page.getByRole('navigation', { name: 'Settings sections' });
        await activate(sections.getByRole('button', { name: 'Memory', exact: true }));
        await expect(
          page.getByRole('heading', { name: 'About this workspace', exact: true }),
        ).toBeVisible();
        await expect(
          page.getByText('Agents add what they learn about this team here.'),
        ).toBeVisible();
        await expect(
          page.getByText('Agents that work for you add what they learn about you here.'),
        ).toBeVisible();
        await evidence(page, info, `memory-en-${width}`);
        await activate(sections.getByRole('button', { name: 'Organization', exact: true }));
        await expect(page.getByLabel('Organization name')).toHaveValue(orgName);
        await evidence(page, info, `organization-en-${width}`);
        await activate(sections.getByRole('button', { name: 'Connections', exact: true }));
        await expect(page.getByRole('heading', { name: 'API keys' })).toBeVisible();
        await evidence(page, info, `connections-en-${width}`);
        await openAccountLanguage(page, a.url, 'he');
        await page.goto(settings);
        await expect(page.getByRole('heading', { name: 'חברים', exact: true })).toBeVisible();
        await expect(page.getByLabel('שם סביבת העבודה', { exact: true })).toHaveValue(
          workspaceName,
        );
        await expect(page.getByText(mixed, { exact: true })).toBeVisible();
        await evidence(page, info, `workspace-he-${width}`);
        const zone = page.getByRole('button', { name: 'אזור זמן UTC', exact: true });
        await activate(zone);
        await page
          .getByRole('combobox', { name: 'חיפוש \u2068אזור זמן\u2069' })
          .fill('Asia/Jerusalem');
        await activate(page.getByRole('option', { name: 'Asia/Jerusalem', exact: true }));
        const zoneRequest = page.waitForRequest(
          (r) => r.url().endsWith('/v1/workspace/time-zone') && r.method() === 'PUT',
        );
        await activate(page.getByRole('button', { name: 'שמירת אזור זמן' }));
        expect((await zoneRequest).postDataJSON()).toEqual({ timeZone: 'Asia/Jerusalem' });
        await expect(page.getByText('אזור הזמן נשמר.')).toBeVisible();
        const otherPage = await other.newPage();
        await otherPage.goto(settings);
        await expect(
          otherPage.getByRole('heading', { name: 'אין אפשרות לפתוח את סביבת העבודה הזו' }),
        ).toBeVisible();
        const add = page.getByRole('button', { name: 'הוספת חבר', exact: true });
        await activate(add);
        const addDialog = page.getByRole('dialog', { name: 'הוספת אדם מהארגון' });
        await activate(addDialog.getByRole('button', { name: /אדם/ }));
        await activate(page.getByRole('option', { name: candidate.name, exact: true }));
        const addRequest = page.waitForRequest(
          (r) =>
            r.url().endsWith(`/account/workspaces/${workspace.id}/members/${candidateUser.id}`) &&
            r.method() === 'PUT',
        );
        await activate(addDialog.getByRole('button', { name: 'הוספה', exact: true }));
        expect((await addRequest).postDataJSON()).toEqual({ role: 'editor' });
        await expect(page.getByText(candidate.name, { exact: true })).toBeVisible();
        await activate(
          page.getByRole('button', { name: `הסרת ${iso(candidate.name)}`, exact: true }),
        );
        const removeDialog = page.getByRole('dialog', {
          name: `להסיר את ${iso(candidate.name)} מ־${iso(workspaceName)}?`,
        });
        await expect(removeDialog).toBeVisible();
        await activate(removeDialog.getByRole('button', { name: 'הסרה', exact: true }));
        await expect(page.getByText(candidate.name, { exact: true })).toHaveCount(0);
        const heSections = page.getByRole('navigation', { name: 'מדורי הגדרות' });
        await activate(heSections.getByRole('button', { name: 'זיכרון', exact: true }));
        await expect(
          page.getByRole('heading', { name: 'על סביבת העבודה', exact: true }),
        ).toBeVisible();
        await expect(page.getByText('כאן הסוכנים שומרים את מה שלמדו על הצוות.')).toBeVisible();
        await expect(
          page.getByText('כאן הסוכנים שעובדים עבורך שומרים את מה שלמדו עליך.'),
        ).toBeVisible();
        await evidence(page, info, `memory-he-${width}`);
        await activate(heSections.getByRole('button', { name: 'סביבת עבודה', exact: true }));
        // Switch a workspace role using the stored member ID and enum.
        const role = page.getByRole('button', {
          name: `התפקיד של ${iso(mixed)} עורך`,
          exact: true,
        });
        await role.scrollIntoViewIfNeeded();
        await activate(role);
        await expect(
          page.getByRole('listbox', { name: `התפקיד של ${iso(mixed)}`, exact: true }),
        ).toBeVisible();
        const roleRequest = page.waitForRequest(
          (r) => r.url().endsWith(memberPath) && r.method() === 'PUT',
        );
        await activate(page.getByRole('option', { name: 'צופה', exact: true }));
        expect((await roleRequest).postDataJSON()).toEqual({ role: 'viewer' });
        await expect(
          page.getByRole('button', { name: `התפקיד של ${iso(mixed)} צופה`, exact: true }),
        ).toBeVisible();
        const invite = page.getByRole('button', { name: 'הזמנה', exact: true });
        await activate(invite);
        const dialog = page.getByRole('dialog', {
          name: `הזמנה אל ${iso(workspaceName)}`,
          exact: true,
        });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByRole('textbox', { name: 'דוא״ל' })).toBeFocused();
        await evidence(page, info, `invite-he-${width}`);
        await page.keyboard.press('Escape');
        await expect(invite).toBeFocused();
        await activate(invite);
        await dialog.getByRole('textbox', { name: 'דוא״ל' }).fill('fresh@example.test');
        const request = page.waitForRequest(
          (r) => r.url().endsWith(invitationPath) && r.method() === 'POST',
        );
        await activate(dialog.getByRole('button', { name: 'יצירת קישור להזמנה' }));
        expect((await request).postDataJSON()).toEqual({
          email: 'fresh@example.test',
          role: 'member',
          workspaces: [{ workspaceId: workspace.id, role: 'editor' }],
        });
        await expect(dialog.getByRole('button', { name: 'העתקת קישור להזמנה' })).toBeVisible();
        await activate(dialog.getByRole('button', { name: 'סיום' }));
        await expect(page.getByText('fresh@example.test', { exact: true })).toBeVisible();
        await activate(invite);
        await expect(dialog.getByRole('textbox', { name: 'דוא״ל' })).toBeVisible();
        await expect(dialog.getByRole('button', { name: 'העתקת קישור להזמנה' })).toHaveCount(0);
        await page.keyboard.press('Escape');
        const [invitation] = await a.owner<
          { id: string }[]
        >`select id from invitations where organization_id=${org.id} and email='fresh@example.test'`;
        if (!invitation) throw new Error('Missing invitation');
        const revokeInvitation = page.waitForRequest(
          (r) => r.url().endsWith(`${invitationPath}/${invitation.id}`) && r.method() === 'DELETE',
        );
        await activate(
          page.getByRole('button', {
            name: `ביטול ההזמנה עבור ${iso('fresh@example.test')}`,
            exact: true,
          }),
        );
        await revokeInvitation;
        await expect(page.getByText('fresh@example.test', { exact: true })).toHaveCount(0);
        const readerPage = await reader.newPage();
        await readerPage.goto(settings);
        await expect(readerPage.getByRole('heading', { name: 'חברים' })).toBeVisible();
        await expect(readerPage.getByRole('button', { name: 'ארגון', exact: true })).toHaveCount(0);
        await expect(readerPage.getByLabel('שם סביבת העבודה', { exact: true })).toHaveCount(0);
        await expect(readerPage.getByRole('button', { name: 'הזמנה', exact: true })).toHaveCount(0);
        await expect(readerPage.getByRole('row', { name: new RegExp(member.email) })).toContainText(
          'צופה',
        );
        // Organization and connected apps in Hebrew, preserving membership names.
        await activate(heSections.getByRole('button', { name: 'ארגון', exact: true }));
        await expect(page.getByLabel('שם הארגון')).toHaveValue(orgName);
        await evidence(page, info, `organization-he-${width}`);
        const organizationName = page.getByLabel('שם הארגון');
        await organizationName.fill('Acme צוות');
        const rename = page.waitForRequest(
          (r) => r.url().endsWith(`/account/organizations/${org.id}`) && r.method() === 'PATCH',
        );
        await organizationName.press('ControlOrMeta+s');
        expect((await rename).postDataJSON()).toEqual({ name: 'Acme צוות' });
        await expect
          .poll(async () => await a.owner`select name from organizations where id=${org.id}`)
          .toEqual([{ name: 'Acme צוות' }]);
        const candidateRole = page.getByRole('button', {
          name: `התפקיד בארגון של ${iso(candidate.name)} חבר`,
          exact: true,
        });
        await activate(candidateRole);
        const adminRole = page.waitForRequest(
          (r) =>
            r.url().endsWith(`/account/organizations/${org.id}/members/${candidateUser.id}`) &&
            r.method() === 'PATCH',
        );
        await activate(page.getByRole('option', { name: 'מנהל מערכת', exact: true }));
        expect((await adminRole).postDataJSON()).toEqual({ role: 'admin' });
        await expect(
          page.getByRole('button', {
            name: `התפקיד בארגון של ${iso(candidate.name)} מנהל מערכת`,
            exact: true,
          }),
        ).toBeVisible();
        await otherPage.goto(`${settings}?tab=organization`);
        await expect(otherPage.getByRole('heading', { name: 'שם הארגון' })).toBeVisible();
        await expect(otherPage.getByRole('textbox', { name: 'שם הארגון' })).toHaveCount(0);
        await expect(otherPage.getByRole('button', { name: new RegExp(owner.name) })).toHaveCount(
          0,
        );
        await activate(heSections.getByRole('button', { name: 'חיבורים', exact: true }));
        await expect(page.getByRole('heading', { name: 'מפתחות API' })).toBeVisible();
        await expect(page.getByText(appName, { exact: true })).toBeVisible();
        await evidence(page, info, `connections-he-${width}`);
        const disconnect = page.getByRole('button', {
          name: `ניתוק ${iso(appName)} של ${iso(mixed)} בסביבת העבודה ${iso(workspaceName)}`,
          exact: true,
        });
        await activate(disconnect);
        const disconnectRequest = page.waitForRequest(
          (r) => r.url().endsWith(`/account/connections/${consent.id}`) && r.method() === 'DELETE',
        );
        await activate(
          page.getByRole('dialog').getByRole('button', { name: 'ניתוק', exact: true }),
        );
        await disconnectRequest;
        await expect(page.getByText(appName, { exact: true })).toHaveCount(0);
        const createKey = page.getByRole('button', { name: 'יצירת מפתח', exact: true });
        await activate(createKey);
        const keyDialog = page.getByRole('dialog', { name: 'יצירת מפתח API' });
        await keyDialog.getByRole('textbox', { name: 'שם', exact: true }).fill('סוכן Sales');
        await activate(keyDialog.getByRole('button', { name: 'קריאה בלבד', exact: true }));
        await evidence(page, info, `key-he-${width}`);
        // The server commits the key, but the browser loses the response. A second submission is blocked.
        await page.route(`**${keysPath}`, async (route) => {
          if (route.request().method() !== 'POST') return route.continue();
          const response = await route.fetch();
          expect(response.status()).toBe(201);
          await route.abort();
        });
        const keyRequest = page.waitForRequest(
          (r) => r.url().endsWith(keysPath) && r.method() === 'POST',
        );
        await activate(keyDialog.getByRole('button', { name: 'יצירת מפתח', exact: true }));
        expect((await keyRequest).postDataJSON()).toEqual({
          name: 'סוכן Sales',
          access: 'read',
          worksForMe: false,
        });
        await expect(keyDialog.getByRole('alert')).toContainText('לא ניתן לוודא שהמפתח נוצר');
        await expect(
          keyDialog.getByRole('button', { name: 'יצירת מפתח', exact: true }),
        ).toBeDisabled();
        await evidence(page, info, `key-recovery-he-${width}`);
        await page.unroute(`**${keysPath}`);
        await activate(keyDialog.getByRole('button', { name: 'טעינת הדף מחדש' }));
        await expect(page.getByText('סוכן Sales', { exact: true })).toBeVisible();
        expect(
          await a.owner`select name from api_keys where workspace_id=${workspace.id} and name='סוכן Sales'`,
        ).toHaveLength(1);
        await activate(
          page.getByRole('button', { name: `ביטול גישה עבור ${iso('סוכן Sales')}`, exact: true }),
        );
        const revoke = page.getByRole('dialog');
        await activate(revoke.getByRole('button', { name: 'ביטול גישה', exact: true }));
        await expect(page.getByText('אין עדיין מפתחות API')).toBeVisible();
        // Real server and database, synthetic Meta egress only.
        await activate(page.getByRole('button', { name: 'חיבור WhatsApp', exact: true }));
        await expect(page.getByText(/^החיבור יפעל ב.*עם ההרשאות שלך\.$/)).toBeVisible();
        await page.getByRole('textbox', { name: 'מספר WhatsApp', exact: true }).fill('123');
        await activate(page.getByRole('button', { name: 'שליחת קוד ב־WhatsApp' }));
        await expect(page.getByRole('alert')).toContainText('קידומת מדינה');
        await expect(
          page.getByRole('textbox', { name: 'מספר WhatsApp', exact: true }),
        ).toHaveAttribute('aria-invalid', 'true');
        await expect(
          page.getByRole('textbox', { name: 'מספר WhatsApp', exact: true }),
        ).toBeFocused();
        await page
          .getByRole('textbox', { name: 'מספר WhatsApp', exact: true })
          .fill('+12125550105');
        await activate(page.getByRole('button', { name: 'שליחת קוד ב־WhatsApp' }));
        const code = page.getByRole('textbox', { name: 'קוד אימות' });
        await expect(code).toBeFocused();
        // Returning to the tab during a service outage keeps the current form and draft.
        await code.fill('123');
        const mountedCode = await code.evaluateHandle((element) => element);
        await page.route('**/v1/agent/whatsapp', (route) =>
          route.fulfill({
            status: 503,
            json: { error: { code: 'unavailable', message: 'internal detail' } },
          }),
        );
        await refreshVisiblePage(page);
        const statusError = page
          .getByRole('alert')
          .filter({ hasText: 'לא ניתן לטעון את הגדרות WhatsApp' });
        await expect(statusError).toBeVisible();
        await expect(code).toHaveValue('123');
        await expect(page.getByRole('button', { name: 'אימות וחיבור' })).toBeDisabled();
        await evidence(page, info, `whatsapp-refresh-he-${width}`);
        await page.unroute('**/v1/agent/whatsapp');
        await activate(statusError.getByRole('button', { name: 'ניסיון נוסף' }));
        await expect(statusError).toHaveCount(0);
        expect(await code.evaluate((node, previous) => node === previous, mountedCode)).toBe(true);
        await expect(code).toHaveValue('123');
        const realCode = a.lastWhatsAppCode();
        if (!realCode) throw new Error('Missing fixture code');
        await code.fill(realCode === '000000' ? '111111' : '000000');
        await activate(page.getByRole('button', { name: 'אימות וחיבור' }));
        await expect(page.getByRole('alert')).toContainText('הקוד שגוי או שפג תוקפו');
        await expect(code).toHaveAttribute('aria-invalid', 'true');
        await expect(code).toBeFocused();
        await code.fill(realCode);
        await activate(page.getByRole('button', { name: 'אימות וחיבור' }));
        await expect(page.getByRole('link', { name: 'פתיחת צ׳אט ב־WhatsApp' })).toBeVisible();
        await evidence(page, info, `whatsapp-he-${width}`);
      } finally {
        await reader.close();
        await other.close();
      }
    });
  });
}

test('creates, renames and deletes a workspace from the organization Settings journey', async ({
  page,
  context,
  accounts: a,
}, info) => {
  await a.signIn(context, owner);
  const org = await createOrganization(a.owner, { name: orgName });
  await setOrganizationMember(a.owner, { organization: org.id, email: owner.email, role: 'owner' });
  const first = await createWorkspace(a.owner, {
    organization: org.id,
    name: workspaceName,
    template: 'starter',
  });
  await createWorkspace(a.owner, { organization: org.id, name: 'Second', template: 'starter' });
  await openAccountLanguage(page, a.url, 'he');
  await page.goto(`${a.url}/app/w/${first.slug}/settings?tab=organization`);
  await expect(page.getByLabel('שם הארגון')).toHaveValue(orgName);
  // The workspace switcher is owned by shared navigation; the dialog is shell-owned.
  await page
    .getByRole('button', { name: `סביבת עבודה: ${iso(workspaceName)}`, exact: true })
    .click();
  await page.getByRole('menuitem', { name: 'סביבת עבודה חדשה' }).click();
  const creation = page.getByRole('dialog', { name: 'סביבת עבודה חדשה' });
  await expect(creation.getByRole('textbox', { name: 'שם', exact: true })).toBeFocused();
  await creation.getByRole('textbox', { name: 'שם', exact: true }).fill('צוות Acme');
  await creation.getByLabel('תבנית').selectOption('starter');
  await setOrganizationLimits(a.owner, { organization: org.id, limits: { workspaces: 2 } });
  await creation.getByRole('button', { name: 'יצירת סביבת עבודה' }).click();
  await expect(creation.getByRole('alert')).toContainText('מגבלת סביבות העבודה');
  await expect(creation.getByRole('textbox', { name: 'שם', exact: true })).toHaveValue('צוות Acme');
  await setOrganizationLimits(a.owner, { organization: org.id, limits: { workspaces: null } });
  await evidence(page, info, 'new-workspace-he');
  const request = page.waitForRequest(
    (r) => r.url().endsWith('/account/workspaces') && r.method() === 'POST',
  );
  await creation.getByRole('button', { name: 'יצירת סביבת עבודה' }).click();
  expect((await request).postDataJSON()).toEqual({
    name: 'צוות Acme',
    organizationId: org.id,
    template: 'starter',
  });
  await expect(page).toHaveURL(/\/app\/w\/[^/]+\/$/);
  const [created] = await a.owner<
    { id: string; slug: string }[]
  >`select id, slug from workspaces where organization_id=${org.id} and name='צוות Acme'`;
  if (!created) throw new Error('Missing created workspace');
  await page.goto(`${a.url}/app/w/${created.slug}/settings`);
  const rename = page.getByLabel('שם סביבת העבודה', { exact: true });
  await expect(rename).toHaveValue('צוות Acme');
  await rename.fill('Studio דנה');
  const renameRequest = page.waitForRequest(
    (r) => r.url().endsWith(`/account/workspaces/${created.id}`) && r.method() === 'PATCH',
  );
  await rename.press('ControlOrMeta+s');
  expect((await renameRequest).postDataJSON()).toEqual({ name: 'Studio דנה' });
  await expect(page.getByLabel('שם סביבת העבודה', { exact: true })).toHaveValue('Studio דנה');
  await expect
    .poll(async () => await a.owner`select name from workspaces where id=${created.id}`)
    .toEqual([{ name: 'Studio דנה' }]);
  await page.getByRole('button', { name: 'מחיקת סביבת עבודה', exact: true }).click();
  const deletion = page.getByRole('dialog', { name: `למחוק את ${iso('Studio דנה')}?` });
  const confirm = deletion.getByRole('textbox');
  await expect(
    deletion.getByRole('button', { name: 'מחיקת סביבת עבודה', exact: true }),
  ).toBeDisabled();
  await confirm.fill('Studio דנה');
  await evidence(page, info, 'delete-workspace-he');
  const deleteRequest = page.waitForRequest(
    (r) => r.url().endsWith(`/account/workspaces/${created.id}`) && r.method() === 'DELETE',
  );
  await deletion.getByRole('button', { name: 'מחיקת סביבת עבודה', exact: true }).click();
  expect((await deleteRequest).postDataJSON()).toEqual({ name: 'Studio דנה' });
  await expect(page).not.toHaveURL(new RegExp(created.slug));
  await expect
    .poll(
      async () =>
        await a.owner`select deletion_scheduled_at is not null as deleted from workspaces where id=${created.id}`,
    )
    .toEqual([{ deleted: true }]);
});
