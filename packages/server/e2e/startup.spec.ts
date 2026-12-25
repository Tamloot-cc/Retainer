import type { Page } from '@playwright/test';
import { expect, test } from './accounts-fixtures.js';

// Opening the app must stay cheap: the hosted API function serves these files
// too, and refuses requests beyond its concurrency limit.

// What API Gateway answers when the function behind it is at its limit.
const busy = { status: 503, json: { message: 'Service Unavailable' } };

async function newWorkspace(page: Page, url: string, name: string) {
  await page.goto(`${url}/app/`);
  await page.getByLabel('Name your workspace').fill(name);
  await page.getByLabel('Template').selectOption('starter');
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page).toHaveURL(/\/app\/w\/[^/]+\/$/);
  await expect(page.getByRole('button', { name: /^Account:/ })).toBeVisible();
  return page.url();
}

test('plain /app/ opens a workspace in one load, with few files', async ({
  page,
  context,
  accounts: a,
}) => {
  await a.signIn(context, { email: 'ana@example.test', name: 'Ana' });
  const workspaceUrl = await newWorkspace(page, a.url, 'Startup');

  const documents: string[] = [];
  const scripts = new Set<string>();
  page.on('request', (request) => {
    if (request.isNavigationRequest()) documents.push(request.url());
    if (/\/app\/assets\/.*\.js$/.test(request.url())) scripts.add(request.url());
  });
  await page.goto(`${a.url}/app/`);
  await expect(page).toHaveURL(workspaceUrl);
  await expect(page.getByRole('main').getByRole('heading').first()).toBeVisible();
  expect(documents).toEqual([`${a.url}/app/`]);
  expect(scripts.size).toBeGreaterThan(0);
  expect(scripts.size).toBeLessThanOrEqual(20);

  // The router moved to the workspace too: its links and Back stay inside it.
  await page
    .locator(`a[href="${new URL(workspaceUrl).pathname}o/company"]`)
    .first()
    .click();
  await expect(page).toHaveURL(`${workspaceUrl}o/company`);
  await page.goBack();
  await expect(page).toHaveURL(workspaceUrl);
  expect(documents).toHaveLength(1);

  // The same in a browser that remembers no workspace.
  await page.evaluate(() => localStorage.removeItem('retainer:workspace'));
  await page.goto(`${a.url}/app/`);
  await expect(page).toHaveURL(workspaceUrl);
  await expect(page.getByRole('main').getByRole('heading').first()).toBeVisible();
  expect(documents).toHaveLength(2);
});

test('a remembered workspace the person cannot reach gives way to one they can', async ({
  page,
  context,
  accounts: a,
}) => {
  await a.signIn(context, { email: 'ana@example.test', name: 'Ana' });
  const workspaceUrl = await newWorkspace(page, a.url, 'Mine');
  await page.evaluate(() => localStorage.setItem('retainer:workspace', 'someone-elses'));
  await page.goto(`${a.url}/app/`);
  await expect(page).toHaveURL(workspaceUrl);
  await expect(page.getByRole('button', { name: /^Account:/ })).toBeVisible();

  // The error a busy server causes leaves the plain address, so the reload it
  // asks for works for whoever is signed in now.
  await page.evaluate(() => localStorage.setItem('retainer:workspace', 'someone-elses'));
  await page.route(`${a.url}/account`, (route) => route.fulfill(busy), { times: 3 });
  await page.goto(`${a.url}/app/`);
  await expect(page.getByText('Couldn’t reach Retainer')).toBeVisible();
  await expect(page).toHaveURL(`${a.url}/app/`);
  await page.reload();
  await expect(page).toHaveURL(workspaceUrl);

  // Signed out, sign-in starts from the plain address, not the old workspace.
  // Leave first: an open workspace reloads itself when its session ends.
  await page.goto('about:blank');
  await context.clearCookies();
  await page.goto(`${a.url}/app/`);
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
  await expect(page).toHaveURL(`${a.url}/app/`);

  // Someone with no workspace yet is asked to name one.
  await a.signIn(context, { email: 'ben@example.test', name: 'Ben' });
  await page.goto(`${a.url}/app/`);
  await expect(page.getByLabel('Name your workspace')).toBeVisible();
  await expect(page).toHaveURL(`${a.url}/app/`);
});

test('a startup request refused once does not stop the app from opening', async ({
  page,
  context,
  accounts: a,
}) => {
  await a.signIn(context, { email: 'ana@example.test', name: 'Ana' });
  const workspaceUrl = await newWorkspace(page, a.url, 'Busy');
  for (const path of ['/account', '/v1/me'])
    await page.route(`${a.url}${path}`, (route) => route.fulfill(busy), { times: 1 });
  await page.goto(workspaceUrl);
  await expect(page.getByRole('button', { name: /^Account:/ })).toBeVisible();
});
