import { randomUUID } from 'node:crypto';
import { generateKeyPair } from 'jose';
import { beforeAll, expect, it } from 'vitest';
import { inWorkspace, lockCalendarMeetings, lockCalendarParticipants } from '../../src/db/tx.js';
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

it('admits only the signed connection, imports unknown attendees, and freezes copies on disconnect', async () => {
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
  // Dana is not in the workspace yet; the event is imported all the same.
  expect((await send(initial.body)).body.entries).toHaveProperty('appointment-1');
  expect((await query()).body.calendars[0].busy).toHaveLength(1);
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
  const duplicate = await app.request('/v1/objects/person/records', {
    key: keys.admin,
    body: { values: { name: 'Duplicate guest' } },
  });
  expect(duplicate.status).toBe(201);
  const later = await observe(b);
  const participantGate = await holdLock(db, (tx) => lockCalendarParticipants(tx, workspace.id));
  let merge: ReturnType<typeof app.request> | undefined;
  let replay: ReturnType<typeof send> | undefined;
  try {
    merge = app.request(`/v1/records/${known.body.id}/merge`, {
      key: keys.admin,
      body: { recordId: duplicate.body.id, values: { emails: 'known@example.test' } },
    });
    await lockWaiters(db, 1);
    // The blocked merge must not already hold either entity exclusively.
    await db.owner`select id from records where id=${known.body.id} for key share nowait`;
    replay = send(b, later, {
      ...shared,
      entry: {
        ...shared.entry,
        title: 'Shared title',
        participants: [
          { email: organizer, role: 'organizer' },
          { email: 'known@example.test', role: 'guest' },
        ],
      },
    });
    await lockWaiters(db, 2);
  } finally {
    await participantGate.release();
    await Promise.all([merge, replay]);
  }
  expect((await merge)?.status).toBe(200);
  expect((await replay)?.status).toBe(200);
  const newGuest = await app.request('/v1/objects/person/records', {
    key: keys.admin,
    body: { values: { name: 'New guest', emails: 'new@example.test' } },
  });
  expect(newGuest.status).toBe(201);
  const annotation = await app.request('/v1/objects/person/records', {
    key: keys.admin,
    body: { values: { name: 'Author of the agenda' } },
  });
  const linked = await app.request(`/v1/events/${entry}/links`, {
    key: keys.admin,
    body: { about: [annotation.body.id] },
  });
  expect(linked.status).toBe(200);
  async function changeRelatedIds() {
    const feed = await app.request('/v1/changes?limit=100', { key: keys.admin });
    expect(feed.status).toBe(200);
    return new Set(
      feed.body.changes
        .filter((change: { recordId: string }) => change.recordId === entry)
        .flatMap((change: { relatedRecordIds: string[] }) => change.relatedRecordIds),
    );
  }
  expect(await changeRelatedIds()).toEqual(
    new Set([known.body.id, newGuest.body.id, annotation.body.id]),
  );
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
  expect(await changeRelatedIds()).toEqual(new Set([known.body.id, annotation.body.id]));
  const soloPrivacy = await send(b, await observe(b), {
    change: 'busy_only',
    sourceItemId: uid,
    ...timing,
    showAs: 'busy',
  });
  expect(soloPrivacy.status).toBe(200);
  expect((await read()).status).toBe(404);
  expect(await changeRelatedIds()).toEqual(new Set([annotation.body.id]));
});

it('turns an event stored as busy time into an entry when a later scan sends it unchanged', async () => {
  const owner = randomUUID();
  const { workspace, keys } = await app.setupWorkspace(
    { name: 'Stored busy time' },
    { admin: { actor: { type: 'user', id: owner }, scopes: ['admin'] } },
  );
  const { installation, queue } = await installCalendar(
    workspace.id,
    keys.admin,
    guestsRelease.version,
  );
  const organizer = 'owner@example.test';
  const member = await memberCalendar(workspace.id, installation, queue, owner, organizer);
  const window = { from: '2030-04-01T00:00:00Z', to: '2030-05-01T00:00:00Z' };
  const identity = {
    calendar: member.calendar,
    sourceItemId: 'booking',
    updated: '2030-04-01T09:00:00Z',
  };
  const timing = { startsAt: '2030-04-03T10:00:00Z', endsAt: '2030-04-03T11:00:00Z' };
  async function scan(copy: object) {
    const clock = await app.request('/v1/calendar/scans', {
      key: member.token,
      body: { calendar: member.calendar, generation: member.generation, ...window },
    });
    expect(clock.status, JSON.stringify(clock.body)).toBe(200);
    const sent = await app.request('/v1/calendar/copies', {
      key: member.token,
      body: { ...clock.body, copies: [{ ...identity, ...copy }] },
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    return sent.body.entries as Record<string, string>;
  }
  const busyBlocks = async () => {
    const [row] = await db.owner`
      select count(*)::int as n from calendar_busy where calendar_id=${member.calendar}`;
    return row?.n;
  };

  // What an earlier release sent for a private event.
  expect(await scan({ change: 'busy_only', ...timing, showAs: 'busy' })).toEqual({});
  expect(await busyBlocks()).toBe(1);

  const entries = await scan({
    change: 'entry',
    self: { organizer: true },
    key: { organizer, uid: 'booking' },
    entry: {
      ...timing,
      title: 'First consultation',
      allDay: false,
      status: 'confirmed',
      showAs: 'busy',
      participants: [{ email: organizer, role: 'organizer' }],
    },
  });
  expect(entries).toHaveProperty('booking');
  expect(await busyBlocks()).toBe(0);
});

it('blocks a private restoration without losing the prior cancellation fence', async () => {
  const owner = randomUUID(),
    attendee = randomUUID();
  const { workspace, keys } = await app.setupWorkspace(
    { name: 'Restored private appointment' },
    { admin: { actor: { type: 'user', id: owner }, scopes: ['admin'] } },
  );
  const { installation, queue } = await installCalendar(
    workspace.id,
    keys.admin,
    guestsRelease.version,
  );
  const organizer = 'owner@example.test';
  const member = await memberCalendar(workspace.id, installation, queue, owner, organizer);
  const guest = await memberCalendar(
    workspace.id,
    installation,
    queue,
    attendee,
    'guest@example.test',
  );
  const startsAt = '2030-04-03T10:00:00Z',
    endsAt = '2030-04-03T11:00:00Z';
  const initial = {
    change: 'entry',
    sourceItemId: 'restored',
    key: { organizer, uid: 'restored' },
    entry: {
      startsAt,
      endsAt,
      allDay: false,
      status: 'confirmed',
      showAs: 'busy',
      title: 'Former details',
      participants: [
        { email: organizer, role: 'organizer' },
        { email: 'guest@example.test', role: 'guest' },
      ],
    },
  };
  async function send(source: typeof member, copy: object) {
    const res = await app.request('/v1/calendar/observations', {
      key: source.token,
      body: {
        calendar: source.calendar,
        generation: source.generation,
      },
    });
    expect(res.status).toBe(200);
    const sent = await app.request('/v1/calendar/copies', {
      key: source.token,
      body: {
        ...res.body,
        copies: [{ ...copy, calendar: source.calendar, sourceItemId: 'restored' }],
      },
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    return sent.body;
  }
  const published = await send(member, { ...initial, self: { organizer: true } });
  const entry = published.entries.restored;
  await send(member, { change: 'cancel' });
  await send(member, { change: 'busy_only', startsAt, endsAt, showAs: 'busy' });
  expect((await app.request(`/v1/records/${entry}`, { key: keys.admin })).status).toBe(404);
  const span = { from: '2030-04-03T00:00:00Z', to: '2030-04-04T00:00:00Z' };
  const query = async () => {
    const reply = await app.request('/v1/calendar/query', {
      key: keys.admin,
      body: { ...span, members: [owner, attendee] },
    });
    expect(reply.status).toBe(200);
    return reply.body.calendars as { owner: string; entries: unknown[]; busy: unknown[] }[];
  };
  await send(guest, initial);
  expect((await app.request(`/v1/records/${entry}`, { key: keys.admin })).status).toBe(404);
  const calendars = await query();
  expect(calendars.find((calendar) => calendar.owner === owner)).toMatchObject({
    entries: [],
    busy: [{ start: '2030-04-03T10:00:00.000Z', end: '2030-04-03T11:00:00.000Z' }],
  });
  expect(calendars.find((calendar) => calendar.owner === attendee)).toMatchObject({
    entries: [],
    busy: [],
  });
  await send(member, { change: 'cancel' });
  expect((await query()).find((calendar) => calendar.owner === owner)?.busy).toEqual([]);
});
