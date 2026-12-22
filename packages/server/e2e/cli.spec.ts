import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ensureCliClient } from '../src/accounts/cli-logins.js';
import { createApiKey } from '../src/auth/keys.js';
import { deliverMail, formatMail } from '../src/worker/mail.js';
import { expect, test } from './accounts-fixtures.js';
import { isolatedName } from './localization-helpers.js';

const invocation = promisify(execFile);
const bin = fileURLToPath(new URL('../../cli/dist/index.js', import.meta.url));

test('the CLI logs in through loopback, elevates and records schema approval in History', async ({
  page,
  context,
  accounts,
}) => {
  const config = await mkdtemp(join(tmpdir(), 'retainer-cli-browser-'));
  try {
    async function run<T>(args: string[], exit = 0, input?: string): Promise<T> {
      const child = invocation(process.execPath, [bin, '--server', accounts.url, ...args], {
        env: { ...process.env, BROWSER: '/usr/bin/true', XDG_CONFIG_HOME: config },
        timeout: 12_000,
      });
      if (input !== undefined) child.child.stdin?.end(input);
      const result = await child.then(
        ({ stdout }) => ({ code: 0, stdout }),
        (error: { code: number; stdout: string }) => error,
      );
      expect(result.code, result.stdout).toBe(exit);
      return JSON.parse(result.stdout) as T;
    }

    await accounts.signIn(context, { email: 'cli-owner@example.test', name: 'Dana Cohen' });
    await page.goto(`${accounts.url}/app/`);
    await page.getByLabel('Name your workspace').fill('CLI Sales');
    await page.getByLabel('Template').selectOption('starter');
    await page.getByRole('button', { name: 'Create workspace' }).click();
    await expect(page).toHaveURL(/\/app\/w\/cli-sales-/);
    const workspaceUrl = page.url();
    const [workspace] = await accounts.owner<
      { id: string; slug: string }[]
    >`select id, slug from workspaces`;
    if (!workspace) throw new Error('the workspace did not initialize');

    const declined = await run<{ id: string; url: string }>(['login'], 6);
    await page.goto(declined.url);
    await page.getByRole('button', { name: 'Deny', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Connection denied' })).toBeVisible();
    await expect(run(['wait', declined.id], 7)).resolves.toMatchObject({ status: 'denied' });

    const login = await run<{ id: string; url: string }>(['login'], 6);
    await page.goto(login.url);
    await expect(page.getByRole('heading', { name: 'Connect the Retainer CLI' })).toBeVisible();
    await expect(page.getByText('cli-owner@example.test')).toBeVisible();
    await expect(page.getByText(/read and make ordinary changes as an agent/)).toBeVisible();
    if (process.env.RETAINER_CLI_SCREENSHOT_DIR)
      await page.locator('main section ul').screenshot({
        path: join(process.env.RETAINER_CLI_SCREENSHOT_DIR, 'cli-workspace-access.png'),
      });
    await page.getByRole('button', { name: 'Allow connection' }).click();
    await expect(page.getByRole('heading', { name: 'Retainer CLI is connected' })).toBeVisible();
    await expect(run(['wait', login.id])).resolves.toMatchObject({ status: 'done' });
    expect((await stat(join(config, 'retainer', 'credentials.json'))).mode & 0o777).toBe(0o600);
    await expect(run(['whoami', '--workspace', workspace.slug])).resolves.toMatchObject({
      user: { email: 'cli-owner@example.test' },
      workspace: { id: workspace.id },
    });

    const sequence = ['--workspace', workspace.slug];
    const created = await run<{ result: { id: string } }>(
      ['record', 'create', 'person', '--file', '-', ...sequence],
      0,
      JSON.stringify({ values: { name: { first: 'Demo Contact' } } }),
    );
    const phones = { primary: { number: '+972501234567' } };
    await expect(
      run(
        ['record', 'update', created.result.id, '--file', '-', ...sequence],
        0,
        JSON.stringify({ values: { phones } }),
      ),
    ).resolves.toMatchObject({
      result: { record: { fields: { phones }, updatedBy: { type: 'agent' } } },
    });
    await expect(run(['schema', ...sequence])).resolves.toMatchObject({
      result: {
        workspaceBindings: {
          requirements: { contact: { label: { types: ['text', 'full_name'] } } },
          current: {
            contact: { object: { name: 'person' }, phones: { name: 'phones' } },
            conversation: { object: { name: 'conversation' }, notes: { name: 'notes' } },
          },
        },
      },
    });

    const build = await run<{ draftId: string; previewUrl: string }>(
      ['build', 'prepare', '--file', '-', ...sequence],
      0,
      JSON.stringify({
        feature: 'view',
        definition: { object: 'company', name: 'CLI companies', kind: 'table' },
      }),
    );
    expect(await run(['build', 'status', build.draftId, ...sequence])).toMatchObject({
      status: 'pending',
    });
    await page.goto(build.previewUrl);
    await expect(page.getByRole('button', { name: 'Save view', exact: true })).toBeVisible();
    expect(await run(['build', 'status', build.draftId, ...sequence])).toMatchObject({
      status: 'pending',
    });
    await page.getByRole('button', { name: 'Save view', exact: true }).click();
    await expect
      .poll(() => run(['build', 'status', build.draftId, ...sequence]))
      .toMatchObject({ status: 'kept' });

    const key = await createApiKey(accounts.owner, {
      workspace: workspace.id,
      name: 'CLI browser fixture',
      actor: { type: 'agent', id: 'fixture' },
      scopes: ['schema:write'],
    });
    const proposal = await fetch(`${accounts.url}/v1/schema/changes`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        reason: 'CLI browser approval fixture',
        operations: [
          {
            op: 'create_field',
            object: 'conversation',
            field: {
              name: 'meetingNotes',
              label: 'Meeting notes',
              type: 'text',
            },
          },
        ],
        workspaceBindings: {
          contact: { object: 'person', emails: 'emails', phones: 'phones' },
          conversation: { object: 'conversation', notes: 'meetingNotes' },
        },
      }),
    });
    const outcome = (await proposal.json()) as { change?: { id: string }; error?: unknown };
    expect(proposal.status, JSON.stringify(outcome)).toBe(202);
    if (!outcome.change) throw new Error('no proposal was created');

    await expect(run(['schema-changes', ...sequence])).resolves.toMatchObject({
      result: {
        changes: expect.arrayContaining([
          expect.objectContaining({
            id: outcome.change.id,
            workspaceBindingsDiff: {
              from: expect.objectContaining({
                conversation: { object: 'conversation', notes: 'notes' },
              }),
              to: expect.objectContaining({
                conversation: { object: 'conversation', notes: 'meetingNotes' },
              }),
              affectedVoiceAgents: [],
            },
          }),
        ]),
      },
    });
    const approve = ['schema-changes', 'approve', outcome.change.id, ...sequence];
    await expect(run(approve, 4)).resolves.toMatchObject({ error: 'elevation_required' });
    const elevation = await run<{ id: string; url: string }>(
      ['elevate', ...sequence, '--reason', 'review the company schema'],
      6,
    );
    await page.goto(elevation.url);
    await expect(page.getByText('review the company schema', { exact: false })).toBeVisible();
    if (process.env.RETAINER_CLI_SCREENSHOT_DIR) {
      await accounts.owner`update cli_logins set machine_name='Demo MacBook'`;
      await page.reload();
      await expect(page.getByText('Retainer CLI on Demo MacBook')).toBeVisible();
      await page.screenshot({
        path: join(process.env.RETAINER_CLI_SCREENSHOT_DIR, 'elevation.png'),
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({
        path: join(process.env.RETAINER_CLI_SCREENSHOT_DIR, 'elevation-mobile.png'),
      });
      await page.setViewportSize({ width: 1280, height: 720 });
    }
    await page.getByRole('button', { name: 'Allow', exact: true }).click();
    await expect(page.getByText('Allowed. Return to the terminal.')).toBeVisible();
    await expect(run(['wait', elevation.id])).resolves.toMatchObject({ status: 'approved' });
    await expect(run(approve)).resolves.toMatchObject({ result: { status: 'applied' } });
    // The window stays open, so asking again opens no page.
    await expect(
      run(['elevate', ...sequence, '--reason', 'more of the same']),
    ).resolves.toMatchObject({ id: elevation.id, status: 'approved' });

    // Dashboards take no browser step at all, and come back after a deletion.
    const program = 'root = Dashboard("Pipeline", [])';
    const saved = await run<{ result: { id: string } }>(
      ['dashboard', 'create', '--file', '-', ...sequence],
      0,
      JSON.stringify({ name: 'Pipeline', program }),
    );
    const gone = await run<{ result: { undo: { id: string } } }>([
      'dashboard',
      'delete',
      saved.result.id,
      ...sequence,
    ]);
    await expect(run(['undo', gone.result.undo.id, ...sequence])).resolves.toMatchObject({
      result: { undone: true, id: saved.result.id },
    });
    await run(
      ['view', 'create', 'company', '--file', '-', ...sequence],
      0,
      JSON.stringify({ name: 'By agent', kind: 'table' }),
    );
    await page.goto(workspaceUrl);
    const changes = page.getByRole('region', { name: 'Changed by your agents' });
    await expect(changes.getByText('By agent')).toBeVisible();
    await expect(changes.getByText(/View · Created by/)).toBeVisible();
    if (process.env.RETAINER_CLI_SCREENSHOT_DIR)
      await page.screenshot({
        path: join(process.env.RETAINER_CLI_SCREENSHOT_DIR, 'home-changes.png'),
      });
    await changes.getByRole('button', { name: 'Undo: By agent' }).click();
    await expect(changes.getByText(/View · Undone/)).toBeVisible();

    await page.goto(`${workspaceUrl}schema`);
    await page.getByRole('button', { name: 'History' }).click();
    await expect(
      page.getByText(`${isolatedName('Dana Cohen')}, through ${isolatedName('Retainer CLI')}`),
    ).toBeVisible();
    await expect(run(['elevate', '--end', elevation.id])).resolves.toMatchObject({
      ended: [elevation.id],
    });
    const unattended = await run<{ id: string; url: string }>(
      [
        'elevate',
        ...sequence,
        '--dangerously-skip-permissions',
        '--remote',
        '--reason',
        'Handle tonight’s review',
      ],
      6,
    );
    await page.goto(unattended.url);
    await expect(page.getByText('Act without asking in CLI Sales')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Allow', exact: true })).toBeDisabled();
    await expect(run(['whoami', ...sequence])).resolves.toMatchObject({ mode: 'present' });
    await run(['logout']);
  } finally {
    await rm(config, { recursive: true, force: true });
  }
});

test('a passkey verifies the exact approval and step-up protects passkey changes', async ({
  page,
  context,
  accounts,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'The virtual authenticator is Chromium only');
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
  await accounts.signIn(context, { email: 'cli-passkey@example.test', name: 'CLI Passkey' });
  await page.goto(`${accounts.url}/app/`);
  await page.getByLabel('Name your workspace').fill('CLI passkeys');
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page).toHaveURL(/\/app\/w\/cli-passkeys-/);
  const [workspace] = await accounts.owner<{ id: string }[]>`select id from workspaces`;
  const [person] = await accounts.owner<{ id: string }[]>`select id from users`;
  if (!workspace || !person) throw new Error('missing account fixtures');
  // Use the approvals table to isolate browser assertions from token issuance,
  // which the end-to-end login test covers through the detached CLI.
  const [login] = await accounts.owner<
    { id: string }[]
  >`insert into cli_logins (user_id,machine_name)
    values (${person.id}, 'Test Mac') returning id`;
  if (!login) throw new Error('missing CLI login');
  // Normally startup or the first CLI authorize request creates this client.
  await page.request.get(
    `${accounts.url}/account/auth/oauth2/authorize?${new URLSearchParams({
      client_id: 'retainer-cli',
      resource: `${accounts.url}/cli`,
      state: `${'a'.repeat(43)}.VGVzdCBNYWM`,
    })}`,
  );
  const approvals = await accounts.owner<{ id: string }[]>`insert into cli_approvals
    (login_id, kind, workspace_id, action, action_hash, expires_at)
    values (${login.id}, 'elevation', ${workspace.id}, '{"operation":"elevate","arguments":{"minutes":120,"unattended":true,"reason":"Review the overnight queue"}}', 'one', now()+interval '10 minutes'),
      (${login.id}, 'elevation', ${workspace.id}, '{"operation":"elevate","arguments":{"minutes":30}}', 'two', now()+interval '10 minutes')
    returning id`;
  const [first, second] = approvals;
  if (!first || !second) throw new Error('missing approval fixtures');

  await page.goto(`${accounts.url}/app/cli/approve/${first.id}`);
  await expect(page.getByText(/Add a passkey in/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Allow', exact: true })).toBeDisabled();
  await page.goto(`${accounts.url}/app/account`);
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  await expect(page.getByText(/added/)).toHaveCount(1);
  const [enrolled] = await accounts.owner<
    { id: string; name: string | null }[]
  >`select id, name from passkeys`;
  if (!enrolled?.name) throw new Error('missing enrolled passkey name');
  const passkey = enrolled.id;
  const rawDelete = await page.request.post(`${accounts.url}/account/auth/passkey/delete-passkey`, {
    data: { id: passkey },
    headers: { origin: accounts.url },
  });
  expect(rawDelete.ok()).toBe(false);
  expect(await accounts.owner`select id from passkeys`).toHaveLength(1);

  // A second registration must prove the existing key too. Hide the old key
  // from the virtual authenticator just until it has created a second key.
  const { credentials: existing } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
  const [credential] = existing;
  if (!credential) throw new Error('missing registered credential');
  await cdp.send('WebAuthn.removeCredential', {
    authenticatorId,
    credentialId: credential.credentialId,
  });
  await page.route(
    '**/account/passkeys/change-options',
    async (route) => {
      await cdp.send('WebAuthn.addCredential', { authenticatorId, credential });
      await route.continue();
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  await expect(page.getByText(/added/)).toHaveCount(2);

  const decide = (id: string, data: object) =>
    page.request.post(`${accounts.url}/account/cli/approvals/${id}/decide`, {
      data,
      headers: { origin: accounts.url, 'x-retainer-client': 'web' },
    });
  const withoutProof = await decide(first.id, { allow: true });
  expect(await withoutProof.json()).toMatchObject({ error: { code: 'passkey_required' } });
  const sessions = (await accounts.owner`select id from sessions`).length;
  await page.goto(`${accounts.url}/app/cli/approve/${first.id}`);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByText('Act without asking in CLI passkeys')).toBeVisible();
  if (process.env.RETAINER_CLI_SCREENSHOTS) {
    await page.screenshot({
      path: join(process.env.RETAINER_CLI_SCREENSHOTS, 'unattended-phone.png'),
    });
    await page.setViewportSize({ width: 1200, height: 820 });
    await page.screenshot({ path: join(process.env.RETAINER_CLI_SCREENSHOTS, 'unattended.png') });
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveClass(/dark/);
    await page.screenshot({
      path: join(process.env.RETAINER_CLI_SCREENSHOTS, 'unattended-dark.png'),
    });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 390, height: 844 });
  }
  const captured = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/decide'));
  await page.getByRole('button', { name: 'Allow with passkey' }).click();
  const payload = (await captured).postDataJSON() as object;
  await expect(page.getByText('Allowed. Return to the terminal.')).toBeVisible();
  await expect(page.getByText(/· Ends /)).toBeVisible();
  expect(
    await accounts.owner`select approval_id from cli_windows where approval_id=${first.id}`,
  ).toHaveLength(1);
  await accounts.owner`insert into cli_notices(window_id,kind,detail,undo,urgent)
    values(${first.id},'Archived job plan','Archived the finished example plan.','This can''t be undone.',true)`;
  await page.reload();
  await expect(page.getByRole('heading', { name: 'History' })).toBeVisible();
  await expect(page.getByText('Archived the finished example plan.')).toBeVisible();
  if (process.env.RETAINER_CLI_SCREENSHOTS) {
    await page
      .locator('#history')
      .screenshot({ path: join(process.env.RETAINER_CLI_SCREENSHOTS, 'unattended-history.png') });
    const email = await context.newPage();
    try {
      const output = process.env.RETAINER_CLI_SCREENSHOTS;
      await deliverMail(
        accounts.owner,
        async (message) => {
          await email.setContent(formatMail(message).html);
          await email.screenshot({
            path: join(output, 'unattended-email.png'),
            clip: { x: 0, y: 0, width: 650, height: 260 },
          });
        },
        Date.now() + 3000,
      );
    } finally {
      await email.close();
    }
  }
  expect((await decide(second.id, payload)).ok()).toBe(false);
  expect((await decide(first.id, payload)).ok()).toBe(false);
  expect(await accounts.owner`select id from sessions`).toHaveLength(sessions);

  await page.goto(`${accounts.url}/app/account`);
  const removePasskey = page.getByRole('button', {
    name: `Remove ${isolatedName(enrolled.name)}`,
    exact: true,
  });
  await expect(removePasskey).toHaveCount(2);
  await removePasskey.first().click();
  await expect(page.getByText(/added/)).toHaveCount(1);
  await removePasskey.click();
  await expect(page.getByText('You have no passkeys yet.')).toBeVisible();
});

test('first-passkey registration cannot commit after another passkey was enrolled', async ({
  page,
  context,
  accounts,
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
  await accounts.signIn(context, { email: 'cli-passkey-race@example.test', name: 'Test person' });
  await page.goto(`${accounts.url}/app/account`);
  await expect(page.getByText('You have no passkeys yet.')).toBeVisible();
  const [user] = await accounts.owner<{ id: string }[]>`select id from users`;
  if (!user) throw new Error('missing user');
  // Pause the first registration after creation options and a browser
  // attestation, then commit another first key before releasing the request.
  await page.route(
    '**/account/auth/passkey/verify-registration',
    async (route) => {
      await accounts.owner`insert into passkeys (name,user_id,credential_id,public_key,counter,device_type,backed_up)
      values ('Other device', ${user.id}, 'b3RoZXItZGV2aWNl', 'AQID', 0, 'singleDevice', false)`;
      await route.continue();
    },
    { times: 1 },
  );
  const response = page.waitForResponse((r) => r.url().endsWith('/passkey/verify-registration'));
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  expect((await response).ok()).toBe(false);
  await expect(page.getByText('Other device')).toBeVisible();
  expect(await accounts.owner`select name from passkeys`).toEqual([{ name: 'Other device' }]);
});

test('reviews an emailed archive request at phone width before deciding', async ({
  page,
  context,
  accounts,
}) => {
  await accounts.signIn(context, { email: 'dana@example.test', name: 'Dana' });
  await page.goto(`${accounts.url}/app/`);
  await page.getByLabel('Name your workspace').fill('Sales');
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page).toHaveURL(/\/app\/w\//);
  await ensureCliClient(accounts.owner, accounts.url);
  const [request] = await accounts.owner<{ id: string }[]>`with login as (
    insert into cli_logins(user_id,machine_name) select id,'Dana’s Mac' from users limit 1 returning id)
    insert into cli_approvals(login_id,kind,workspace_id,action,action_hash,expires_at)
    select l.id,'action',w.id,'{"operation":"archive job plan","arguments":{"name":"Renewal reminders","id":"01900000-0000-7000-8000-000000000000"}}','fixture',now()+interval '12 hours'
    from login l,workspaces w limit 1 returning id`;
  if (!request) throw new Error('Missing archive request');
  const link = `${accounts.url}/app/cli/approve/${request.id}`;
  const messageBody = formatMail({
    recipient: 'dana@example.test',
    subject: 'Retainer approval in Sales',
    body: 'Retainer CLI on Dana’s Mac asks you to archive job plan Renewal reminders in Sales.\nReason: This campaign is finished.\nExpires: December 11 at 18:00 UTC',
    link,
    accountLink: `${accounts.url}/app/account`,
  });
  await page.setContent(messageBody.html);
  if (process.env.RETAINER_CLI_SCREENSHOTS)
    await page.screenshot({
      path: `${process.env.RETAINER_CLI_SCREENSHOTS}/request-email.png`,
      clip: { x: 0, y: 0, width: 720, height: 220 },
    });
  await page.getByRole('link', { name: 'Open Retainer' }).click();
  const message = page.getByText(/Archive job plan “\u2068Renewal reminders\u2069”/);
  await expect(message).toBeVisible();
  if (process.env.RETAINER_CLI_SCREENSHOTS)
    await page.screenshot({ path: `${process.env.RETAINER_CLI_SCREENSHOTS}/archive.png` });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(message).toBeInViewport();
  await expect(page.getByRole('button', { name: 'Allow', exact: true })).toBeInViewport();
  expect(await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')).toBe(
    true,
  );
  if (process.env.RETAINER_CLI_SCREENSHOTS)
    await page.screenshot({ path: `${process.env.RETAINER_CLI_SCREENSHOTS}/archive-phone.png` });
  expect(await accounts.owner`select status from cli_approvals where id=${request.id}`).toEqual([
    { status: 'pending' },
  ]);
  await page.getByRole('button', { name: 'Deny' }).click();
  await expect(page.getByText('Denied. Return to the terminal.')).toBeVisible();
});
