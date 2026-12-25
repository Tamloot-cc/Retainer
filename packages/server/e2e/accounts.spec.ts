import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApiKey } from '../src/auth/keys.js';
import { createOrganization, setOrganizationMember } from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { callTool } from '../test/helpers/app.js';
import { expect, test } from './accounts-fixtures.js';
import { selectViewLevel } from './helpers.js';

// Accounts mode in the browser (accounts spec 5, 8). Google is faked; the
// web app and the server are the real ones.

test('a new person signs in, names a workspace and lands in it as its admin', async ({
  page,
  context,
  accounts: a,
}) => {
  await page.goto(`${a.url}/app/`);
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Use a passkey' })).toBeVisible();
  const touchIcon = page.locator('link[rel="apple-touch-icon"]');
  await expect(touchIcon).toHaveAttribute('href', '/app/apple-touch-icon.png');
  await expect(touchIcon).toHaveAttribute('sizes', '180x180');
  const icon = await page.request.get(`${a.url}/app/apple-touch-icon.png`);
  expect(icon.ok()).toBe(true);
  expect(icon.headers()['content-type']).toContain('image/png');

  await a.signIn(context, { email: 'ana@example.test', name: 'Ana Silva' });
  // The app extends the session each time it loads, so active people stay signed in.
  const refresh = page.waitForRequest(
    (r) => r.method() === 'POST' && r.url().endsWith('/account/auth/get-session'),
  );
  await page.goto(`${a.url}/app/`);
  await refresh;
  await expect(page.getByRole('heading', { name: 'Welcome, \u2068Ana\u2069' })).toBeVisible();
  await expect(page.getByText('organization', { exact: false })).not.toBeVisible();
  await page.getByLabel('Name your workspace').fill('Ana Sales');
  await page.getByLabel('Template').selectOption('starter');
  // A slow session response must not hold up the workspace's schema request.
  const schemaResponse = page.waitForResponse(
    (response) => response.url() === `${a.url}/v1/schema` && response.ok(),
  );
  await page.route(
    '**/v1/me',
    async (route) => {
      await schemaResponse;
      await route.continue();
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Create workspace' }).click();

  await expect(page).toHaveURL(new RegExp(`${a.url}/app/w/ana-sales-[a-z2-9]{4}/$`));
  await expect(page.getByText('Ana Sales').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Account: \u2068Ana Silva\u2069' })).toContainText(
    'Admin',
  );

  // Settings shows only what the person can do; one person, one workspace
  // keeps the Organization tab hidden.
  const accountButton = page.getByRole('button', { name: 'Account: \u2068Ana Silva\u2069' });
  await accountButton.click();
  const menu = page.getByRole('menu', { name: 'Account' });
  await expect(menu.getByRole('menuitem', { name: /Your account/ })).toContainText(
    'ana@example.test',
  );
  await expect(menu.getByRole('menuitem', { name: 'Documentation' })).toHaveAttribute(
    'target',
    '_blank',
  );
  const choice = (name: string) => menu.getByRole('menuitemradio', { name, exact: true });
  await expect(choice('System')).toBeChecked();
  await page.emulateMedia({ colorScheme: 'light' });
  await choice('Dark').click();
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  await page.reload();
  await accountButton.click();
  await expect(choice('Dark')).toBeChecked();
  await choice('System').click();
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  await expect(choice('System')).toBeChecked();
  await expect(menu.getByText(/Theme.*'/)).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press("ControlOrMeta+'");
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  await accountButton.click();
  await expect(choice('Dark')).toBeChecked();
  await page.keyboard.press("ControlOrMeta+'");
  await expect(choice('Light')).toBeChecked();
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');
  await page.keyboard.press("ControlOrMeta+'");
  await expect(choice('System')).toBeChecked();
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  await menu.getByRole('menuitem', { name: 'Keyboard shortcuts' }).click();
  const search = page.getByRole('searchbox', { name: 'Search shortcuts' });
  await expect(search).toBeFocused();
  await search.fill('cycle');
  await expect(page.getByText('Cycle through views')).toBeVisible();
  await expect(page.getByText('Cycle through themes')).toBeVisible();
  await expect(page.getByRole('dialog').getByText('Search', { exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(accountButton).toBeFocused();
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await expect(page).toHaveURL(/\/settings/);
  const settingsSections = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(
    settingsSections.getByRole('button', { name: 'Workspace', exact: true }),
  ).toHaveAttribute('aria-current', 'page');
  await expect(settingsSections.getByRole('button', { name: 'Connections' })).toBeVisible();
  const title = page.getByRole('heading', { name: 'Settings', exact: true });
  const tabsPosition = await settingsSections.boundingBox();
  for (const name of ['Schema', 'Extensions', 'Workspace']) {
    const tab = settingsSections.getByRole('button', { name, exact: true });
    await tab.press('Enter');
    await expect(tab).toHaveAttribute('aria-current', 'page');
    await expect(tab).toBeFocused();
    await expect(title).toBeVisible();
    expect(await settingsSections.boundingBox()).toEqual(tabsPosition);
  }
  await expect(settingsSections.getByRole('button', { name: 'Organization' })).not.toBeVisible();
  await expect(page.getByRole('heading', { name: 'Members', exact: true })).toBeVisible();
  const workspaceName = page.getByLabel('Workspace name', { exact: true });
  await expect(workspaceName).toHaveValue('Ana Sales');
  await page.getByRole('button', { name: /^About .*Workspace name/ }).click();
  await expect(page.getByRole('tooltip')).toContainText(
    'The address stays the same, so links and agents keep working.',
  );
  await page.keyboard.press('Escape');
  await expect(page.getByRole('heading', { name: 'Delete workspace' })).toBeVisible();
  const settingsAddress = page.url();
  await workspaceName.fill('Ana Sales Team');
  await Promise.all([
    page.waitForEvent('framenavigated', { predicate: (frame) => frame === page.mainFrame() }),
    workspaceName.press('ControlOrMeta+s'),
  ]);
  await expect(workspaceName).toHaveValue('Ana Sales Team');
  await expect(page).toHaveURL(settingsAddress);
});

test('an invited person accepts with the link and gets the role they were given', async ({
  browser,
  page,
  context,
  accounts: a,
}) => {
  await a.signIn(context, { email: 'olga@example.test', name: 'Olga Owner' });
  await page.goto(`${a.url}/app/`);
  await page.getByLabel('Name your workspace').fill('Acme');
  await page.getByLabel('Template').selectOption('starter');
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page).toHaveURL(/\/app\/w\/acme-/);
  const workspaceUrl = page.url();

  await page.goto(`${workspaceUrl}settings`);
  await page.getByRole('button', { name: 'Invite' }).click();
  await page.getByLabel('Email').fill('Ben@Example.test');
  await page.getByRole('button', { name: 'Create invitation link' }).click();
  const link =
    (await page.locator('code').filter({ hasText: '/app/invite/' }).textContent())?.trim() ?? '';
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByText('ben@example.test')).toBeVisible();

  // Someone signed in as another address cannot use it.
  const strangerContext = await browser.newContext();
  const stranger = await strangerContext.newPage();
  await a.signIn(strangerContext, { email: 'mallory@example.test', name: 'Mallory' });
  await stranger.goto(link);
  await expect(stranger.getByText('This invitation is for ben@example.test')).toBeVisible();
  await strangerContext.close();

  const benContext = await browser.newContext();
  const ben = await benContext.newPage();
  await ben.goto(link);
  await expect(ben.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  await a.signIn(benContext, { email: 'ben@example.test', name: 'Ben Editor' });
  await ben.goto(link);
  await expect(
    ben.getByRole('heading', { name: "Join \u2068Olga Owner's organization\u2069" }),
  ).toBeVisible();
  await expect(ben.getByText('Editor: can also add and change records')).toBeVisible();
  await ben.getByRole('button', { name: 'Accept' }).click();
  await expect(ben).toHaveURL(workspaceUrl);
  await expect(ben.getByRole('button', { name: 'Account: \u2068Ben Editor\u2069' })).toContainText(
    'Editor',
  );

  // The old Members link still opens the member list for editors.
  await ben.goto(`${workspaceUrl}settings?tab=members`);
  const settingsSections = ben.getByRole('navigation', { name: 'Settings sections' });
  await expect(
    settingsSections.getByRole('button', { name: 'Workspace', exact: true }),
  ).toHaveAttribute('aria-current', 'page');
  await expect(settingsSections.getByRole('button', { name: 'Connections' })).not.toBeVisible();
  await expect(ben.getByLabel('Workspace name', { exact: true })).not.toBeVisible();
  await expect(ben.getByText('To invite someone new, ask \u2068Olga Owner\u2069.')).toBeVisible();

  // The owner downgrades Ben; it applies at his next request.
  await page.reload();
  await expect(page.getByRole('button', { name: 'Organization', exact: true })).toBeVisible();
  const ownerSections = page.getByRole('navigation', { name: 'Settings sections' });
  const desktop = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 900 });
  for (const name of [
    'Workspace',
    'Memory',
    'Connections',
    'Recording',
    'Schema',
    'Extensions',
    'Organization',
  ])
    await expect(ownerSections.getByRole('button', { name, exact: true })).toBeVisible();
  await expect
    .poll(() => ownerSections.evaluate((nav) => nav.scrollWidth - nav.clientWidth))
    .toBe(0);
  await expect(ownerSections.getByRole('button', { name: 'Organization' })).toBeInViewport({
    ratio: 1,
  });
  if (desktop) await page.setViewportSize(desktop);
  await page.getByRole('button', { name: 'Role for \u2068Ben Editor\u2069' }).click();
  await page.getByRole('option', { name: /^Viewer/ }).click();
  // The picker shows the saved role, so this waits for the change to land.
  await expect(page.getByRole('button', { name: 'Role for \u2068Ben Editor\u2069' })).toContainText(
    'Viewer',
  );
  await ben.goto(workspaceUrl);
  await expect(ben.getByRole('button', { name: 'Account: \u2068Ben Editor\u2069' })).toContainText(
    'Viewer',
  );
  await ben.goto(`${workspaceUrl}settings`);
  await expect(ben.getByRole('row', { name: /Ben Editor/ })).toContainText('Viewer');
  const workspaceRoles = ben.getByText('What workspace roles can do', { exact: true });
  await workspaceRoles.press('Enter');
  await expect(ben.getByText('Can see everything in this workspace')).toBeVisible();
  await page.getByRole('button', { name: 'Organization', exact: true }).click();
  await page.getByText('What organization roles can do', { exact: true }).click();
  await expect(
    page.getByText('Admin in every workspace, creates workspaces and invites people'),
  ).toBeVisible();
  await benContext.close();
});

test('an admin creates an agent key, sees it once, and revokes it', async ({
  page,
  context,
  accounts: a,
}) => {
  await a.signIn(context, { email: 'kim@example.test', name: 'Kim' });
  await page.goto(`${a.url}/app/`);
  await page.getByLabel('Name your workspace').fill('Keys');
  await page.getByLabel('Template').selectOption('starter');
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page).toHaveURL(/\/app\/w\/keys-/);
  await page.goto(`${page.url()}settings?tab=agents`);
  await expect(page.getByRole('button', { name: 'Connections', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(page.getByRole('heading', { name: 'API keys', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Connected apps', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Create key' }).click();
  await page.getByRole('textbox', { name: 'Name' }).fill('Sales agent');
  await page.getByRole('button', { name: 'Read only' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Create key' }).click();
  const key = (await page.locator('code').filter({ hasText: 'rtn_' }).textContent())?.trim() ?? '';
  await expect(page.getByText('Connect over MCP')).toBeVisible();

  const me = await fetch(`${a.url}/v1/me`, { headers: { authorization: `Bearer ${key}` } });
  expect(await me.json()).toMatchObject({
    actor: { type: 'agent', name: 'Sales agent' },
    scopes: ['read'],
  });

  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByRole('cell', { name: /^Sales agent rtn_/ })).toBeVisible();
  await expect(page.getByText('Read only')).toBeVisible();
  await expect(page.getByText(key)).not.toBeVisible();
  await page.getByRole('button', { name: 'Create key' }).click();
  await expect(page.getByRole('dialog').getByRole('textbox', { name: 'Name' })).toBeVisible();
  await expect(page.getByText(key)).not.toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Revoke \u2068Sales agent\u2069' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Revoke' }).click();
  await expect(page.getByText('No API keys yet')).toBeVisible();
  const after = await fetch(`${a.url}/v1/me`, { headers: { authorization: `Bearer ${key}` } });
  expect(after.status).toBe(401);
});

test('switching workspaces is a page load to the other address', async ({
  page,
  context,
  accounts: a,
}) => {
  await a.signIn(context, { email: 'sam@example.test', name: 'Sam' });
  await page.goto(`${a.url}/app/`);
  await page.getByLabel('Name your workspace').fill('First');
  await page.getByLabel('Template').selectOption('starter');
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page).toHaveURL(/\/app\/w\/first-/);
  await page.getByRole('button', { name: 'Workspace: \u2068First\u2069' }).click();
  await page.getByRole('menuitem', { name: 'New workspace' }).click();
  await page.getByRole('textbox', { name: 'Name' }).fill('Second');
  await page.getByLabel('Template').selectOption('starter');
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page).toHaveURL(/\/app\/w\/second-/);

  await page.getByRole('button', { name: 'Workspace: \u2068Second\u2069' }).click();
  await page.getByRole('menuitemradio', { name: 'First' }).click();
  await expect(page).toHaveURL(/\/app\/w\/first-/);
  await expect(page.getByRole('button', { name: 'Workspace: \u2068First\u2069' })).toBeVisible();

  // The workspace's messages stay with it: the Simple hint closes on the account page.
  await selectViewLevel(page, 'Simple');
  await expect(page.getByRole('button', { name: 'Switch to Standard' })).toBeVisible();

  // Open the account in this document, keeping the workspace in browser history.
  const workspaceUrl = page.url();
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  await page.getByRole('button', { name: 'Account: \u2068Sam\u2069' }).click();
  const accountLink = page.getByRole('menuitem', { name: 'Your account' });
  await expect(accountLink).toHaveAttribute('href', '/app/account');
  await accountLink.click();
  await expect(page).toHaveURL(`${a.url}/app/account`);
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Switch to Standard' })).toHaveCount(0);
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStart);
  await page.goBack();
  await expect(page).toHaveURL(workspaceUrl);
  await expect(page.getByRole('button', { name: 'Workspace: \u2068First\u2069' })).toBeVisible();
  await page.goForward();
  await expect(page.getByRole('link', { name: 'Second' })).toBeVisible();
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStart);

  // An address the person cannot open says so, and lists the ones they can.
  await page.goto(`${a.url}/app/w/nobody-here/`);
  await expect(page.getByRole('heading', { name: "You can't open this workspace" })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Second' })).toBeVisible();

  // Your account lists both, with the role in plain words.
  await page.goto(`${a.url}/app/account`);
  await expect(page.getByRole('link', { name: 'First' })).toBeVisible();
  await expect(
    page.getByText('Admin: can also change the workspace', { exact: false }).first(),
  ).toBeVisible();
});

test('a person adds a passkey and signs in with it', async ({
  page,
  context,
  accounts: a,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'The virtual authenticator is Chromium only');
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

  await a.signIn(context, { email: 'pat@example.test', name: 'Pat' });
  await page.goto(`${a.url}/app/`);
  await page.getByLabel('Name your workspace').fill('Passkeys');
  await page.getByLabel('Template').selectOption('starter');
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page).toHaveURL(/\/app\/w\/passkeys-/);
  const workspaceUrl = page.url();

  await page.goto(`${a.url}/app/account`);
  await expect(page.getByText('You have no passkeys yet.')).toBeVisible();
  // A day after signing in, adding one asks for a fresh sign-in instead of failing.
  await a.owner`update sessions set created_at = now() - interval '2 days'`;
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  await expect(page.getByText('adding a passkey needs a recent sign-in')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in again' })).toBeVisible();
  await a.owner`update sessions set created_at = now()`;
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  await expect(page.getByText(/added/)).toBeVisible();
  await page.getByRole('button', { name: 'Rename' }).click();
  await page.getByRole('textbox', { name: 'Name' }).fill('Test laptop');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Test laptop')).toBeVisible();

  // The sign-in page marks the way this browser last signed in.
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Use a passkey' })).toBeVisible();
  const googleButton = page.getByRole('button', { name: 'Continue with Google' });
  const lastUsed = page.getByText('Last used', { exact: true });
  await expect(googleButton).toHaveAccessibleDescription('Last used');
  await expect(lastUsed).toBeHidden();
  await googleButton.hover();
  await expect(lastUsed).toBeVisible();
  await page.getByRole('button', { name: 'Use a passkey' }).hover();
  await expect(lastUsed).toBeHidden();
  await expect(page.getByRole('button', { name: 'Use a passkey' })).not.toHaveAccessibleDescription(
    'Last used',
  );
  await page.goto(workspaceUrl);
  await page.getByRole('button', { name: 'Use a passkey' }).click();
  await expect(page).toHaveURL(workspaceUrl);
  await expect(page.getByRole('button', { name: 'Account: \u2068Pat\u2069' })).toBeVisible();

  await page.goto(`${a.url}/app/account`);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Use a passkey' })).toHaveAccessibleDescription(
    'Last used',
  );
  await expect(
    page.getByRole('button', { name: 'Continue with Google' }),
  ).not.toHaveAccessibleDescription('Last used');
});

test('a sign-out the server refuses says so, and the person stays where they are', async ({
  page,
  context,
  accounts: a,
}) => {
  await a.signIn(context, { email: 'sam@example.test', name: 'Sam' });
  await page.goto(`${a.url}/app/account`);
  await page.route('**/account/auth/sign-out', (route) =>
    route.fulfill({ status: 500, contentType: 'application/json', body: '{"message":"down"}' }),
  );
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(
    page.getByText(
      'Could not sign out. Check whether you are still signed in before trying again.',
    ),
  ).toBeVisible();
  await expect(page).toHaveURL(`${a.url}/app/account`);

  await page.unroute('**/account/auth/sign-out');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Use a passkey' })).toBeVisible();
});

test('adding a passkey that also asks for a session finishes, on a one-connection pool', async ({
  page,
  context,
  accounts: a,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'The virtual authenticator is Chromium only');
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
  await a.signIn(context, { email: 'quinn@example.test', name: 'Quinn' });
  // Better Auth then creates the session inside the registration's
  // transaction; the session hook must read through that transaction.
  await page.route('**/account/auth/passkey/verify-registration', async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    await route.continue({ postData: JSON.stringify({ ...body, createSession: true }) });
  });
  await page.goto(`${a.url}/app/account`);
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  await expect(page.getByText(/added/)).toBeVisible({ timeout: 10_000 });
});

test('an MCP draft selects its own workspace and opens the filtered view after sign-in', async ({
  browser,
  page,
  context,
  accounts: a,
}) => {
  const profile = { sub: 'build-owner', email: 'build-owner@example.test', name: 'Build Owner' };
  await a.signIn(context, profile);
  const [member] = await a.owner<
    { id: string }[]
  >`select id from users where email = ${profile.email}`;
  if (!member) throw new Error('Sign-in did not create a user');
  const organization = await createOrganization(a.owner, { name: 'Build workspace test' });
  await setOrganizationMember(a.owner, {
    organization: organization.id,
    email: profile.email,
    role: 'owner',
  });
  const first = await createWorkspace(a.owner, {
    name: 'First',
    organization: organization.id,
    template: 'sales',
  });
  const second = await createWorkspace(a.owner, {
    name: 'Second',
    organization: organization.id,
    template: 'sales',
  });
  const { key } = await createApiKey(a.owner, {
    workspace: second.id,
    name: 'Review helper',
    actor: { type: 'agent', id: 'view-agent' },
    scopes: ['read', 'write'],
    actsForUser: member.id,
  });
  const make = (name: string, stage: string) =>
    page.request.post(`${a.url}/v1/objects/deal/records`, {
      headers: { authorization: `Bearer ${key}` },
      data: { values: { name, stage } },
    });
  expect((await make('Acme won', 'won')).status()).toBe(201);
  expect((await make('Acme lost', 'lost')).status()).toBe(201);
  const client = new Client({ name: 'browser-test', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${a.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    }),
  );
  // A signed-in tab can still refresh its session cookie after clearCookies().
  const guest = await browser.newPage();
  try {
    const result = await callTool(client, 'prepare_build', {
      feature: 'view',
      definition: { object: 'deal', kind: 'table', name: 'Won deals', filter: { stage: 'won' } },
    });
    expect(result.body).toMatchObject({ ok: true, summary: { count: 1 } });
    await page.goto(`${a.url}/app/w/${first.slug}/`);
    await expect(page.getByRole('button', { name: 'Workspace: \u2068First\u2069' })).toBeVisible();
    await page.goto(result.body.previewUrl, { waitUntil: 'commit' });
    await expect(page.getByRole('button', { name: 'Workspace: \u2068Second\u2069' })).toBeVisible();
    await guest.goto(result.body.previewUrl);
    await expect(guest.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
    await a.signIn(guest.context(), profile);
    await guest.reload({ waitUntil: 'commit' });
    await expect(guest.getByRole('heading', { name: 'Won deals' })).toBeVisible();
    await guest.getByRole('link', { name: 'Open', exact: true }).click();
    await expect(guest.getByRole('link', { name: 'Acme won' })).toBeVisible();
    await expect(guest.getByRole('link', { name: 'Acme lost' })).toHaveCount(0);
    await guest.getByRole('link', { name: 'Review and save this view' }).click();
    await guest.getByRole('button', { name: 'Save view', exact: true }).click();
    await expect(guest.getByRole('link', { name: 'Open saved view' })).toBeVisible();
    expect(
      (await callTool(client, 'get_build_status', { draftId: result.body.draftId })).body,
    ).toMatchObject({
      status: 'kept',
      receipt: { savedId: expect.any(String), revision: expect.any(String) },
    });
  } finally {
    await Promise.all([client.close(), guest.close()]);
  }
});
