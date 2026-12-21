import { createOrganization, setOrganizationMember } from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { expect, test } from './accounts-fixtures.js';
import { chooseAccountLanguage, isolatedName } from './localization-helpers.js';

test.use({ locale: 'he-IL' });

test('language is personal, follows the account across workspaces and devices, and clears on sign-out', async ({
  page,
  context,
  browser,
  accounts: a,
}, info) => {
  const dana = { sub: 'dana-pref', email: 'dana-pref@example.test', name: 'Dana' };
  const levi = { sub: 'levi-pref', email: 'levi-pref@example.test', name: 'Levi' };
  await a.signIn(context, dana);
  const second = await browser.newContext({ locale: 'he-IL' });
  const other = await browser.newContext({ locale: 'en-US' });
  try {
    await a.signIn(second, dana);
    await a.signIn(other, levi);
    const organization = await createOrganization(a.owner, { name: 'Localization' });
    for (const person of [dana, levi])
      await setOrganizationMember(a.owner, {
        organization: organization.id,
        email: person.email,
        role: 'owner',
      });
    const first = await createWorkspace(a.owner, {
      name: 'First',
      organization: organization.id,
      template: 'sales',
    });
    const next = await createWorkspace(a.owner, {
      name: 'Second',
      organization: organization.id,
      template: 'sales',
    });
    await page.goto(`${a.url}/app/account`);
    await expect(
      page.getByRole('group', { name: 'שפה' }).getByRole('button', { name: 'עברית' }),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(await a.owner`select ui_language from users where email = ${dana.email}`).toEqual([
      { ui_language: null },
    ]);
    await page.mouse.move(0, 0);
    await page
      .getByRole('heading', { name: 'שפה', exact: true })
      .locator('..')
      .screenshot({ path: info.outputPath('account-language-he.png') });
    await chooseAccountLanguage(page, 'he');
    await expect
      .poll(async () => await a.owner`select ui_language from users where email = ${dana.email}`)
      .toEqual([{ ui_language: 'he' }]);
    await chooseAccountLanguage(page, 'en');
    await page.mouse.move(0, 0);
    await page
      .getByRole('heading', { name: 'Language', exact: true })
      .locator('..')
      .screenshot({ path: info.outputPath('account-language-en.png') });
    await page.goto(`${a.url}/app/w/${first.slug}/`);
    await expect(
      page.getByRole('button', { name: `Workspace: ${isolatedName('First')}` }),
    ).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await page.goto(`${a.url}/app/w/${next.slug}/`);
    await expect(
      page.getByRole('button', { name: `Workspace: ${isolatedName('Second')}` }),
    ).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');

    const device = await second.newPage();
    await device.goto(`${a.url}/app/account`);
    await expect(
      device.getByRole('group', { name: 'Language' }).getByRole('button', { name: 'English' }),
    ).toHaveAttribute('aria-pressed', 'true');
    await chooseAccountLanguage(device, 'he');
    await page.getByRole('button', { name: `Account: ${isolatedName('Dana')}` }).click();
    await page.getByRole('menuitem', { name: /Your account/ }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'he');
    await expect(
      page.getByRole('group', { name: 'שפה' }).getByRole('button', { name: 'עברית' }),
    ).toHaveAttribute('aria-pressed', 'true');
    await chooseAccountLanguage(page, 'en');
    await page.goto(`${a.url}/app/w/${next.slug}/`);
    const member = await other.newPage();
    await member.goto(`${a.url}/app/account`);
    await chooseAccountLanguage(member, 'he');
    await member.goto(`${a.url}/app/w/${next.slug}/`);
    await expect(
      member.getByRole('button', { name: `סביבת עבודה: ${isolatedName('Second')}` }),
    ).toBeVisible();
    await expect(member.locator('html')).toHaveAttribute('lang', 'he');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');

    // A public call page uses the browser default even with a signed-in account.
    await page.goto(`${a.url}/app/call/nonexistentpublicline`);
    await expect(page.getByRole('heading', { name: 'דברו איתנו' })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'he');
    await page.goto(`${a.url}/app/account`);
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(page.getByRole('button', { name: 'המשך עם Google', exact: true })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'he');

    // A fresh browser context honors the account preference.
    const normal = await browser.newContext({ locale: 'he-IL' });
    try {
      await a.signIn(normal, levi);
      const plain = await normal.newPage();
      await plain.goto(`${a.url}/app/account`);
      await expect(plain.getByRole('heading', { name: 'החשבון שלך' })).toBeVisible();
      await expect(plain.locator('html')).toHaveAttribute('lang', 'he');
      await expect(plain.getByRole('group', { name: /Language|שפה/ })).toBeVisible();
    } finally {
      await normal.close();
    }
  } finally {
    await second.close();
    await other.close();
  }
});

test('a failed preference save leaves the current language and gives a retry', async ({
  page,
  context,
  accounts: a,
}) => {
  await a.signIn(context, { sub: 'failed-pref', email: 'failed-pref@example.test', name: 'Dana' });
  await page.goto(`${a.url}/app/account`);
  await expect(
    page.getByRole('group', { name: 'שפה' }).getByRole('button', { name: 'עברית' }),
  ).toHaveAttribute('aria-pressed', 'true');
  await page.route('**/account/preferences', (route) =>
    route.fulfill({ status: 500, json: { error: { code: 'internal_error', message: 'failed' } } }),
  );
  await page.getByRole('group', { name: 'שפה' }).getByRole('button', { name: 'English' }).click();
  await expect(page.getByText('לא ניתן לשמור את שפת הממשק. כדאי לנסות שוב.')).toBeVisible();
  await expect(
    page.getByRole('group', { name: 'שפה' }).getByRole('button', { name: 'עברית' }),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await page.unroute('**/account/preferences');
  await page.getByRole('button', { name: 'ניסיון נוסף' }).click();
  await expect(
    page.getByRole('group', { name: 'Language' }).getByRole('button', { name: 'English' }),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
});

test('a failed Hebrew catalog download keeps the account preference and English interface', async ({
  browser,
  accounts: a,
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const email = 'catalog-failure@example.test';
    await a.signIn(context, { email, name: 'Catalog test' });
    const page = await context.newPage();
    await page.goto(`${a.url}/app/account`);
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();
    await page.route('**/assets/he-catalog-*.js', (route) => route.abort());
    await page
      .getByRole('group', { name: 'Language' })
      .getByRole('button', { name: 'עברית' })
      .click();
    await expect(page.getByText('Couldn’t save your language. Try again.')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    expect(await a.owner`select ui_language from users where email=${email}`).toEqual([
      { ui_language: null },
    ]);
  } finally {
    await context.close();
  }
});

test('a saved Hebrew preference with an unavailable catalog leaves the account usable', async ({
  browser,
  accounts: a,
}) => {
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const email = 'saved-catalog-failure@example.test';
    await a.signIn(context, { email, name: 'Catalog test' });
    const saved = await context.request.patch(`${a.url}/account/preferences`, {
      headers: { origin: a.url, 'x-retainer-client': 'web' },
      data: { uiLanguage: 'he' },
    });
    expect(saved.status()).toBe(200);
    const page = await context.newPage();
    await page.route('**/assets/he-catalog-*.js', (route) => route.abort());
    await page.goto(`${a.url}/app/account`);
    await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();
    await expect(
      page.getByText('Could not load the interface language. Reload the page to try again.'),
    ).toBeVisible();
    expect(await a.owner`select ui_language from users where email=${email}`).toEqual([
      { ui_language: 'he' },
    ]);
  } finally {
    await context.close();
  }
});
