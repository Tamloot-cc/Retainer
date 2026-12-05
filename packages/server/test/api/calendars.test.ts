import { randomUUID } from 'node:crypto';
import { RetainerClient } from '@retainer/sdk';
import { beforeAll, describe, expect, it } from 'vitest';
import { createExtensionControlApp } from '../../src/extension-control/app.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { extensionFixture } from '../helpers/extensions.js';

const db = useTestDatabase();
const manifest = extensionFixture({
  execution: 'standalone',
  scopes: ['read', 'write'],
  calendar: { qualify: 'all' },
});
const catalog = new ExtensionCatalog([{ manifest, actorCeiling: 'integration' }]);
let app: TestApp;
let admin: string;
let provider: string;
let workspaceId: string;
let installationId: string;
const span = { from: '2030-02-01T00:00:00Z', to: '2030-03-01T00:00:00Z' };
const time = { startsAt: '2030-02-14T12:00:00Z', endsAt: '2030-02-14T13:00:00Z' };

beforeAll(async () => {
  app = startTestApp(db, { extensionCatalog: catalog });
  const { workspace, keys } = await app.setupWorkspace(
    { name: 'Calendar test' },
    {
      admin: { actor: { type: 'user', id: 'admin' }, scopes: ['admin'] },
    },
  );
  workspaceId = workspace.id;
  admin = keys.admin;
  const input = { registrationId: manifest.universalId, version: manifest.version, settings: {} };
  const preview = await app.request('/v1/extensions/preview', { key: admin, body: input });
  expect(preview.body.notices).toContain(
    'Writes meetings and busy times to the workspace calendar.',
  );
  const result = await app.request('/v1/extensions', {
    key: admin,
    headers: { 'Idempotency-Key': randomUUID() },
    body: { ...input, planDigest: preview.body.planDigest },
  });
  expect(result.status, JSON.stringify(result.body)).toBe(201);
  installationId = result.body.id;
  const issued = await app.request(`/v1/extensions/${result.body.id}/keys`, {
    key: admin,
    body: { expectedGeneration: result.body.generation, scopes: ['read', 'write'] },
  });
  expect(issued.status, JSON.stringify(issued.body)).toBe(201);
  provider = issued.body.key;
});

async function resource(syncInterval?: number) {
  const res = await app.request('/v1/calendar/resources', {
    key: provider,
    body: { key: randomUUID(), name: 'Room', syncInterval },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { id: string; generation: number };
}

async function observe(calendar: Awaited<ReturnType<typeof resource>>, full = false) {
  const res = await app.request(full ? '/v1/calendar/scans' : '/v1/calendar/observations', {
    key: provider,
    body: { calendar: calendar.id, generation: calendar.generation, ...(full && span) },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { token: number; generation: number };
}

type Observation = Awaited<ReturnType<typeof observe>>;
async function send(observation: Observation, copies: object[]) {
  const res = await app.request('/v1/calendar/copies', {
    key: provider,
    body: { ...observation, copies },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}
async function query(calendars: string[], options: { busyOnly?: boolean; details?: boolean } = {}) {
  const res = await app.request('/v1/calendar/query', {
    key: admin,
    body: { calendars, ...span, ...options },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}
async function close(id: string, observation: Observation) {
  const res = await app.request(`/v1/calendar/calendars/${id}/synced`, {
    key: provider,
    body: observation,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}
const meeting = (calendar: string, uid: string, title: string, updated: string) => ({
  calendar,
  sourceItemId: uid,
  change: 'entry',
  updated,
  key: { organizer: 'dana@example.com', uid },
  entry: {
    ...time,
    title,
    summary: 'Scheduling notes',
    allDay: false,
    status: 'confirmed',
    showAs: 'busy',
    participants: [{ email: 'dana@example.com', role: 'organizer', response: 'accepted' }],
  },
});

describe('workspace calendars', () => {
  it('registers resources through the SDK against extension control', async () => {
    const control = createExtensionControlApp({ sql: app.sql, extensionCatalog: catalog });
    const client = new RetainerClient({
      baseUrl: 'https://retainer.test',
      apiKey: provider,
      fetch: async (input, init) => control.request(input, init),
    });
    const room = await client.registerResourceCalendar({ key: randomUUID(), name: 'Control room' });
    const observation = await client.beginCalendarObservation({
      calendar: room.id,
      generation: room.generation,
    });
    expect(observation).toEqual({ token: 1, generation: room.generation });
    expect((await query([room.id])).availability[0]).toMatchObject({ coverage: 'complete' });
  });

  it('seeds a protected native type and projects future intervals atomically', async () => {
    const schema = await app.request('/v1/schema', { key: admin });
    const object = schema.body.objects.find(
      (item: { nameSingular: string }) => item.nameSingular === 'calendarEntry',
    );
    expect(object).toMatchObject({ class: 'calendar', owner: 'system', isProtected: true });
    const created = await app.request('/v1/objects/calendarEntry/upsert', {
      key: admin,
      body: { values: time },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.record.fields).toMatchObject({
      title: '(No title)',
      allDay: false,
      status: 'confirmed',
      showAs: 'busy',
    });
    const id = created.body.id;
    const bad = await app.request(`/v1/records/${id}`, {
      key: admin,
      method: 'PATCH',
      body: {
        values: { endsAt: '2030-02-13T12:00:00Z' },
      },
    });
    expect(bad.body.error.code).toBe('invalid_values');
    const [projected] =
      await db.owner`select starts_at,ends_at from calendar_entries where record_id=${id}`;
    expect(projected?.ends_at.toISOString()).toBe('2030-02-14T13:00:00.000Z');
    const [badAssertions] = await db.owner`select count(*)::int as count from field_assertions
      where record_id=${id} and value='"2030-02-13T12:00:00Z"'::jsonb`;
    expect(badAssertions?.count).toBe(0);
    const view = await app.request('/v1/objects/calendarEntry/views', {
      key: admin,
      body: { name: 'Calendar list', kind: 'table' },
    });
    expect(view.status).toBe(422);
  });

  it('serializes duplicate copies, gives precedence to cancellation, and fences an older update', async () => {
    const rooms = await Promise.all([resource(), resource(), resource()] as const);
    const uid = randomUUID();
    await Promise.all(
      rooms.map(async (room, i) => {
        const observation = await observe(room);
        return send(observation, [
          meeting(room.id, uid, `Room meeting ${i}`, `2030-01-0${i + 1}T00:00:00Z`),
        ]);
      }),
    );
    const result = await query(rooms.map((room) => room.id));
    expect(
      new Set(
        result.calendars.flatMap((item: { entries: { id: string }[] }) =>
          item.entries.map((entry) => entry.id),
        ),
      ).size,
    ).toBe(1);
    expect(
      result.calendars.every(
        (item: { entries: { title: string }[] }) => item.entries[0]?.title === 'Room meeting 2',
      ),
    ).toBe(true);
    // A copy that stopped matching a CRM participant retains its key and
    // contributes a busy block. It still follows the authority's cancellation.
    const unmatched = rooms[0].id;
    await db.owner`update calendar_copies set state='unmatched',details=null,authority=false
      where calendar_id=${unmatched} and source_item_id=${uid}`;
    await db.owner`delete from calendar_entry_calendars where calendar_id=${unmatched}`;
    await db.owner`insert into calendar_busy(workspace_id,calendar_id,source_item_id,starts_at,ends_at)
      values(${workspaceId},${unmatched},${uid},${time.startsAt},${time.endsAt})`;
    expect((await query([unmatched])).calendars[0].busyBlocks).toHaveLength(1);
    const room = rooms[2];
    const older = await observe(room);
    const cancellation = await observe(room);
    await send(cancellation, [{ calendar: room.id, sourceItemId: uid, change: 'cancel' }]);
    await send(older, [meeting(room.id, uid, 'Late entry', '2030-01-04T00:00:00Z')]);
    const after = await query(
      rooms.map((item) => item.id),
      { busyOnly: true },
    );
    expect(after.calendars.every((item: { busy: unknown[] }) => item.busy.length === 0)).toBe(true);
    expect(after.calendars[0]).not.toHaveProperty('entries');

    const restore = await observe(room);
    await send(restore, [meeting(room.id, uid, 'Restored meeting', '2030-01-05T00:00:00Z')]);
    expect((await query([unmatched])).calendars[0].busyBlocks).toHaveLength(1);
  });

  it('does not write more assertions when a later observation has equivalent values', async () => {
    const room = await resource();
    const uid = randomUUID();
    const copy = meeting(room.id, uid, 'Calendar duplicate', '2030-01-02T00:00:00Z');
    const observed = await send(await observe(room), [copy]);
    const id = observed.entries[uid];
    expect(id).toEqual(expect.any(String));

    const snapshot = () =>
      db.owner`select updated_at::text,
        (select count(*)::int from field_assertions where record_id=${id}) as assertions
        from records where id=${id}`;
    const before = await snapshot();
    expect(before[0]?.assertions).toBeGreaterThan(0);

    await send(await observe(room), [
      {
        ...copy,
        entry: {
          ...copy.entry,
          startsAt: '2030-02-14T14:00:00+02:00',
          endsAt: '2030-02-14T15:00:00+02:00',
        },
      },
    ]);
    expect(await snapshot()).toEqual(before);
  });

  it('retracts an explicitly private entry and preserves unknown coverage for incomplete scans', async () => {
    const room = await resource(300);
    const uid = randomUUID();
    const scan = await observe(room, true);
    await send(scan, [meeting(room.id, uid, 'Sensitive Project Kickoff', '2030-01-02T00:00:00Z')]);
    const next = await observe(room);
    await send(next, [
      { calendar: room.id, sourceItemId: uid, change: 'busy_only', ...time, showAs: 'busy' },
    ]);
    expect((await query([room.id])).availability[0]).toMatchObject({
      coverage: 'unknown',
      reason: 'not_ready',
    });
    await close(room.id, scan);
    const after = await query([room.id], { details: true });
    expect(after.availability[0]).toMatchObject({ coverage: 'complete' });
    expect(after.calendars[0].entries).toEqual([]);
    expect(after.calendars[0].busy).toEqual([
      { start: '2030-02-14T12:00:00.000Z', end: '2030-02-14T13:00:00.000Z' },
    ]);
    expect(after.calendars[0].busyBlocks).toEqual(after.calendars[0].busy);
    const [leak] = await db.owner`select count(*)::int as count
      from field_assertions where workspace_id=${workspaceId} and value::text like '%Sensitive Project%'`;
    expect(leak?.count).toBe(0);
    const search = await app.request('/v1/search', {
      key: admin,
      body: { query: 'Sensitive Project' },
    });
    expect(search.body.records).toEqual([]);
    const nextScan = await observe(room, true);
    await close(room.id, nextScan);
    expect((await query([room.id])).calendars[0].busy).toEqual([]);
  });

  it('freezes resource calendar entries and removes busy blocks when the provider is uninstalled', async () => {
    const room = await resource();
    const uid = randomUUID();
    const observed = await send(await observe(room), [
      meeting(room.id, uid, 'Resource meeting', '2030-01-02T00:00:00Z'),
      { calendar: room.id, sourceItemId: 'private', change: 'busy_only', ...time, showAs: 'busy' },
    ]);
    expect(observed.entries[uid]).toEqual(expect.any(String));
    const res = await app.request(`/v1/extensions/${installationId}`, {
      key: admin,
      method: 'DELETE',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await query([room.id])).toMatchObject({
      availability: [{ reason: 'not_ready' }],
      calendars: [{ connected: false, busyBlocks: [], entries: [] }],
    });
    const [copy] = await db.owner`select state from calendar_copies
      where calendar_id=${room.id} and source_item_id=${uid}`;
    expect(copy?.state).toBe('frozen');
    const record = await app.request(`/v1/records/${observed.entries[uid]}`, { key: admin });
    expect(record.body.fields.title).toBe('Resource meeting');
  });
});
