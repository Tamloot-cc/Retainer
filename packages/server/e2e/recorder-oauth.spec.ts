import { createHash, randomBytes } from 'node:crypto';
import { expect, test } from './accounts-fixtures.js';

test('the browser consents to one workspace for the native recorder', async ({
  page,
  context,
  accounts,
}) => {
  await accounts.signIn(context, {
    sub: 'recorder-dana',
    name: 'Dana Recorder',
    email: 'recorder@example.test',
  });
  for (const name of ['Recorder East', 'Recorder West']) {
    const workspace = await context.request.post(`${accounts.url}/account/workspaces`, {
      headers: { origin: accounts.url, 'x-retainer-client': 'web' },
      data: { name },
    });
    expect(workspace.status()).toBe(201);
  }

  const redirect = 'http://127.0.0.1:55245/callback';
  await page.route(`${redirect}?*`, (route) => route.fulfill({ body: 'Recorder callback' }));
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  const client = 'retainer-companion';
  const resource = `${accounts.url}/recorder`;
  await page.goto(
    `${accounts.url}/account/auth/oauth2/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: client,
      redirect_uri: redirect,
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      resource,
      scope: 'recorder offline_access',
    })}`,
  );
  await expect(page).toHaveURL(/\/app\/oauth\/consent\?/);
  await page.getByRole('radio', { name: /Recorder West/ }).check();
  await expect(page.getByText('Read your recordings and transcripts')).toBeVisible();
  await expect(page.getByText('Read your meeting schedule, guests, and join links')).toBeVisible();
  const linkedIn = page.getByRole('checkbox', { name: 'Allow LinkedIn message sync' });
  await expect(linkedIn).not.toBeChecked();
  await linkedIn.check();
  await page.getByRole('radio', { name: /Recorder East/ }).check();
  await page.getByRole('radio', { name: /Recorder West/ }).check();
  await expect(linkedIn).not.toBeChecked();
  await linkedIn.check();
  await page.getByRole('button', { name: 'Allow' }).click();
  await expect(page).toHaveURL(/127\.0\.0\.1:55245\/callback\?/);
  const callback = new URL(page.url());
  expect(callback.searchParams.get('state')).toBe(state);
  const code = callback.searchParams.get('code');
  expect(code).toBeTruthy();

  const token = await fetch(`${accounts.url}/account/auth/oauth2/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: code ?? '',
      client_id: client,
      redirect_uri: redirect,
      code_verifier: verifier,
      resource,
    }),
  });
  expect(token.status, await token.clone().text()).toBe(200);
  const credentials = (await token.json()) as { access_token: string; refresh_token?: string };
  expect(credentials.refresh_token).toBeTruthy();
  const me = await fetch(`${accounts.url}/v1/recorder/me`, {
    headers: { authorization: `Bearer ${credentials.access_token}` },
  });
  expect(me.status).toBe(200);
  expect(await me.json()).toMatchObject({
    workspace: { name: 'Recorder West' },
    person: { name: 'Dana Recorder' },
    canRecord: true,
    canSyncLinkedIn: true,
  });
  const schedule = await fetch(`${accounts.url}/v1/calendar/query`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${credentials.access_token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      members: ['me'],
      from: '2030-04-03T00:00:00.000Z',
      to: '2030-04-04T00:00:00.000Z',
      details: true,
    }),
  });
  expect(schedule.status).toBe(200);
  await page.goto(`${accounts.url}/app/account`);
  await expect(
    page.getByText(
      'Read your schedule and access your recordings and Sync LinkedIn messages with matching contacts',
      { exact: true },
    ),
  ).toBeVisible();
});
