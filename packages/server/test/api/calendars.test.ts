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
async function query(calendars: string[], options: { busyOnly?: boolean } = {}) {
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

describe('object overlays', () => {
  it('reads configured records across the window and deduplicates visible synced entries', async () => {
    const calendar = await resource();
    const uid = randomUUID();
    const observation = await observe(calendar);
    const copied = await send(observation, [
      meeting(calendar.id, uid, 'Synced appointment', time.startsAt),
    ]);
    const synced = copied.entries[uid];
    const createObject = async (name: string, startType: 'date' | 'date_time', mapping: object) => {
      const res = await app.request('/v1/schema/changes', {
        key: admin,
        body: {
          operations: [
            {
              op: 'create_object',
              object: {
                nameSingular: name,
                namePlural: name + 's',
                labelSingular: 'Appointment',
                labelPlural: 'Appointments',
                labelField: 'title',
                calendar: mapping,
                fields: [
                  { name: 'title', label: 'Title', type: 'text' },
                  { name: 'begin', label: 'Begin', type: startType },
                  { name: 'finish', label: 'Finish', type: startType },
                  { name: 'length', label: 'Length', type: 'number' },
                  { name: 'meetingId', label: 'Meeting ID', type: 'text' },
                  {
                    name: 'state',
                    label: 'State',
                    type: 'select',
                    settings: {
                      options: [
                        { value: 'open', label: 'Open' },
                        { value: 'cancelled', label: 'Cancelled' },
                      ],
                    },
                  },
                ],
              },
            },
          ],
        },
      });
      expect(res.body.status, JSON.stringify(res.body)).toBe('applied');
    };
    const create = async (object: string, values: object) => {
      const res = await app.request(`/v1/objects/${object}/records`, {
        key: admin,
        body: { values },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      return res.body.record.id;
    };
    const mapping = {
      start: 'begin',
      end: 'finish',
      entry: 'meetingId',
      hide: { field: 'state', values: ['cancelled'] },
    };
    await createObject('appointmentOverlay', 'date_time', mapping);
    await createObject('deadlineOverlay', 'date', { start: 'begin', end: 'finish' });
    await createObject('sessionOverlay', 'date_time', {
      start: 'begin',
      duration: { field: 'length', unit: 'hours' },
    });
    await createObject('dateDurationOverlay', 'date', {
      start: 'begin',
      duration: { field: 'length', unit: 'hours' },
    });
    const schema = await app.request('/v1/schema', { key: admin });
    expect(
      schema.body.objects.find(
        (o: { nameSingular: string }) => o.nameSingular === 'appointmentOverlay',
      ).calendar,
    ).toEqual(mapping);
    const overlap = await create('appointmentOverlay', {
      title: 'Overlapping',
      begin: '2030-01-31T23:00:00Z',
      finish: '2030-02-01T01:00:00Z',
    });
    const marker = await create('appointmentOverlay', { title: 'Marker', begin: time.startsAt });
    const linked = await create('appointmentOverlay', {
      title: 'Linked',
      begin: time.startsAt,
      meetingId: synced,
    });
    await create('appointmentOverlay', {
      title: 'Hidden',
      begin: time.startsAt,
      state: 'cancelled',
    });
    await create('appointmentOverlay', { title: 'Before', begin: '2030-01-01T00:00:00Z' });
    await create('appointmentOverlay', { title: 'Undated' });
    const day = await create('deadlineOverlay', {
      title: 'Deadline',
      begin: '2030-02-14',
      finish: '2030-02-15',
    });
    const duration = await create('sessionOverlay', {
      title: 'Session',
      begin: time.startsAt,
      length: 1.5,
    });
    const backwards = await create('appointmentOverlay', {
      title: 'Backwards',
      begin: time.startsAt,
      finish: '2030-02-13T12:00:00Z',
    });
    const negative = await create('sessionOverlay', {
      title: 'Negative',
      begin: time.startsAt,
      length: -1,
    });
    const crossing = await create('dateDurationOverlay', {
      title: 'Early',
      begin: '2030-02-01',
      length: 4,
    });
    const openEnded = await create('deadlineOverlay', {
      title: 'Open ended',
      begin: '2030-02-14',
      finish: '9999-12-31',
    });
    const removed = await create('sessionOverlay', { title: 'Removed', begin: time.startsAt });
    expect(
      (await app.request(`/v1/records/${removed}`, { key: admin, method: 'DELETE' })).status,
    ).toBe(200);
    const input = { ...span, calendars: [calendar.id], objectTimeZone: 'Asia/Jerusalem' };
    const read = await app.request('/v1/calendar/query', { key: admin, body: input });
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body.objectItems.map((item: { id: string }) => item.id).sort()).toEqual(
      [overlap, marker, day, duration, backwards, negative, crossing, openEnded].sort(),
    );
    expect(read.body.objectItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: marker,
          startsAt: time.startsAt.replace('Z', '.000Z'),
          endsAt: time.startsAt.replace('Z', '.000Z'),
        }),
        expect.objectContaining({
          id: day,
          dates: ['2030-02-14', '2030-02-16'],
          startsAt: '2030-02-13T22:00:00.000Z',
        }),
        expect.objectContaining({ id: duration, endsAt: '2030-02-14T13:30:00.000Z' }),
        expect.objectContaining({
          id: backwards,
          startsAt: '2030-02-14T12:00:00.000Z',
          endsAt: '2030-02-14T12:00:00.000Z',
        }),
        expect.objectContaining({
          id: negative,
          startsAt: '2030-02-14T12:00:00.000Z',
          endsAt: '2030-02-14T12:00:00.000Z',
        }),
        expect.objectContaining({
          id: crossing,
          startsAt: '2030-01-31T22:00:00.000Z',
          endsAt: '2030-02-01T02:00:00.000Z',
        }),
        expect.objectContaining({ id: openEnded, dates: ['2030-02-14', '9999-12-31'] }),
      ]),
    );
    expect(read.body.objectItems.every((item: object) => !('assignedMembers' in item))).toBe(true);
    expect(read.body.calendars).toEqual((await query([calendar.id])).calendars);
    const withLinked = await app.request('/v1/calendar/query', {
      key: admin,
      body: { ...input, includeLinkedObjects: true },
    });
    expect(withLinked.status).toBe(200);
    expect(withLinked.body.objectItems).toEqual(
      expect.arrayContaining([
        ...read.body.objectItems,
        expect.objectContaining({ id: linked, linkedEntryId: synced }),
      ]),
    );
    expect(withLinked.body.objectItems).toHaveLength(read.body.objectItems.length + 1);
    expect(withLinked.body.availability).toEqual(read.body.availability);
    const client = await app.mcpClient(admin);
    try {
      const included = await client.call('get_calendar', { ...input, includeLinkedObjects: true });
      expect(included.isError).toBe(false);
      expect(included.body.objectItems).toEqual(withLinked.body.objectItems);
      const other = await client.call('get_calendar', {
        ...input,
        calendars: [],
        includeLinkedObjects: true,
      });
      expect(other.isError).toBe(false);
      expect(other.body.objectItems).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: linked })]),
      );
      expect(
        other.body.objectItems.find((item: { id: string }) => item.id === linked),
      ).not.toHaveProperty('linkedEntryId');
    } finally {
      await client.close();
    }
    const busy = await app.request('/v1/calendar/query', {
      key: admin,
      body: { ...input, busyOnly: true },
    });
    expect(busy.body.objectItems).toBeUndefined();
    const { keys } = await app.setupWorkspace(
      { name: 'Other calendar workspace' },
      {
        reader: { actor: { type: 'agent', id: 'reader' }, scopes: ['read'] },
      },
    );
    const isolated = await app.request('/v1/calendar/query', { key: keys.reader, body: input });
    expect(isolated.status).toBe(200);
    expect(isolated.body.objectItems).toEqual([]);
  });
  it('shows only the current revision of a mapped event', async () => {
    const change = await app.request('/v1/schema/changes', {
      key: admin,
      body: {
        operations: [
          {
            op: 'create_object',
            object: {
              class: 'event',
              nameSingular: 'bookingEvent',
              namePlural: 'bookingEvents',
              labelSingular: 'Booking event',
              labelPlural: 'Booking events',
              calendar: { start: 'scheduled' },
              fields: [{ name: 'scheduled', label: 'Scheduled', type: 'date_time' }],
            },
          },
        ],
      },
    });
    expect(change.body.status, JSON.stringify(change.body)).toBe('applied');
    const log = async (title: string, scheduled: string) => {
      const response = await app.request('/v1/events', {
        key: admin,
        body: {
          type: 'bookingEvent',
          channel: 'fixture',
          externalId: randomUUID(),
          occurredAt: '2026-01-01T12:00:00Z',
          title,
          fields: { scheduled },
        },
      });
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      return response.body.id;
    };
    const first = await log('Before reschedule', time.startsAt);
    const second = await log('After reschedule', time.endsAt);
    const account = randomUUID(),
      item = randomUUID();
    await db.owner`insert into source_accounts (id, workspace_id, registration_id, provider, namespace, identity)
      values (${account},${workspaceId},${manifest.universalId},'fixture',${account},${account})`;
    await db.owner`insert into source_items (id,workspace_id,account_id,external_id,state)
      values (${item},${workspaceId},${account},'reservation','live')`;
    await db.owner`insert into source_revisions (workspace_id,item_id,event_id,content_digest,is_current,previous_event_id)
      values (${workspaceId},${item},${first},'original',false,null),
        (${workspaceId},${item},${second},'rescheduled',true,${first})`;
    const read = await app.request('/v1/calendar/query', {
      key: admin,
      body: { ...span, objectTimeZone: 'UTC' },
    });
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(
      read.body.objectItems.filter((item: { object: string }) => item.object === 'bookingEvent'),
    ).toEqual([
      expect.objectContaining({
        id: second,
        title: 'After reschedule',
        startsAt: '2030-02-14T13:00:00.000Z',
      }),
    ]);
  });
  it('lets an agent configure, read and clear an object overlay through the public tools', async () => {
    const { keys } = await app.setupWorkspace(
      { name: 'Calendar agent' },
      {
        agent: {
          actor: { type: 'agent', id: 'calendar-agent' },
          scopes: ['read', 'write', 'schema:write'],
        },
      },
    );
    const mcp = await app.mcpClient(keys.agent);
    const sdk = new RetainerClient({
      baseUrl: 'https://retainer.test',
      apiKey: keys.agent,
      fetch: app.inProcessFetch,
    });
    try {
      const configure = async (calendar: { start: string } | null) => {
        const result = await mcp.call('propose_schema_change', {
          operations: [{ op: 'update_object', object: 'task', calendar }],
        });
        expect(result.isError, JSON.stringify(result.body)).toBe(false);
        expect(result.body.status).toBe('applied');
      };
      await configure({ start: 'dueDate' });
      const schema = await mcp.call('describe_schema');
      expect(schema.body.objects).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ nameSingular: 'task', calendar: { start: 'dueDate' } }),
        ]),
      );
      const created = await sdk.createRecord('task', {
        values: { title: 'Agent deadline', dueDate: '2030-02-14' },
      });
      const input = { ...span, objectTimeZone: 'UTC' };
      const calendar = await mcp.call('get_calendar', input);
      expect(calendar.body.objectItems).toEqual([
        expect.objectContaining({ id: created.record.id, title: 'Agent deadline' }),
      ]);
      expect((await sdk.getCalendar(input)).objectItems).toEqual(calendar.body.objectItems);
      await configure(null);
      expect((await sdk.getCalendar(input)).objectItems).toEqual([]);
    } finally {
      await mcp.close();
    }
  });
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
    expect(after.availability.every((item: { busy: unknown[] }) => item.busy.length === 0)).toBe(
      true,
    );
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
    const after = await query([room.id]);
    expect(after.availability[0]).toMatchObject({ coverage: 'complete' });
    expect(after.calendars[0].entries).toEqual([]);
    expect(after.availability[0].busy).toEqual([
      { start: '2030-02-14T12:00:00.000Z', end: '2030-02-14T13:00:00.000Z' },
    ]);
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
    expect((await query([room.id])).availability[0].busy).toEqual([]);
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
