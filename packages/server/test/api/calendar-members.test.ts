import { randomUUID } from 'node:crypto';
import { generateKeyPair } from 'jose';
import { beforeAll, expect, it } from 'vitest';
import { inWorkspace, lockCalendarMeetings } from '../../src/db/tx.js';
import { ExtensionQueue } from '../../src/extension-runtime/queue.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { requestHash } from '../../src/idempotency.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { holdLock, lockWaiters, useTestDatabase } from '../helpers/db.js';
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
const guestsRelease = {
  ...manifest,
  version: '1.1.0',
  calendar: { qualify: 'guests' as const },
};
const catalog = new ExtensionCatalog(
  [manifest, guestsRelease].map((release) => ({
    manifest: release,
    actorCeiling: 'integration',
    runtimeEnabled: true,
  })),
);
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

async function installCalendar(workspace: string, key: string, version = manifest.version) {
  const setup = { registrationId: manifest.universalId, version: version, settings: {} };
  const preview = await app.request('/v1/extensions/preview', { key, body: setup });
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  const install = await app.request('/v1/extensions', {
    key,
    headers: { 'Idempotency-Key': randomUUID() },
    body: { ...setup, planDigest: preview.body.planDigest },
  });
  expect(install.status, JSON.stringify(install.body)).toBe(201);
  const installation = install.body.id as string;
  const queue = new ExtensionQueue(app.sql, catalog.runtime);
  const [setupJob] = await db.owner`
    select id from extension_jobs where installation_id=${installation} and trigger_kind='install'`;
  const installLease = await queue.claim(workspace, setupJob?.id, 'install');
  if (!installLease) throw new Error('missing installation lease');
  await queue.complete(installLease, { status: 'succeeded' });

  return { installation, queue };
}

async function memberCalendar(
  workspace: string,
  installation: string,
  queue: ExtensionQueue,
  owner: string,
  email: string,
) {
  const connection = randomUUID();
  await db.owner`insert into extension_connections (id,workspace_id,installation_id,owner,owner_id,state)
    values (${connection},${workspace},${installation},${db.owner.json({ type: 'user', id: owner })},${owner},'connecting')`;
  const connect = await inWorkspace(app.sql, workspace, (tx) =>
    queue.enqueueConnectionLifecycle(tx, workspace, installation, connection),
  );
  const connectLease = await queue.claim(workspace, connect, 'connect');
  if (!connectLease) throw new Error('missing connection lease');
  const connectToken = await tokens.issue(app.sql, connectLease, manifest.universalId, [
    'read',
    'write',
  ]);
  const registered = await app.request('/v1/extensions/calendar/member', {
    key: connectToken,
    body: {
      account: email,
      email,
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
  const sync = await queue.claim(workspace, child.body.ids[0], 'sync');
  if (!sync) throw new Error('missing sync lease');
  const token = await tokens.issue(app.sql, sync, manifest.universalId, ['read', 'write']);

  return { connection, token, calendar, generation };
}

it('admits only the signed connection, imports known attendees, and freezes copies on disconnect', async () => {
  const owner = randomUUID();
  const { workspace, keys } = await app.setupWorkspace(
    { name: 'Member calendar tests' },
    {
      admin: { actor: { type: 'user', id: owner, name: 'Calendar owner' }, scopes: ['admin'] },
    },
  );
  const { installation, queue } = await installCalendar(workspace.id, keys.admin);
  const { calendar, generation, token, connection } = await memberCalendar(
    workspace.id,
    installation,
    queue,
    owner,
    'owner@example.com',
  );
  const window = { from: '2030-04-01T00:00:00Z', to: '2030-05-01T00:00:00Z' };
  const query = () =>
    app.request('/v1/calendar/query', { key: keys.admin, body: { ...window, members: [owner] } });
  expect(
    (
      await app.request('/v1/calendar/query', {
        key: keys.admin,
        body: { ...window, members: [owner], details: true },
      })
    ).status,
  ).toBe(403);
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
      allDay: false,
      status: 'confirmed',
      showAs: 'busy',
      participants: [
        { email: 'owner@example.com', role: 'organizer' },
        { email: 'dana@example.com', role: 'guest', response: 'accepted' },
      ],
    },
  };
  const send = (clock: object) =>
    app.request('/v1/calendar/copies', { key: token, body: { ...clock, copies: [copy] } });
  const initial = await observe(true);
  expect(initial.status, JSON.stringify(initial.body)).toBe(200);
  expect((await send(initial.body)).body.entries).toEqual({});
  expect((await query()).body.calendars[0].busy).toHaveLength(1);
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

it('serializes two member copies and scrubs the redacted copy from the surviving entry', async () => {
  const owner = randomUUID();
  const { workspace, keys } = await app.setupWorkspace(
    { name: 'Concurrent copies' },
    { admin: { actor: { type: 'user', id: owner }, scopes: ['admin'] } },
  );
  const { installation, queue } = await installCalendar(
    workspace.id,
    keys.admin,
    guestsRelease.version,
  );
  const organizer = 'organizer@example.test';
  const uid = 'shared-invite';
  const a = await memberCalendar(workspace.id, installation, queue, owner, organizer);
  const b = await memberCalendar(
    workspace.id,
    installation,
    queue,
    randomUUID(),
    'member@example.test',
  );
  const known = await app.request('/v1/objects/person/records', {
    key: keys.admin,
    body: { values: { name: 'Known guest', emails: 'known@example.test' } },
  });
  expect(known.status).toBe(201);
  const observe = async (member: typeof a) => {
    const res = await app.request('/v1/calendar/observations', {
      key: member.token,
      body: { calendar: member.calendar, generation: member.generation },
    });
    expect(res.status).toBe(200);
    return res.body;
  };
  const timing = { startsAt: '2030-04-03T10:00:00Z', endsAt: '2030-04-03T11:00:00Z' };
  const shared = {
    change: 'entry',
    sourceItemId: uid,
    key: { organizer, uid },
    entry: { ...timing, allDay: false, status: 'confirmed', showAs: 'busy' },
  };
  const send = (member: typeof a, clock: object, copy: object) =>
    app.request('/v1/calendar/copies', {
      key: member.token,
      body: { ...clock, copies: [{ ...copy, calendar: member.calendar }] },
    });
  const [aClock, bClock] = await Promise.all([observe(a), observe(b)]);
  const holder = await holdLock(db, (tx) =>
    lockCalendarMeetings(tx, workspace.id, [requestHash([organizer, uid, ''])]),
  );
  let results: Promise<Awaited<ReturnType<typeof send>>[]> | undefined;
  try {
    results = Promise.all([
      send(a, aClock, {
        ...shared,
        self: { organizer: true },
        entry: {
          ...shared.entry,
          title: 'Organizer-only wording',
          participants: [
            { email: organizer, role: 'organizer' },
            { email: 'new@example.test', role: 'guest' },
          ],
        },
      }),
      send(b, bClock, {
        ...shared,
        entry: {
          ...shared.entry,
          title: 'Shared title',
          participants: [
            { email: organizer, role: 'organizer' },
            { email: 'known@example.test', role: 'guest' },
            { email: 'member@example.test', role: 'guest' },
          ],
        },
      }),
    ]);
    await lockWaiters(db, 2);
  } finally {
    await holder.release();
    await results;
  }
  const ids = (await results).map((result) => {
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return result.body.entries[uid] as string;
  });
  const entry = ids[0];
  if (!entry) throw new Error('missing shared entry');
  expect(ids).toEqual([expect.any(String), entry]);
  const read = () => app.request(`/v1/records/${entry}`, { key: keys.admin });
  expect((await read()).body).toMatchObject({
    fields: { title: 'Organizer-only wording' },
    calendar: {
      participants: {
        matched: [expect.objectContaining({ recordId: known.body.id })],
        unmatched: expect.arrayContaining([
          expect.objectContaining({ handle: 'new@example.test' }),
        ]),
      },
    },
  });
  const privacy = await send(a, await observe(a), {
    change: 'busy_only',
    sourceItemId: uid,
    ...timing,
    showAs: 'busy',
  });
  expect(privacy.status, JSON.stringify(privacy.body)).toBe(200);
  const surviving = await read();
  expect(surviving.body.fields.title).toBe('Shared title');
  expect(JSON.stringify(surviving.body)).not.toContain('new@example.test');
  const [row] = await db.owner`select
    (select count(*)::int from calendar_entry_calendars where record_id=${entry}) as occupations,
    (select count(*)::int from calendar_busy where calendar_id=${a.calendar}) as busy,
    (select count(*)::int from field_assertions where record_id=${entry} and value='"Organizer-only wording"'::jsonb) as old_details`;
  expect(row).toEqual({ occupations: 1, busy: 1, old_details: 0 });
});
