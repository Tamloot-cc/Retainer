import {
  createOrganization,
  setOrganizationLimits,
  setOrganizationMember,
  setWorkspaceMember,
} from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { expect, test } from './accounts-fixtures.js';
import { refreshVisiblePage } from './helpers.js';
import {
  checkPhone,
  evidence,
  isolatedName,
  pressable,
  saveLanguage,
} from './localization-helpers.js';

const mixed = 'דנה Levi · Acme Q4';
const workspaceName = 'Studio ירושלים · Q4';
const orgName = 'לקוחות Acme';
const owner = { name: 'Riley Owner', email: 'owner-settings@example.test' };
const member = { name: mixed, email: 'member-settings@example.test' };
const candidate = { name: 'Ben Candidate', email: 'candidate-settings@example.test' };
const appName = 'Claude · צוות';
const iso = isolatedName;

test.describe('Settings', () => {
  test.use({
    locale: 'en-GB',
    viewport: { width: 1440, height: 1000 },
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
      await a.owner`insert into customer_numbers (workspace_id,number,provider,provider_id,assigned_by,whatsapp)
        values (${workspace.id},'+12025550123','twilio',${`PN${'d'.repeat(32)}`},${a.owner.json({ type: 'system', id: 'operator' })},true)`;
      const settings = `${a.url}/app/w/${workspace.slug}/settings`;
      const memberPath = `/account/workspaces/${workspace.id}/members/${target.id}`;
      const invitationPath = `/account/organizations/${org.id}/invitations`;
      const keysPath = `/account/workspaces/${workspace.id}/keys`;
      await page.goto(settings);
      await expect(page.getByRole('heading', { name: 'Members', exact: true })).toBeVisible();
      await expect(page.getByText(mixed, { exact: true })).toBeVisible();
      await expect(page.getByLabel('Workspace name', { exact: true })).toHaveValue(workspaceName);
      await evidence(page, info, 'workspace-en');
      const sections = page.getByRole('navigation', { name: 'Settings sections' });
      await sections.getByRole('button', { name: 'Memory', exact: true }).click();
      await expect(
        page.getByRole('heading', { name: 'About this workspace', exact: true }),
      ).toBeVisible();
      // One for the workspace, one for the person.
      await expect(page.getByText('No facts yet', { exact: true })).toHaveCount(2);
      await evidence(page, info, 'memory-en');
      await sections.getByRole('button', { name: 'Organization', exact: true }).click();
      await expect(page.getByLabel('Organization name')).toHaveValue(orgName);
      await evidence(page, info, 'organization-en');
      await sections.getByRole('button', { name: 'Connections', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'API keys' })).toBeVisible();
      const numbers = page.getByRole('region', { name: 'Phone numbers', exact: true });
      await expect(numbers.getByText('+12025550123')).toBeVisible();
      await expect(numbers.getByText('Not answered')).toBeVisible();
      // The WhatsApp page's switch, and the link it adds for everyone.
      const link = page.getByRole('link', { name: 'WhatsApp', exact: true });
      const whatsapp = page.getByRole('switch', { name: 'WhatsApp page', exact: true });
      await expect(whatsapp).not.toBeChecked();
      await expect(link).toHaveCount(0);
      await whatsapp.click();
      await expect(whatsapp).toBeChecked();
      await expect(link).toBeVisible();
      await evidence(page, info, 'connections-en');
      await saveLanguage(a.owner, owner.email, 'he');
      await page.goto(settings);
      await expect(page.getByRole('heading', { name: 'חברים', exact: true })).toBeVisible();
      await expect(page.getByLabel('שם סביבת העבודה', { exact: true })).toHaveValue(workspaceName);
      await expect(page.getByText(mixed, { exact: true })).toBeVisible();
      await evidence(page, info, 'workspace-he');
      const zone = page.getByRole('button', { name: 'אזור זמן UTC', exact: true });
      await zone.click();
      await page
        .getByRole('combobox', { name: 'חיפוש \u2068אזור זמן\u2069' })
        .fill('Asia/Jerusalem');
      await page.getByRole('option', { name: 'Asia/Jerusalem', exact: true }).click();
      const zoneRequest = page.waitForRequest(
        (r) => r.url().endsWith('/v1/workspace/time-zone') && r.method() === 'PUT',
      );
      await page.getByRole('button', { name: 'שמירת אזור זמן' }).click();
      expect((await zoneRequest).postDataJSON()).toEqual({ timeZone: 'Asia/Jerusalem' });
      await expect(page.getByText('אזור הזמן נשמר.')).toBeVisible();
      const otherPage = await other.newPage();
      await otherPage.goto(settings);
      await expect(
        otherPage.getByRole('heading', { name: 'אין אפשרות לפתוח את סביבת העבודה הזו' }),
      ).toBeVisible();
      const add = page.getByRole('button', { name: 'הוספת חבר', exact: true });
      await add.click();
      const addDialog = page.getByRole('dialog', { name: 'הוספת אדם מהארגון' });
      await addDialog.getByRole('button', { name: /אדם/ }).click();
      await page.getByRole('option', { name: candidate.name, exact: true }).click();
      const addRequest = page.waitForRequest(
        (r) =>
          r.url().endsWith(`/account/workspaces/${workspace.id}/members/${candidateUser.id}`) &&
          r.method() === 'PUT',
      );
      await addDialog.getByRole('button', { name: 'הוספה', exact: true }).click();
      expect((await addRequest).postDataJSON()).toEqual({ role: 'editor' });
      await expect(page.getByText(candidate.name, { exact: true })).toBeVisible();
      await page.getByRole('button', { name: `הסרת ${iso(candidate.name)}`, exact: true }).click();
      const removeDialog = page.getByRole('dialog', {
        name: `להסיר את ${iso(candidate.name)} מ־${iso(workspaceName)}?`,
      });
      await expect(removeDialog).toBeVisible();
      await removeDialog.getByRole('button', { name: 'הסרה', exact: true }).click();
      await expect(page.getByText(candidate.name, { exact: true })).toHaveCount(0);
      const heSections = page.getByRole('navigation', { name: 'מדורי הגדרות' });
      await heSections.getByRole('button', { name: 'זיכרון', exact: true }).click();
      await expect(
        page.getByRole('heading', { name: 'על סביבת העבודה', exact: true }),
      ).toBeVisible();
      await expect(page.getByText('אין עובדות עדיין', { exact: true })).toHaveCount(2);
      await evidence(
        page,
        info,
        'memory-he',
        pressable(
          heSections.getByRole('button', { name: 'סביבת עבודה', exact: true }),
          heSections.getByRole('button', { name: 'ארגון', exact: true }),
          heSections.getByRole('button', { name: 'חיבורים', exact: true }),
        ),
      );
      await heSections.getByRole('button', { name: 'סביבת עבודה', exact: true }).click();
      // Switch a workspace role using the stored member ID and enum.
      const role = page.getByRole('button', {
        name: `התפקיד של ${iso(mixed)} עורך`,
        exact: true,
      });
      await role.scrollIntoViewIfNeeded();
      await role.click();
      await expect(
        page.getByRole('listbox', { name: `התפקיד של ${iso(mixed)}`, exact: true }),
      ).toBeVisible();
      const roleRequest = page.waitForRequest(
        (r) => r.url().endsWith(memberPath) && r.method() === 'PUT',
      );
      await page.getByRole('option', { name: 'צופה', exact: true }).click();
      expect((await roleRequest).postDataJSON()).toEqual({ role: 'viewer' });
      await expect(
        page.getByRole('button', { name: `התפקיד של ${iso(mixed)} צופה`, exact: true }),
      ).toBeVisible();
      const invite = page.getByRole('button', { name: 'הזמנה', exact: true });
      await invite.click();
      const dialog = page.getByRole('dialog', {
        name: `הזמנה אל ${iso(workspaceName)}`,
        exact: true,
      });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('textbox', { name: 'דוא״ל' })).toBeFocused();
      await evidence(
        page,
        info,
        'invite-he',
        pressable(dialog.getByRole('button', { name: 'יצירת קישור להזמנה' })),
      );
      await page.keyboard.press('Escape');
      await expect(invite).toBeFocused();
      await invite.click();
      await dialog.getByRole('textbox', { name: 'דוא״ל' }).fill('fresh@example.test');
      const request = page.waitForRequest(
        (r) => r.url().endsWith(invitationPath) && r.method() === 'POST',
      );
      await dialog.getByRole('button', { name: 'יצירת קישור להזמנה' }).click();
      expect((await request).postDataJSON()).toEqual({
        email: 'fresh@example.test',
        role: 'member',
        workspaces: [{ workspaceId: workspace.id, role: 'editor' }],
      });
      await expect(dialog.getByRole('button', { name: 'העתקת קישור להזמנה' })).toBeVisible();
      await dialog.getByRole('button', { name: 'סיום' }).click();
      await expect(page.getByText('fresh@example.test', { exact: true })).toBeVisible();
      await invite.click();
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
      await page
        .getByRole('button', {
          name: `ביטול ההזמנה עבור ${iso('fresh@example.test')}`,
          exact: true,
        })
        .click();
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
      await heSections.getByRole('button', { name: 'ארגון', exact: true }).click();
      await expect(page.getByLabel('שם הארגון')).toHaveValue(orgName);
      await evidence(page, info, 'organization-he');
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
      await candidateRole.click();
      const adminRole = page.waitForRequest(
        (r) =>
          r.url().endsWith(`/account/organizations/${org.id}/members/${candidateUser.id}`) &&
          r.method() === 'PATCH',
      );
      await page.getByRole('option', { name: 'מנהל מערכת', exact: true }).click();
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
      await expect(otherPage.getByRole('button', { name: new RegExp(owner.name) })).toHaveCount(0);
      await checkPhone(page, info, 'section-switch-he', async () => {
        await heSections.getByRole('button', { name: 'חיבורים', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'מפתחות API' })).toBeVisible();
      });
      await expect(page.getByText(appName, { exact: true })).toBeVisible();
      await evidence(page, info, 'connections-he');
      const disconnect = page.getByRole('button', {
        name: `ניתוק ${iso(appName)} של ${iso(mixed)} בסביבת העבודה ${iso(workspaceName)}`,
        exact: true,
      });
      await disconnect.click();
      const disconnectRequest = page.waitForRequest(
        (r) => r.url().endsWith(`/account/connections/${consent.id}`) && r.method() === 'DELETE',
      );
      await page.getByRole('dialog').getByRole('button', { name: 'ניתוק', exact: true }).click();
      await disconnectRequest;
      await expect(page.getByText(appName, { exact: true })).toHaveCount(0);
      const createKey = page.getByRole('button', { name: 'יצירת מפתח', exact: true });
      await createKey.click();
      const keyDialog = page.getByRole('dialog', { name: 'יצירת מפתח API' });
      await keyDialog.getByRole('textbox', { name: 'שם', exact: true }).fill('סוכן Sales');
      await keyDialog.getByRole('button', { name: 'קריאה בלבד', exact: true }).click();
      await evidence(
        page,
        info,
        'key-he',
        pressable(keyDialog.getByRole('button', { name: 'יצירת מפתח', exact: true })),
      );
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
      await keyDialog.getByRole('button', { name: 'יצירת מפתח', exact: true }).click();
      expect((await keyRequest).postDataJSON()).toEqual({
        name: 'סוכן Sales',
        access: 'read',
        worksForMe: false,
      });
      await expect(keyDialog.getByRole('alert')).toContainText('ייתכן שהמפתח נוצר');
      await expect(
        keyDialog.getByRole('button', { name: 'יצירת מפתח', exact: true }),
      ).toBeDisabled();
      await evidence(page, info, 'key-recovery-he');
      await page.unroute(`**${keysPath}`);
      await keyDialog.getByRole('button', { name: 'טעינת הדף מחדש' }).click();
      await expect(page.getByText('סוכן Sales', { exact: true })).toBeVisible();
      expect(
        await a.owner`select name from api_keys where workspace_id=${workspace.id} and name='סוכן Sales'`,
      ).toHaveLength(1);
      await page
        .getByRole('button', { name: `ביטול גישה עבור ${iso('סוכן Sales')}`, exact: true })
        .click();
      const revoke = page.getByRole('dialog');
      await revoke.getByRole('button', { name: 'ביטול גישה', exact: true }).click();
      await expect(page.getByText('אין עדיין מפתחות API')).toBeVisible();
      // Real server and database, synthetic Meta egress only.
      await page.getByRole('button', { name: 'חיבור WhatsApp', exact: true }).click();
      await expect(page.getByText(/^החיבור יפעל ב.*עם ההרשאות שלך\.$/)).toBeVisible();
      await page.getByRole('textbox', { name: 'מספר WhatsApp', exact: true }).fill('123');
      await page.getByRole('button', { name: 'שליחת קוד ב־WhatsApp' }).click();
      await expect(page.getByRole('alert')).toContainText('קידומת מדינה');
      await expect(
        page.getByRole('textbox', { name: 'מספר WhatsApp', exact: true }),
      ).toHaveAttribute('aria-invalid', 'true');
      await expect(page.getByRole('textbox', { name: 'מספר WhatsApp', exact: true })).toBeFocused();
      await page.getByRole('textbox', { name: 'מספר WhatsApp', exact: true }).fill('+12125550105');
      await page.getByRole('button', { name: 'שליחת קוד ב־WhatsApp' }).click();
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
      await evidence(
        page,
        info,
        'whatsapp-refresh-he',
        pressable(statusError.getByRole('button', { name: 'ניסיון נוסף' })),
      );
      await page.unroute('**/v1/agent/whatsapp');
      await statusError.getByRole('button', { name: 'ניסיון נוסף' }).click();
      await expect(statusError).toHaveCount(0);
      expect(await code.evaluate((node, previous) => node === previous, mountedCode)).toBe(true);
      await expect(code).toHaveValue('123');
      const realCode = a.lastWhatsAppCode();
      if (!realCode) throw new Error('Missing fixture code');
      await code.fill(realCode === '000000' ? '111111' : '000000');
      await page.getByRole('button', { name: 'אימות וחיבור' }).click();
      await expect(page.getByRole('alert')).toContainText('הקוד שגוי או שתוקפו פג');
      await expect(code).toHaveAttribute('aria-invalid', 'true');
      await expect(code).toBeFocused();
      await code.fill(realCode);
      await page.getByRole('button', { name: 'אימות וחיבור' }).click();
      await expect(page.getByRole('link', { name: 'פתיחת צ׳אט ב־WhatsApp' })).toBeVisible();
      await evidence(page, info, 'whatsapp-he');
    } finally {
      await reader.close();
      await other.close();
    }
  });
});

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
  await saveLanguage(a.owner, owner.email, 'he');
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
