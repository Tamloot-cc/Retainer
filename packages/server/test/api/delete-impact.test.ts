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
