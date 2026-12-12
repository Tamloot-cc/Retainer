import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();
let t: TestApp;
let keys: Record<'agent' | 'reader' | 'writer', string>;
let otherKey: string;
let workspace: string;

beforeAll(async () => {
  t = startTestApp(db);
  ({
    keys,
    workspace: { id: workspace },
  } = await t.setupWorkspace(
    { name: 'Acme', template: 'sales' },
    {
      agent: { actor: { type: 'agent', id: 'inbox' }, scopes: ['read', 'write', 'schema:write'] },
      writer: { actor: { type: 'user', id: 'maintainer' }, scopes: ['read', 'write'] },
      reader: { actor: { type: 'user', id: 'viewer' }, scopes: ['read'] },
    },
  ));
  otherKey = (
    await t.setupWorkspace(
      { name: 'Other' },
      { agent: { actor: { type: 'agent', id: 'other' }, scopes: ['read'] } },
    )
  ).keys.agent;
  // Company ← person (cascade) ← task (cascade): two levels.
  const change = await t.request('/v1/schema/changes', {
    key: keys.agent,
    body: {
      operations: [
        {
          op: 'create_field',
          object: 'person',
          field: {
            name: 'employer',
            label: 'Employer',
            type: 'relation',
            settings: { targetObject: 'company', inverseField: 'staff', onDelete: 'cascade' },
          },
        },
        {
          op: 'create_field',
          object: 'task',
          field: {
            name: 'owner',
            label: 'Owner',
            type: 'relation',
            settings: { targetObject: 'person', inverseField: 'ownedTasks', onDelete: 'cascade' },
          },
        },
      ],
    },
  });
  expect(change.body).toMatchObject({ status: 'applied' });
});

const create = async (object: string, values: Record<string, unknown>) => {
  const res = await t.request(`/v1/objects/${object}/records`, {
    key: keys.agent,
    body: { values },
  });
  expect(res.status).toBe(201);
  return res.body.id as string;
};

describe('GET /v1/records/:id/delete-impact', () => {
  it('counts what a delete would take with it, at any depth, and matches the delete', async () => {
    const acme = await create('company', { name: 'Acme' });
    const dana = await create('person', { name: 'Dana Levi', employer: acme });
    await create('person', { name: 'Avi Cohen', employer: acme });
    await create('person', { name: 'Unrelated' });
    await create('task', { title: 'Call back', owner: dana });

    const impact = await t.request(`/v1/records/${acme}/delete-impact`, { key: keys.reader });
    expect(impact.status).toBe(200);
    expect(impact.body).toEqual({
      id: acme,
      records: [
        { object: 'person', count: 2 },
        { object: 'task', count: 1 },
      ],
    });
    // Reading the impact changes nothing.
    expect((await t.request(`/v1/records/${acme}`, { key: keys.reader })).status).toBe(200);

    const deleted = await t.request(`/v1/records/${acme}`, { key: keys.agent, method: 'DELETE' });
    expect(deleted.body.deletedRecordIds).toHaveLength(4);
  });

  it('is empty without cascading links, and hides other workspaces', async () => {
    const solo = await create('company', { name: 'Solo' });
    const impact = await t.request(`/v1/records/${solo}/delete-impact`, { key: keys.reader });
    expect(impact.body).toEqual({ id: solo, records: [] });
    const foreign = await t.request(`/v1/records/${solo}/delete-impact`, { key: otherKey });
    expect(foreign.status).toBe(404);
  });
});

async function reviewDeletion(id: string) {
  const preview = () =>
    t.request('/v1/record-actions', { key: keys.reader, body: { kind: 'delete', recordId: id } });
  const session = await t.request('/auth/session', {
    headers: { 'X-Retainer-Client': 'web' },
    body: { key: keys.writer },
  });
  expect(session.status).toBe(200);
  const confirm = (draft: { record: { updatedAt: string }; fingerprint: string }) =>
    t.request('/v1/record-actions/confirm', {
      headers: {
        'X-Retainer-Client': 'web',
        cookie: session.headers.get('set-cookie')?.split(';')[0] ?? '',
      },
      body: {
        kind: 'delete',
        recordId: id,
        expectedUpdatedAt: draft.record.updatedAt,
        fingerprint: draft.fingerprint,
      },
    });
  return { preview, confirm };
}

it('requires a fresh deletion preview when an incoming cascade changes the exact set', async () => {
  const id = await create('company', { name: 'Review changes' });
  const { preview, confirm } = await reviewDeletion(id);
  const initial = await preview();
  expect(initial.body.records).toEqual([]);
  const child = await create('person', { name: 'New staff', employer: id });
  expect((await confirm(initial.body)).body.error.code).toBe('record_changed');
  expect((await t.request(`/v1/records/${child}`, { key: keys.reader })).status).toBe(200);
  const current = await preview();
  expect(current.body.records).toEqual([{ object: 'person', count: 1 }]);
  expect((await confirm(current.body)).body.deletedRecordIds.toSorted()).toEqual(
    [id, child].sort(),
  );
});

it('includes the rest of an event thread in the reviewed deletion set', async () => {
  const event = async (title: string) => {
    const result = await t.request('/v1/events', {
      key: keys.agent,
      body: {
        type: 'conversation',
        channel: 'gmail',
        title,
        occurredAt: new Date().toISOString(),
      },
    });
    expect(result.status).toBe(201);
    return result.body.id as string;
  };
  const first = await event('First message');
  const second = await event('Second message');
  const thread = randomUUID();
  await db.owner`insert into event_bodies(event_id,workspace_id,thread_id,occurred_at,body,search)
    select id,${workspace},${thread},clock_timestamp(),'Body',to_tsvector('simple','Body') from records where id=any(${[first, second]}::uuid[])`;
  const { preview, confirm } = await reviewDeletion(first);
  const draft = await preview();
  expect(draft.body.records).toEqual([{ object: 'conversation', count: 1 }]);
  const deleted = await confirm(draft.body);
  expect(deleted.body.deletedRecordIds.toSorted()).toEqual([first, second].sort());
});

describe('deletion requests', () => {
  const browser = async (key: string) => {
    const session = await t.request('/auth/session', {
      headers: { 'X-Retainer-Client': 'web' },
      body: { key },
    });
    const cookie = session.headers.get('set-cookie')?.split(';')[0] ?? '';
    return (path: string, body: unknown = {}) =>
      t.request(path, { headers: { 'X-Retainer-Client': 'web', cookie }, body });
  };
  const file = (recordIds: string[], key = keys.agent) =>
    t.request('/v1/deletion-requests', { key, body: { recordIds, reason: 'Test data' } });
  const read = async (id: string) =>
    (await t.request(`/v1/deletion-requests/${id}`, { key: keys.reader })).body;
  const queued = async () =>
    (
      (await t.request('/v1/review', { key: keys.reader })).body.deletionRequests as {
        id: string;
      }[]
    ).map(({ id }) => id);
  const live = async (id: string) =>
    (await t.request(`/v1/records/${id}`, { key: keys.reader })).status === 200;

  it('waits in the review inbox until a person approves the whole request', async () => {
    const acme = await create('company', { name: 'Request Acme' });
    const dana = await create('person', { name: 'Dana', employer: acme });
    const solo = await create('company', { name: 'Request Solo' });
    // Dana is requested and also goes with Acme: the overlap is deleted once.
    const filed = await file([acme, dana, solo]);
    expect(filed.status).toBe(201);
    expect(filed.body).toMatchObject({
      status: 'pending',
      reason: 'Test data',
      requestedBy: { type: 'agent', id: 'inbox' },
      related: [],
      changed: false,
      reviewPath: `/app/deletion-requests/${workspace}/${filed.body.id}`,
    });
    expect(filed.body.records.map((r: { id: string }) => r.id)).toEqual([acme, dana, solo]);
    expect(await queued()).toContain(filed.body.id);
    expect(await live(acme)).toBe(true);

    const approve = `/v1/deletion-requests/${filed.body.id}/approve`;
    const body = { fingerprint: filed.body.fingerprint };
    expect((await t.request(approve, { key: keys.agent, body })).status).toBe(404);
    expect((await t.request(approve, { key: keys.writer, body })).status).toBe(404);
    expect((await (await browser(keys.reader))(approve, body)).status).toBe(403);
    expect(await live(acme)).toBe(true);

    const decided = await (await browser(keys.writer))(approve, body);
    expect(decided.body).toMatchObject({ id: filed.body.id, status: 'approved' });
    expect(decided.body.deletedRecordIds.toSorted()).toEqual([acme, dana, solo].sort());
    for (const id of [acme, dana, solo]) expect(await live(id)).toBe(false);
    expect(await queued()).not.toContain(filed.body.id);
  });

  it('asks for another look when a record or the affected set changed', async () => {
    const post = await browser(keys.writer);
    const acme = await create('company', { name: 'Changing' });
    const other = await create('company', { name: 'Steady' });
    const filed = (await file([acme, other])).body;
    const approve = (fingerprint: string) =>
      post(`/v1/deletion-requests/${filed.id}/approve`, { fingerprint });

    await create('person', { name: 'Late arrival', employer: acme });
    expect((await approve(filed.fingerprint)).body.error.code).toBe('record_changed');
    const joined = await read(filed.id);
    expect(joined).toMatchObject({ changed: true, related: [{ object: 'person', count: 1 }] });

    const renamed = await t.request(`/v1/records/${other}`, {
      key: keys.writer,
      method: 'PATCH',
      body: { values: { name: 'Steady no more' } },
    });
    expect(renamed.status).toBe(200);
    expect((await approve(joined.fingerprint)).body.error.code).toBe('record_changed');
    expect(await live(acme)).toBe(true);
    expect(await live(other)).toBe(true);

    expect((await approve((await read(filed.id)).fingerprint)).body.deletedRecordIds).toHaveLength(
      3,
    );
  });

  it('asks for another look when only a related record was edited', async () => {
    const post = await browser(keys.writer);
    const acme = await create('company', { name: 'Parent' });
    const dana = await create('person', { name: 'Dana', employer: acme });
    const filed = (await file([acme])).body;
    const edit = await t.request(`/v1/records/${dana}`, {
      key: keys.writer,
      method: 'PATCH',
      body: { values: { name: 'Dana Levi' } },
    });
    expect(edit.status).toBe(200);
    const path = `/v1/deletion-requests/${filed.id}/approve`;
    const stale = await post(path, { fingerprint: filed.fingerprint });
    expect(stale.body.error.code).toBe('record_changed');
    expect(await live(acme)).toBe(true);
    const { fingerprint } = await read(filed.id);
    expect((await post(path, { fingerprint })).body.deletedRecordIds).toHaveLength(2);
  });

  it.each(['event first', 'company first'])(
    'deletes only the reviewed records when a deleted event had moved one away (%s)',
    async (order) => {
      const post = await browser(keys.writer);
      const acme = await create('company', { name: 'Old employer' });
      const beta = await create('company', { name: 'New employer' });
      const dana = await create('person', { name: 'Dana', employer: acme });
      const event = await t.request('/v1/events', {
        key: keys.agent,
        body: {
          type: 'conversation',
          channel: 'gmail',
          title: 'Dana moved',
          occurredAt: new Date().toISOString(),
        },
      });
      const moved = await t.request(`/v1/records/${dana}`, {
        key: keys.agent,
        method: 'PATCH',
        body: { values: { employer: beta }, source: event.body.id },
      });
      expect(moved.body.fields).toEqual({ employer: 'applied' });

      const roots = [event.body.id, acme];
      const filed = (await file(order === 'event first' ? roots : roots.toReversed())).body;
      expect(filed.related).toEqual([]);
      const approved = await post(`/v1/deletion-requests/${filed.id}/approve`, {
        fingerprint: filed.fingerprint,
      });
      expect(approved.body.deletedRecordIds.toSorted()).toEqual(roots.toSorted());
      expect(await live(dana)).toBe(true);
    },
  );

  it('deletes nothing when declined, and takes only one decision', async () => {
    const post = await browser(keys.writer);
    const id = await create('company', { name: 'Declined' });
    const filed = (await file([id])).body;
    expect((await post(`/v1/deletion-requests/${filed.id}/decline`)).body).toEqual({
      id: filed.id,
      status: 'declined',
      deletedRecordIds: [],
    });
    expect(await live(id)).toBe(true);
    const late = await post(`/v1/deletion-requests/${filed.id}/approve`, {
      fingerprint: filed.fingerprint,
    });
    expect(late.body.error.code).toBe('not_pending');

    const raced = (await file([id])).body;
    const results = await Promise.all([
      post(`/v1/deletion-requests/${raced.id}/approve`, { fingerprint: raced.fingerprint }),
      post(`/v1/deletion-requests/${raced.id}/decline`),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await live(id)).toBe((await read(raced.id)).status === 'declined');
  });

  it('never deletes a set the person did not see when a related record arrives meanwhile', async () => {
    const post = await browser(keys.writer);
    for (let i = 0; i < 5; i++) {
      const acme = await create('company', { name: `Raced ${i}` });
      const filed = (await file([acme])).body;
      const [approved, added] = await Promise.all([
        post(`/v1/deletion-requests/${filed.id}/approve`, { fingerprint: filed.fingerprint }),
        t.request('/v1/objects/person/records', {
          key: keys.agent,
          body: { values: { name: 'Racing', employer: acme } },
        }),
      ]);
      if (approved.status === 200) expect(approved.body.deletedRecordIds).toEqual([acme]);
      else expect(approved.body.error.code).toBe('record_changed');
      if (added.status === 201) expect(await live(added.body.id)).toBe(true);
    }
  });

  it('leaves the inbox once its records are gone, and refuses unknown records', async () => {
    const id = await create('company', { name: 'Gone already' });
    const filed = (await file([id])).body;
    await t.request(`/v1/records/${id}`, { key: keys.agent, method: 'DELETE' });
    expect(await queued()).not.toContain(filed.id);
    expect((await file([id])).status).toBe(404);
    expect((await file([await create('company', { name: 'Ours' })], otherKey)).status).toBe(404);
    const foreign = await t.request(`/v1/deletion-requests/${filed.id}`, { key: otherKey });
    expect(foreign.status).toBe(404);
  });
});
