import { expect, it } from 'vitest';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();

it('filters before paging the mixed record feed without putting comments in evidence', async () => {
  const app = startTestApp(db);
  const { keys } = await app.setupWorkspace(
    { name: 'Clinic', template: 'clinic' },
    { me: { actor: { type: 'user', id: 'maya', name: 'Maya' }, scopes: ['admin'] } },
  );
  const key = keys.me;
  const post = async (path: string, body: unknown) => {
    const result = await app.request(`/v1${path}`, { key, body });
    expect(result.status, JSON.stringify(result.body)).toBeLessThan(300);
    return result.body;
  };
  const { id } = await post('/objects/patient/records', {
    values: { name: 'Dana', jobTitle: 'Designer' },
  });
  const url = `/v1/records/${id}`;
  const comment = await post(`/records/${id}/comments`, { body: 'Private pickup details' });
  const at = '2026-01-01T10:00:00Z';
  for (const channel of ['gmail', 'phone']) {
    await post('/events', {
      type: 'conversation',
      channel,
      occurredAt: at,
      title: 'Call',
      summary: 'Review pickup',
      participants: [{ recordId: id }],
      about: [id],
    });
  }
  const meeting = await post('/objects/calendarEntry/upsert', {
    values: { title: 'Pickup appointment', startsAt: at, endsAt: '2026-01-01T10:30:00Z' },
  });
  await post(`/events/${meeting.record.id}/links`, { participants: [{ recordId: id }] });
  const read = async (params: string) => {
    const result = await app.request(`${url}/activity?${params}`, { key });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return result.body;
  };
  const all = await read('');
  expect(all.channels).toEqual(['gmail', 'phone']);
  expect(all.items.map((i: { kind: string }) => i.kind).sort()).toEqual([
    'comment',
    'entry',
    'event',
    'event',
    'field_change',
    'field_change',
  ]);
  const paged = [];
  let cursor = '';
  do {
    const page = await read(`limit=1&cursor=${cursor}`);
    paged.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor && paged.length <= all.items.length);
  expect(paged).toEqual(all.items);
  expect((await read('types=event,entry&q=PICKUP')).items).toHaveLength(3);
  expect((await read('channel=gmail')).items).toMatchObject([{ event: { channel: 'gmail' } }]);
  expect((await read('q=designer')).items).toMatchObject([{ field: 'jobTitle' }]);
  expect((await read('types=field_change&fields=name')).items).toMatchObject([{ field: 'name' }]);
  expect((await read('types=job')).items).toEqual([]);
  expect((await read('q=private')).items).toMatchObject([{ kind: 'comment' }]);
  expect(JSON.stringify((await app.request(`${url}/timeline`, { key })).body)).not.toContain(
    'Private pickup',
  );
  await app.request(`/v1/comments/${comment.id}`, { key, method: 'DELETE' });
  expect((await read('types=comment')).items).toEqual([]);
});

it('searches for option and visible relation labels and the values of composite fields', async () => {
  const app = startTestApp(db);
  const { keys } = await app.setupWorkspace(
    { name: 'Search activity', template: 'starter' },
    { me: { actor: { type: 'user', id: 'maya', name: 'Maya' }, scopes: ['admin'] } },
  );
  const key = keys.me;
  const create = async (object: string, values: Record<string, unknown>) => {
    const result = await app.request(`/v1/objects/${object}/records`, { key, body: { values } });
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    return result.body.id;
  };
  const company = await create('company', { name: 'Globex' });
  const person = await create('person', { name: 'Dana', company, emails: 'example@example.test' });
  const task = await create('task', { title: 'Follow up', status: 'in_progress' });
  const search = async (id: string, q: string) => {
    const result = await app.request(
      `/v1/records/${id}/activity?types=field_change&q=${encodeURIComponent(q)}`,
      { key },
    );
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    return result.body.items;
  };
  expect(await search(task, 'In progress')).toMatchObject([{ field: 'status' }]);
  expect(await search(person, 'Globex')).toMatchObject([{ field: 'company' }]);
  expect(await search(person, 'example@example.test')).toMatchObject([{ field: 'emails' }]);
  expect(await search(person, 'primary')).toEqual([]);
  const deleted = await app.request(`/v1/records/${company}`, { key, method: 'DELETE' });
  expect(deleted.status).toBeLessThan(300);
  expect(await search(person, 'Globex')).toEqual([]);
});
