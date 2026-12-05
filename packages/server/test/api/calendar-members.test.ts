import { randomUUID } from 'node:crypto';
import { generateKeyPair } from 'jose';
import { beforeAll, expect, it } from 'vitest';
import { inWorkspace } from '../../src/db/tx.js';
import { ExtensionQueue } from '../../src/extension-runtime/queue.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { extensionFixture } from '../helpers/extensions.js';

const db = useTestDatabase();
const connectId = randomUUID();
const syncId = randomUUID();
const manifest = extensionFixture({
  name: 'calendar-fixture',
  scopes: ['read', 'write'],
  connection: 'member',
  calendar: { qualify: 'participants' },
  functions: (
    [
      [connectId, 'connect', 'connect'],
      [syncId, 'sync', 'job'],
    ] as const
  ).map(([universalId, name, kind]) => ({
    universalId,
    name,
    description: 'Observe a member calendar.',
    trigger: { kind },
    handlerDigest: 'b'.repeat(64),
    timeoutSeconds: 120,
    inputSchema: { type: 'object', additionalProperties: false },
  })),
});
const catalog = new ExtensionCatalog([
  { manifest, actorCeiling: 'integration', runtimeEnabled: true },
]);
let app: TestApp;
let tokens: RunTokens;
beforeAll(async () => {
  const keys = await generateKeyPair('EdDSA');
  tokens = new RunTokens({
    issuer: 'https://retainer.test',
    keyId: 'test-key',
    signingKey: keys.privateKey,
    verificationKey: keys.publicKey,
  });
  app = startTestApp(db, {
    extensionCatalog: catalog,
    extensionActivation: new Set(catalog.list().map((release) => release.digest)),
    runTokens: tokens,
  });
});

it('admits only the signed connection, imports known attendees, and freezes copies on disconnect', async () => {
  const owner = randomUUID();
  const { workspace, keys } = await app.setupWorkspace(
    { name: 'Member calendar tests' },
    {
      admin: { actor: { type: 'user', id: owner, name: 'Calendar owner' }, scopes: ['admin'] },
    },
  );
  const setup = { registrationId: manifest.universalId, version: manifest.version, settings: {} };
  const preview = await app.request('/v1/extensions/preview', { key: keys.admin, body: setup });
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  const install = await app.request('/v1/extensions', {
    key: keys.admin,
    headers: { 'Idempotency-Key': 'member' },
    body: { ...setup, planDigest: preview.body.planDigest },
  });
  expect(install.status, JSON.stringify(install.body)).toBe(201);
  const installation = install.body.id as string;
  const queue = new ExtensionQueue(app.sql, catalog.runtime);
  const [setupJob] = await db.owner`
    select id from extension_jobs where installation_id=${installation} and trigger_kind='install'`;
  const installLease = await queue.claim(workspace.id, setupJob?.id, 'install');
  if (!installLease) throw new Error('missing installation lease');
  await queue.complete(installLease, { status: 'succeeded' });

  const connection = randomUUID();
  await db.owner`insert into extension_connections (id,workspace_id,installation_id,owner,owner_id,state)
    values (${connection},${workspace.id},${installation},${db.owner.json({ type: 'user', id: owner })},${owner},'connecting')`;
  const connect = await inWorkspace(app.sql, workspace.id, (tx) =>
    queue.enqueueConnectionLifecycle(tx, workspace.id, installation, connection),
  );
  const connectLease = await queue.claim(workspace.id, connect, 'connect');
  if (!connectLease) throw new Error('missing connection lease');
  const connectToken = await tokens.issue(app.sql, connectLease, manifest.universalId, [
    'read',
    'write',
  ]);
  const registered = await app.request('/v1/extensions/calendar/member', {
    key: connectToken,
    body: {
      account: 'provider-account-1',
      email: 'owner@example.com',
      timeZone: 'UTC',
      syncInterval: 300,
    },
  });
  expect(registered.status, JSON.stringify(registered.body)).toBe(200);
  const calendar = registered.body.id as string;
  const generation = registered.body.generation as number;
  const child = await app.request(`/v1/extensions/${installation}/runtime/checkpoint`, {
    key: connectToken,
    body: { children: [{ functionId: syncId, input: {}, dedupeKey: 'first-sync' }] },
  });
  expect(child.status, JSON.stringify(child.body)).toBe(200);
  await queue.complete(connectLease, { status: 'succeeded' });
  const sync = await queue.claim(workspace.id, child.body.ids[0], 'sync');
  if (!sync) throw new Error('missing sync lease');
  const token = await tokens.issue(app.sql, sync, manifest.universalId, ['read', 'write']);

  const window = { from: '2030-04-01T00:00:00Z', to: '2030-05-01T00:00:00Z' };
  const query = (details?: boolean) =>
    app.request('/v1/calendar/query', {
      key: keys.admin,
      body: { ...window, members: [owner], details },
    });
  const observe = (full = false) =>
    app.request(full ? '/v1/calendar/scans' : '/v1/calendar/observations', {
      key: token,
      body: { calendar, generation, ...(full && window) },
    });
  const timing = { startsAt: '2030-04-03T10:00:00Z', endsAt: '2030-04-03T11:00:00Z' };
  const copy = {
    calendar,
    sourceItemId: 'appointment-1',
    change: 'entry',
    self: { organizer: true },
    key: { organizer: 'owner@example.com', uid: 'appointment-1@example.com' },
    entry: {
      ...timing,
      title: 'Garnet consultation',
      summary: 'Unshared summary',
      conferenceLink: 'https://meet.example.com/garnet',
      location: 'Garnet room',
      allDay: false,
      status: 'confirmed',
      showAs: 'busy',
      participants: [
        { email: 'owner@example.com', name: 'Calendar Owner', role: 'organizer' },
        { email: 'dana@example.com', role: 'guest', response: 'accepted' },
      ],
    },
  };
  const send = (clock: object) =>
    app.request('/v1/calendar/copies', { key: token, body: { ...clock, copies: [copy] } });
  const initial = await observe(true);
  expect(initial.status, JSON.stringify(initial.body)).toBe(200);
  expect((await send(initial.body)).body.entries).toEqual({});
  const busyOnly = (await query(true)).body.calendars[0];
  expect(busyOnly.entries).toEqual([]);
  expect(busyOnly.busyBlocks).toEqual([
    {
      start: new Date(timing.startsAt).toISOString(),
      end: new Date(timing.endsAt).toISOString(),
    },
  ]);
  const [unshared] =
    await db.owner`select meeting_key, details from calendar_copies where calendar_id=${calendar}`;
  expect(unshared).toEqual({ meeting_key: null, details: null });
  await app.request(`/v1/calendar/calendars/${calendar}/synced`, {
    key: token,
    body: initial.body,
  });

  const dana = await app.request('/v1/objects/person/records', {
    key: keys.admin,
    body: { values: { name: 'Dana', emails: 'dana@example.com' } },
  });
  expect(dana.status).toBe(201);
  const observation = await observe();
  const entry = (await send(observation.body)).body.entries['appointment-1'] as string;
  const imported = await app.request(`/v1/records/${entry}`, { key: keys.admin });
  expect(imported.body.calendar).toMatchObject({
    managed: true,
    participants: { matched: [{ response: 'accepted', recordId: dana.body.id }] },
  });
  expect((await query()).body.calendars[0].entries[0]).not.toHaveProperty('participants');
  expect((await query(true)).body.calendars[0].entries[0]).toMatchObject({
    id: entry,
    conferenceLink: copy.entry.conferenceLink,
    location: copy.entry.location,
    participants: {
      matched: [
        { recordId: dana.body.id, name: 'Dana', handle: 'dana@example.com', response: 'accepted' },
      ],
      unmatched: [{ name: 'Calendar Owner', handle: 'owner@example.com', role: 'organizer' }],
    },
  });
  expect(
    (
      await app.request(`/v1/records/${entry}`, {
        key: keys.admin,
        method: 'PATCH',
        body: { values: { title: 'Changed locally' } },
      })
    ).body.error.code,
  ).toBe('entry_managed');
  expect(
    (await app.request(`/v1/records/${dana.body.id}`, { key: keys.admin })).body.upcoming[0].id,
  ).toBe(entry);

  await app.request(`/v1/extensions/${installation}/connections/${connection}`, {
    key: keys.admin,
    method: 'DELETE',
  });
  expect((await query()).body).toMatchObject({
    availability: [{ reason: 'not_ready' }],
    calendars: [{ busy: [], entries: [] }],
  });
  expect((await app.request(`/v1/records/${entry}`, { key: keys.admin })).body.fields.title).toBe(
    copy.entry.title,
  );
  expect((await send(observation.body)).status).toBeGreaterThanOrEqual(400);
});
