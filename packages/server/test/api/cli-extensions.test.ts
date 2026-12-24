import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { type ServerType, serve } from '@hono/node-server';
import type { ExtensionInstallation } from '@retainer/extension';
import { RECORDER_CLIENT_ID } from '@retainer/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { RUNTIME_ROLE } from '../../src/config.js';
import { CLI_CLIENT_ID } from '../../src/db/cli.js';
import { createExtensionControlApp } from '../../src/extension-control/app.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import {
  type AccountsTestApp,
  AUTH_SECRET,
  ORIGIN,
  startAccountsApp,
} from '../helpers/accounts.js';
import { useTestDatabase } from '../helpers/db.js';
import { extensionFixture } from '../helpers/extensions.js';
import { connect } from '../helpers/oauth.js';

/**
 * The CLI against the hosted layout: the gateway sends `/v1/extensions` to the
 * extension control app, `/account` to the control function and the rest to
 * the API. Runs the built CLI (`pnpm build`), over real HTTP.
 */
const db = useTestDatabase();
const run = promisify(execFile);
const bin = fileURLToPath(new URL('../../../cli/dist/index.js', import.meta.url));
const manifest = extensionFixture();
const catalog = new ExtensionCatalog([
  { manifest, actorCeiling: 'integration', runtimeEnabled: true },
]);
let app: AccountsTestApp;
const servers: ServerType[] = [];
const directories: string[] = [];

beforeAll(() => {
  app = startAccountsApp(db, { extensionCatalog: catalog });
});
afterAll(async () => {
  for (const server of servers) await new Promise<void>((done) => server.close(() => done()));
  for (const directory of directories) await rm(directory, { recursive: true, force: true });
});

/** `publicOrigin` decides which tokens the extension control app accepts. */
async function gateway(publicOrigin = ORIGIN) {
  const control = createExtensionControlApp({
    sql: db.connect({ role: RUNTIME_ROLE, max: 4 }),
    publicOrigin,
    accountsSecret: AUTH_SECRET,
    extensionCatalog: catalog,
    extensionActivation: new Set([catalog.get(manifest.universalId, manifest.version).digest]),
    inboxDomain: 'inbox.example.com',
  });
  const route = (request: Request) => {
    const { pathname } = new URL(request.url);
    if (/^\/v1\/extensions(\/|$)/.test(pathname)) return control.fetch(request);
    if (/^\/account(\/|$)/.test(pathname)) return app.accounts.fetch(request);
    return app.api.fetch(request);
  };
  const server = await new Promise<ServerType>((resolve) => {
    const started: ServerType = serve({ fetch: route, port: 0, hostname: '127.0.0.1' }, () =>
      resolve(started),
    );
  });
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test address');
  return `http://127.0.0.1:${address.port}`;
}

/** A workspace admin with one installed extension and a real CLI login. */
async function fixture(publicOrigin?: string, trust = false) {
  const person = await app.signIn();
  const created = await app.account('/account/workspaces', {
    cookie: person.cookie,
    method: 'POST',
    body: { name: `CLI ${randomUUID()}`, template: 'sales' },
  });
  expect(created.status).toBe(201);
  const workspace = (await created.json()) as { id: string; slug: string };
  const post = (path: string, body: unknown) =>
    app.v1(path, {
      cookie: person.cookie,
      workspace: workspace.id,
      idempotencyKey: randomUUID(),
      method: 'POST',
      body,
    });
  const input = { registrationId: manifest.universalId, version: manifest.version, settings: {} };
  const preview = (await (await post('/v1/extensions/preview', input)).json()) as {
    planDigest: string;
  };
  const installed = await post('/v1/extensions', { ...input, planDigest: preview.planDigest });
  expect(installed.status).toBe(201);
  const installation = (await installed.json()) as ExtensionInstallation;
  const login = await connect(app.accounts, {
    cookie: person.cookie,
    clientId: CLI_CLIENT_ID,
    trust,
    redirectUri: 'http://127.0.0.1:58374/callback',
    scope: 'read offline_access',
    resource: `${ORIGIN}/cli`,
    state: `${randomBytes(32).toString('base64url')}.VGVzdCBNYWM`,
  });

  const server = await gateway(publicOrigin);
  const config = await mkdtemp(join(tmpdir(), 'retainer-cli-extensions-'));
  directories.push(config);
  await mkdir(join(config, 'retainer'));
  await writeFile(
    join(config, 'retainer', 'credentials.json'),
    JSON.stringify({
      servers: {
        [server]: {
          accessToken: login.access_token,
          refreshToken: 'unused',
          accessExpiresAt: Date.now() + 600_000,
        },
      },
    }),
  );
  const cli = async (...args: string[]) => {
    const result = await run(
      process.execPath,
      [bin, ...args, '--server', server, '--workspace', workspace.slug],
      { env: { ...process.env, XDG_CONFIG_HOME: config }, timeout: 15_000 },
    ).then(
      ({ stdout }) => ({ code: 0, stdout }),
      (error: { code: number; stdout: string }) => error,
    );
    return { code: result.code, data: JSON.parse(result.stdout) };
  };
  const request = (path: string, method = 'GET', body?: unknown) =>
    fetch(`${server}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${login.access_token}`,
        'x-retainer-workspace': workspace.id,
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { person, workspace, installation, server, cli, request, config };
}

it('updates a phone using the logged-in CLI and proposes a schema change without elevation', async () => {
  const t = await fixture();
  const file = join(t.config, 'input.json');
  await writeFile(file, JSON.stringify({ values: { name: { first: 'Contact' } } }));
  const created = await t.cli('record', 'create', 'person', '--file', file);
  expect(created).toMatchObject({ code: 0, data: { result: { id: expect.any(String) } } });
  const phones = { primary: { number: '+972501234567' } };
  await writeFile(file, JSON.stringify({ values: { phones } }));
  const updated = await t.cli('record', 'update', created.data.result.id, '--file', file);
  expect(updated).toMatchObject({
    code: 0,
    data: { result: { record: { fields: { phones }, updatedBy: { type: 'agent' } } } },
  });
  await writeFile(
    file,
    JSON.stringify({
      operations: [
        {
          op: 'create_field',
          object: 'company',
          field: { name: 'cliNotes', label: 'CLI notes', type: 'text' },
        },
      ],
    }),
  );
  expect(await t.cli('schema-changes', 'propose', '--file', file)).toMatchObject({
    code: 0,
    data: { result: { status: 'applied', change: { requestedBy: { type: 'agent' } } } },
  });
  expect(await t.cli('templates')).toMatchObject({
    code: 0,
    data: {
      result: { templates: expect.arrayContaining([expect.objectContaining({ name: 'sales' })]) },
    },
  });
  expect(await t.cli('template', 'apply', 'sales')).toMatchObject({
    code: 1,
    data: { error: 'workspace_not_empty' },
  });
});

it('reads record blockers through the logged-in calendar command without elevation', async () => {
  const t = await fixture();
  const file = join(t.config, 'calendar.json');
  await writeFile(
    file,
    JSON.stringify({
      operations: [
        {
          op: 'update_object',
          object: 'task',
          calendar: { start: 'dueDate', blocks: { member: t.person.userId } },
        },
      ],
    }),
  );
  expect(await t.cli('schema-changes', 'propose', '--file', file)).toMatchObject({
    code: 0,
    data: { result: { status: 'applied' } },
  });
  await writeFile(file, JSON.stringify({ values: { title: 'Day off', dueDate: '2031-03-03' } }));
  const created = await t.cli('record', 'create', 'task', '--file', file);
  expect(created).toMatchObject({ code: 0, data: { result: { id: expect.any(String) } } });
  await writeFile(
    file,
    JSON.stringify({
      from: '2031-03-03T00:00:00Z',
      to: '2031-03-04T00:00:00Z',
      objectTimeZone: 'UTC',
      includeLinkedObjects: true,
    }),
  );
  expect(await t.cli('calendar', '--file', file)).toMatchObject({
    code: 0,
    data: {
      result: {
        calendars: [],
        availability: [
          {
            kind: 'member',
            id: t.person.userId,
            // No calendar is connected: the records that block time are the schedule.
            coverage: 'complete',
            busy: [{ start: '2031-03-03T00:00:00.000Z', end: '2031-03-04T00:00:00.000Z' }],
          },
        ],
        objectItems: [
          expect.objectContaining({
            id: created.data.result.id,
            title: 'Day off',
            assignedMembers: [t.person.userId],
            blocks: [t.person.userId],
          }),
        ],
      },
    },
  });
});

it('reads extensions with a CLI login', async () => {
  const t = await fixture();
  const { id } = t.installation;
  expect(await t.cli('extensions')).toMatchObject({
    code: 0,
    data: { result: { installations: [{ id }] } },
  });
  expect(await t.cli('extension', 'show', id)).toMatchObject({
    code: 0,
    data: { result: { id } },
  });
  expect(await t.cli('extension', 'configure', id)).toMatchObject({
    code: 6,
    data: { url: expect.stringContaining(`/extensions/${id}/bindings`) },
  });
  expect(await t.cli('extension', 'install', manifest.name)).toMatchObject({
    code: 6,
    data: { url: expect.stringContaining(`/extensions/new/${manifest.universalId}`) },
  });
  expect(await t.cli('review')).toMatchObject({
    code: 0,
    data: { workspaces: [{ extensions: [{ id }] }] },
  });
  expect(await t.cli('review', 'show', id)).toMatchObject({
    code: 0,
    data: { extension: { id } },
  });
});

it('checks an inbox address for an admin without elevation, and for nobody else', async () => {
  const t = await fixture();
  expect(await t.cli('extension', 'address', 'dana-clinic')).toMatchObject({
    code: 0,
    data: {
      result: {
        domain: 'inbox.example.com',
        address: 'dana-clinic@inbox.example.com',
        available: true,
      },
    },
  });
  expect(await t.cli('extension', 'address', 'billing')).toMatchObject({
    code: 0,
    data: { result: { available: false, reason: 'unavailable' } },
  });
  expect(await t.cli('extension', 'address')).toMatchObject({
    code: 0,
    data: { result: { domain: 'inbox.example.com' } },
  });
  // An organization owner is always an admin, so take that away too.
  await db.owner`update organization_members set role='member' where user_id=${t.person.userId}`;
  await db.owner`insert into workspace_members (organization_id,workspace_id,user_id,role)
    select organization_id,id,${t.person.userId},'editor' from workspaces where id=${t.workspace.id}
    on conflict (workspace_id,user_id) do update set role='editor'`;
  expect(await t.cli('extension', 'address', 'dana-clinic')).toMatchObject({
    code: 1,
    data: { error: 'forbidden' },
  });
});

it('changes settings for a login that acts for its person, and asks another for elevation', async () => {
  const change = async (trust: boolean) => {
    const t = await fixture(undefined, trust);
    const directory = await mkdtemp(join(tmpdir(), 'retainer-cli-settings-'));
    directories.push(directory);
    const file = join(directory, 'settings.json');
    await writeFile(file, '{}');
    return t.cli('extension', 'settings', t.installation.id, '--file', file);
  };
  expect(await change(true)).toMatchObject({ code: 0, data: { result: { settings: {} } } });
  expect(await change(false)).toMatchObject({ code: 4, data: { error: 'elevation_required' } });
});

it('holds a CLI login to its own routes and to elevation on extensions', async () => {
  const t = await fixture();
  const { id } = t.installation;
  // A route a reader may call, which the CLI may not.
  const connections = await t.request(`/v1/extensions/${id}/connections`, 'POST', {});
  expect(connections.status).toBe(403);
  expect(await t.cli('extension', 'disable', id)).toMatchObject({
    code: 4,
    data: { error: 'elevation_required' },
  });
  const approval = await t.request('/account/cli/approvals', 'POST', {
    workspaceIds: [t.workspace.id],
  });
  const { id: approvalId } = (await approval.json()) as { id: string };
  const decided = await app.account(`/account/cli/approvals/${approvalId}/decide`, {
    cookie: t.person.cookie,
    method: 'POST',
    body: { allow: true },
  });
  expect(decided.status).toBe(200);
  expect(await t.cli('extension', 'disable', id)).toMatchObject({
    code: 0,
    data: { result: { id, state: 'disabled' } },
  });
  const click = await t.cli('extension', 'enable', id);
  expect(click.code).toBe(6);
  expect((await t.request(`/v1/extensions/${id}/enable`, 'POST', {})).status).toBe(409);
  expect(
    (
      await app.account(`/account/cli/approvals/${click.data.id}/decide`, {
        cookie: t.person.cookie,
        method: 'POST',
        body: { allow: true },
      })
    ).ok,
  ).toBe(true);
  expect(await t.cli('extension', 'enable', id, '--approval', click.data.id)).toMatchObject({
    code: 0,
    data: { result: { id } },
  });
  // Its data goes for good, so an elevated login still needs the person for this one action.
  expect((await t.request(`/v1/extensions/${id}/uninstall`, 'POST', {})).status).toBe(409);
  const removal = await t.cli('extension', 'remove', id);
  expect(removal.code).toBe(6);
  expect(
    (
      await app.account(`/account/cli/approvals/${removal.data.id}/decide`, {
        cookie: t.person.cookie,
        method: 'POST',
        body: { allow: true },
      })
    ).ok,
  ).toBe(true);
  expect(await t.cli('extension', 'remove', id, '--approval', removal.data.id)).toMatchObject({
    code: 0,
    data: { result: { id, state: 'uninstalling' } },
  });
});

it('lets a login that acts for its person install, disable and enable, and never remove', async () => {
  const t = await fixture(undefined, true);
  const { id } = t.installation;
  expect(await t.cli('whoami')).toMatchObject({ data: { canActForYou: true } });
  expect(await t.cli('extension', 'disable', id)).toMatchObject({ code: 0 });
  expect(await t.cli('extension', 'enable', id)).toMatchObject({ code: 0 });
  expect((await t.cli('extension', 'remove', id)).code).toBe(6);
  const [kept] = await db.owner`select state from extension_installations where id=${id}`;
  expect(kept?.state).not.toMatch(/^uninstall/);
  await db.owner`update extension_installations set state='uninstalled' where id=${id}`;
  const installed = await t.cli('extension', 'install', manifest.name);
  expect(installed, JSON.stringify(installed)).toMatchObject({
    code: 0,
    data: { result: { installation: { registrationId: manifest.universalId } } },
  });
});

it('enables an extension on a one-click approval without a standing elevation', async () => {
  const t = await fixture();
  const { id } = t.installation;
  await db.owner`update extension_installations set state = 'disabled' where id = ${id}`;
  const click = await t.cli('extension', 'enable', id);
  expect(click.code).toBe(6);
  expect(
    (
      await app.account(`/account/cli/approvals/${click.data.id}/decide`, {
        cookie: t.person.cookie,
        method: 'POST',
        body: { allow: true },
      })
    ).ok,
  ).toBe(true);
  // The click approved this one action; the login was never elevated.
  expect(await t.cli('extension', 'enable', id, '--approval', click.data.id)).toMatchObject({
    code: 0,
    data: { result: { id } },
  });
  expect(await t.cli('extension', 'disable', id)).toMatchObject({
    code: 4,
    data: { error: 'elevation_required' },
  });
});

it('turns a recorder login away from extensions as the API does', async () => {
  const t = await fixture();
  const recorder = await connect(app.accounts, {
    cookie: t.person.cookie,
    workspaceId: t.workspace.id,
    clientId: RECORDER_CLIENT_ID,
    redirectUri: 'http://127.0.0.1:42451/callback',
    resource: `${ORIGIN}/recorder`,
    scope: 'recorder offline_access',
  });
  const refused = await fetch(`${t.server}/v1/extensions`, {
    headers: { authorization: `Bearer ${recorder.access_token}` },
  });
  expect(refused.status).toBe(403);
});

it('reports the server’s refusal when a route turns away a login that still works', async () => {
  // This control app expects tokens for another origin, so it refuses ours.
  const t = await fixture('https://elsewhere.example');
  expect(await t.cli('extensions')).toMatchObject({
    code: 1,
    data: {
      error: 'unauthorized',
      message: expect.stringContaining('not valid or has expired'),
      next: 'retainer --help',
    },
  });
});

it('asks for a new login once the login has ended', async () => {
  const t = await fixture();
  expect((await t.request('/account/cli/login', 'DELETE')).ok).toBe(true);
  expect(await t.cli('extensions')).toMatchObject({
    code: 3,
    data: { error: 'not_logged_in', next: expect.stringContaining('retainer login') },
  });
});

it('takes the same workspace from the global flag and elevate, and keeps the link open 30 minutes', async () => {
  const t = await fixture();
  const [before] = await db.owner<{ stamp: Date }[]>`select clock_timestamp() as stamp`;
  const elevate = await t.cli('--workspace', t.workspace.slug, 'elevate', '--reason', 'review');
  const [after] = await db.owner<{ stamp: Date }[]>`select clock_timestamp() as stamp`;
  if (!before || !after) throw new Error('Missing database clock sample');
  expect(elevate).toMatchObject({ code: 6, data: { id: expect.any(String) } });
  const expiry = Date.parse(elevate.data.expiresAt);
  expect(expiry).toBeGreaterThanOrEqual(before.stamp.getTime() + 30 * 60_000);
  expect(expiry).toBeLessThanOrEqual(after.stamp.getTime() + 30 * 60_000);
  // A second --workspace asks for both, so one that can't be opened stops the request.
  expect(await t.cli('--workspace', randomUUID(), 'elevate', '--reason', 'review')).toMatchObject({
    data: { error: 'invalid_usage', message: expect.stringContaining('is not available') },
  });
  expect(await t.cli('elevate', '--minutes', '10')).toMatchObject({
    data: { error: 'invalid_usage', message: expect.stringContaining('unattended work') },
  });
});
