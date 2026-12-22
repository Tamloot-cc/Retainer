import type {
  AssignedList,
  MemberAssignments,
  MemberPage,
  RecordActivityPage,
  SchemaDescription,
  TimelinePage,
} from '@retainer/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApiKey } from '../../src/auth/keys.js';
import { seesMemberEmails } from '../../src/caller.js';
import { inWorkspace } from '../../src/db/tx.js';
import { listMembers } from '../../src/records/members.js';
import { getSchema } from '../../src/schema/compiled.js';
import { runSchemaChange, SYSTEM_ACTOR } from '../../src/schema-engine/engine.js';
import { endLostMemberships } from '../../src/workspaces/leaving.js';
import { type McpTestClient, startTestApp, type TestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { addMember, type TestMember, workspaceWithMembers } from '../helpers/members.js';

const db = useTestDatabase();
let t: TestApp;
let ws: string;
let boss: TestMember;
let dana: TestMember;
let omer: TestMember;
/** Browser-like keys, a key of an agent that works for Dana, and one that works for nobody. */
let asBoss: string;
let asDana: string;
let danasAgent: string;
let bot: string;
let mcp: McpTestClient;

const ALL = ['read', 'write', 'schema:write', 'admin'] as const;
const personal = async (member: TestMember, agent = false) =>
  (
    await createApiKey(db.owner, {
      workspace: ws,
      name: 'key',
      actor: agent
        ? { type: 'agent', id: `for-${member.id}` }
        : { type: 'user', id: member.id, name: member.name },
      scopes: [...ALL],
      actsForUser: member.id,
    })
  ).key;

async function create(key: string, values: Record<string, unknown>, object = 'task') {
  const res = await t.request(`/v1/objects/${object}/records`, { key, body: { values } });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
async function patch(key: string, id: string, values: Record<string, unknown>) {
  const res = await t.request(`/v1/records/${id}`, { key, method: 'PATCH', body: { values } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}
const assigned = async (key = asDana) =>
  (await t.request<AssignedList>('/v1/assigned', { key })).body;
const newTo = async (id: string, key = asDana) =>
  (await assigned(key)).items.filter((item) => item.record.id === id);

beforeAll(async () => {
  t = startTestApp(db);
  ({ workspaceId: ws, boss } = await workspaceWithMembers(db.owner, { name: 'Reads' }));
  dana = await addMember(db.owner, ws, 'Dana Levi');
  omer = await addMember(db.owner, ws, 'Omer Katz');
  await inWorkspace(db.owner, ws, (tx) =>
    runSchemaChange(tx, {
      workspaceId: ws,
      actor: SYSTEM_ACTOR,
      scopes: [],
      trusted: true,
      operations: [
        {
          op: 'create_field',
          object: 'task',
          field: {
            name: 'reviewers',
            label: 'Reviewers',
            type: 'member',
            settings: { multiple: true },
          },
        },
      ],
    }),
  );
  asBoss = await personal(boss);
  asDana = await personal(dana);
  danasAgent = await personal(dana, true);
  bot = (
    await createApiKey(db.owner, {
      workspace: ws,
      name: 'bot',
      actor: { type: 'agent', id: 'bot' },
      scopes: ['read', 'write'],
    })
  ).key;
  mcp = await t.mcpClient(danasAgent);
});

describe('assigned to you', () => {
  it('lists what a person or an agent assigned, with who and when, newest first', async () => {
    const first = await create(asBoss, { title: 'Call Acme', assignee: dana.id });
    const second = await create(bot, { title: 'Send quote', assignee: dana.email });
    const { items } = await assigned();
    expect(items.slice(0, 2)).toEqual([
      {
        record: { id: second, object: 'task', label: 'Send quote' },
        field: { name: 'assignee', label: 'Assignee' },
        assignedBy: expect.objectContaining({ type: 'agent', id: 'bot' }),
        assignedAt: expect.any(String),
      },
      expect.objectContaining({
        record: { id: first, object: 'task', label: 'Call Acme' },
        assignedBy: expect.objectContaining({ type: 'user', id: boss.id }),
      }),
    ]);
    expect(await newTo(first, asBoss)).toEqual([]);
  });

  it('leaves out what you assigned to yourself, and keeps what your agent assigned', async () => {
    expect(await newTo(await create(asDana, { title: 'Mine', assignee: 'me' }))).toEqual([]);
    expect(await newTo(await create(danasAgent, { title: 'Agent', assignee: 'me' }))).toHaveLength(
      1,
    );
  });

  it('drops a record once you change it, not when your agent or someone else does', async () => {
    const id = await create(asBoss, { title: 'Follow up', assignee: dana.id });
    await patch(danasAgent, id, { status: 'in_progress' });
    await patch(asBoss, id, { title: 'Follow up today' });
    expect(await newTo(id)).toHaveLength(1);
    await patch(asDana, id, { status: 'done' });
    expect(await newTo(id)).toEqual([]);
  });

  it('drops a record that is unassigned, reassigned or deleted, and lists it again when it returns', async () => {
    const id = await create(asBoss, { title: 'Back and forth', assignee: dana.id });
    await patch(asBoss, id, { assignee: omer.id });
    expect(await newTo(id)).toEqual([]);
    await patch(asBoss, id, { assignee: dana.id });
    expect(await newTo(id)).toHaveLength(1);
    await patch(asBoss, id, { assignee: null });
    expect(await newTo(id)).toEqual([]);
    await patch(asBoss, id, { assignee: dana.id });
    expect((await t.request(`/v1/records/${id}`, { key: asBoss, method: 'DELETE' })).status).toBe(
      200,
    );
    expect(await newTo(id)).toEqual([]);
  });

  it('is no news for those already in a set when someone joins it', async () => {
    const id = await create(asBoss, { title: 'Review', reviewers: [dana.id] });
    const [before] = await newTo(id);
    await patch(bot, id, { reviewers: [dana.id, omer.id] });
    expect(await newTo(id)).toEqual([before]);
    expect(await newTo(id, await personal(omer))).toMatchObject([
      { field: { name: 'reviewers' }, assignedBy: { id: 'bot' } },
    ]);
  });

  it('forgets an assignment after 14 days, also when the set grows later', async () => {
    const old = await create(asBoss, { title: 'Old', assignee: dana.id });
    const grown = await create(asBoss, { title: 'Grown', reviewers: [dana.id] });
    await db.owner`
      update field_assertions
      set created_at = created_at - interval '15 days', observed_at = observed_at - interval '15 days'
      where record_id in ${db.owner([old, grown])}`;
    await patch(asBoss, grown, { reviewers: [dana.id, omer.id] });
    expect(await newTo(old)).toEqual([]);
    expect(await newTo(grown)).toEqual([]);
  });

  it('ignores an older claim that arrives late and changes nothing', async () => {
    const id = await create(asBoss, { title: 'Backfilled', reviewers: [dana.id] });
    await db.owner`
      update field_assertions
      set created_at = created_at - interval '15 days', observed_at = observed_at - interval '15 days'
      where record_id = ${id}`;
    await patch(asBoss, id, { reviewers: [dana.id, omer.id] });
    const week = await t.request('/v1/events', {
      key: bot,
      body: {
        type: 'conversation',
        channel: 'api',
        summary: 'Omer takes the reviews',
        occurredAt: new Date(Date.now() - 7 * 86_400_000).toISOString(),
      },
    });
    const late = await t.request(`/v1/records/${id}`, {
      key: bot,
      method: 'PATCH',
      body: { values: { reviewers: [omer.id] }, source: week.body.id },
    });
    expect(late.body.fields, JSON.stringify(late.body)).toEqual({ reviewers: 'superseded' });
    expect(await newTo(id)).toEqual([]);
    // Dropping her for real and adding her back is news.
    await patch(asBoss, id, { reviewers: [omer.id] });
    await patch(asBoss, id, { reviewers: [dana.id, omer.id] });
    expect(await newTo(id)).toHaveLength(1);
  });

  it('gives get_context("me") the same list, and a workspace pack none', async () => {
    const pack = await mcp.call('get_context', { record: 'me', tokenBudget: 16_000 });
    expect(pack.isError).toBe(false);
    expect(pack.body.assigned).toEqual(await assigned(danasAgent));
    expect(pack.body.assigned.items.length).toBeGreaterThan(0);
    expect((await mcp.call('get_context', { record: 'workspace' })).body).not.toHaveProperty(
      'assigned',
    );
  });

  it('refuses a credential that works for nobody, saying what to do', async () => {
    const res = await t.request('/v1/assigned', { key: bot });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({
      code: 'no_person',
      message: expect.stringContaining('filter a member field'),
    });
  });

  it('stops at 50 and says so', async () => {
    const noa = await addMember(db.owner, ws, 'Noa Bar');
    for (let batch = 0; batch < 2; batch++) {
      const res = await t.request('/v1/records/upsert', {
        key: asBoss,
        body: {
          items: Array.from({ length: 26 }, (_, i) => ({
            object: 'task',
            ifMissing: 'create',
            idempotencyKey: `noa-${batch}-${i}`,
            values: { title: `Task ${batch}-${i}`, assignee: noa.id },
          })),
        },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }
    const list = await assigned(await personal(noa));
    expect(list.items).toHaveLength(50);
    expect(list.truncated).toBe(true);
  });
});

describe('names beside IDs', () => {
  let id: string;
  const danaRef = () => ({ id: dana.id, name: 'Dana Levi', status: 'active' });
  const omerRef = () => ({ id: omer.id, name: 'Omer Katz', status: 'active' });
  beforeAll(async () => {
    id = await create(asBoss, { title: 'Named', assignee: dana.id });
    await patch(asBoss, id, { assignee: omer.id });
  });

  it('names members in writes, records and history', async () => {
    const written = await patch(asBoss, id, { title: 'Named task' });
    expect(written.record).toMatchObject({
      fields: { assignee: omer.id },
      members: { [omer.id]: omerRef() },
    });
    const record = await t.request(`/v1/records/${id}?include=memberReferences`, { key: bot });
    expect(record.body.members).toEqual({ [omer.id]: omerRef() });
    const history = await t.request(`/v1/records/${id}/assertions?field=assignee`, { key: bot });
    const claims = history.body.assertions ?? history.body.items;
    const past = claims.find((claim: { value: unknown }) => claim.value === dana.id);
    expect(past.members).toEqual({ [dana.id]: danaRef(), [omer.id]: omerRef() });
  });

  it('names them in the timeline, activity and the workspace feed', async () => {
    const timeline = await t.request<TimelinePage>(
      `/v1/records/${id}/timeline?types=field_change`,
      { key: bot },
    );
    expect(timeline.body.items).toContainEqual(
      expect.objectContaining({ value: dana.id, members: { [dana.id]: danaRef() } }),
    );
    const activity = (text: string) =>
      t.request<RecordActivityPage>(
        `/v1/records/${id}/activity?types=field_change&q=${encodeURIComponent(text)}`,
        { key: bot },
      );
    expect((await activity('dana')).body.items).toMatchObject([
      { field: 'assignee', value: dana.id, members: { [dana.id]: danaRef() } },
    ]);
    expect((await activity(dana.id)).body.items).toEqual([]);
    const feed = await t.request('/v1/feed/query', { key: asBoss, body: {} });
    expect(feed.status, JSON.stringify(feed.body)).toBe(200);
    expect(feed.body.members).toMatchObject({ [omer.id]: omerRef() });
  });

  it('names them for agents without being asked', async () => {
    expect((await mcp.call('get_record', { id })).body.members).toEqual({ [omer.id]: omerRef() });
    const page = await mcp.call('query_records', { object: 'task', filter: { assignee: omer.id } });
    expect(page.body.members[omer.id]).toEqual(omerRef());
    const pack = await mcp.call('get_context', { record: id });
    expect(pack.body.members).toEqual({ [omer.id]: omerRef() });
    const upsert = await mcp.call('upsert_record', {
      object: 'task',
      id,
      values: { assignee: 'me' },
    });
    expect(upsert.body).toMatchObject({
      fields: { assignee: 'applied' },
      record: { members: { [dana.id]: danaRef() } },
    });
  });

  it('names them in the record a merge leaves', async () => {
    const survivor = await create(asBoss, { title: 'Twin', assignee: dana.id });
    const twin = await create(asBoss, { title: 'Twin' });
    for (const merged of [true, false]) {
      const res = await t.request(`/v1/records/${survivor}/merge`, {
        key: asBoss,
        body: { recordId: twin },
      });
      expect(res.body, JSON.stringify(res.body)).toMatchObject({
        merged,
        record: { fields: { assignee: dana.id }, members: { [dana.id]: danaRef() } },
      });
    }
  });

  it('leaves members out of a record that holds none', async () => {
    const plain = await create(asBoss, { title: 'Nobody' });
    expect((await mcp.call('get_record', { id: plain })).body).not.toHaveProperty('members');
  });
});

describe('members', () => {
  it('lists current members with the reader marked, and searches names and emails', async () => {
    const all = await t.request<MemberPage>('/v1/members', { key: danasAgent });
    expect(all.body.members.find((member) => member.id === dana.id)).toEqual({
      id: dana.id,
      name: 'Dana Levi',
      email: dana.email,
      image: null,
      role: 'editor',
      status: 'active',
      you: true,
    });
    expect(all.body.members.filter((member) => member.you)).toHaveLength(1);
    const found = await t.request<MemberPage>(`/v1/members?search=${dana.email.slice(0, 12)}`, {
      key: bot,
    });
    expect(found.body.members.map((member) => member.name)).toEqual(['Dana Levi']);
    expect((await t.request('/v1/members?search=', { key: bot })).status).toBe(200);
    expect((await t.request('/v1/members?former=maybe', { key: bot })).status).toBe(400);
    expect((await t.request('/v1/members?limit=101', { key: bot })).status).toBe(400);
  });

  it('gives an extension no emails', async () => {
    const caller = { workspaceId: ws, actor: { type: 'agent' as const, id: 'x' }, scopes: [] };
    expect(seesMemberEmails(caller)).toBe(true);
    expect(seesMemberEmails({ ...caller, installation: {} as never })).toBe(false);
    expect(seesMemberEmails({ ...caller, run: {} as never })).toBe(false);
    const page = await inWorkspace(t.sql, ws, async (tx) =>
      listMembers(tx, await getSchema(tx, ws), { search: 'dana' }, { emails: false }),
    );
    expect(page.members).toEqual([{ id: dana.id, name: 'Dana Levi', status: 'active' }]);
  });

  it('counts assignments, and lists who left while they still hold records', async () => {
    const gil = await addMember(db.owner, ws, 'Gil Peled');
    await create(asBoss, { title: 'Left behind', assignee: gil.id });
    const counts = await t.request<MemberAssignments>(`/v1/members/${gil.id}/assignments`, {
      key: bot,
    });
    expect(counts.body).toEqual({ assignments: [{ object: 'task', field: 'assignee', count: 1 }] });
    expect((await mcp.call('list_members', { former: true })).body.members).toEqual([]);
    await db.owner.begin(async (tx) => {
      await tx`delete from workspace_members where user_id = ${gil.id}`;
      await endLostMemberships(tx as never, [{ workspaceId: ws, userId: gil.id }]);
    });
    const former = await mcp.call<MemberPage>('list_members', { former: true, object: 'task' });
    expect(former.body.members).toEqual([{ id: gil.id, name: 'Gil Peled', status: 'left' }]);
    expect(
      (await mcp.call<MemberPage>('list_members', { former: true, object: 'person' })).body.members,
    ).toEqual([]);
    const rest = await t.request<MemberPage>('/v1/members?former=true', { key: bot });
    expect(rest.body.members.map((member) => member.id)).toEqual([gil.id]);
  });

  it('describes the members an agent can assign, and finds the rest past 100', async () => {
    const before = await mcp.call<SchemaDescription>('describe_schema');
    expect(before.body.members?.find((member) => member.you)?.id).toBe(dana.id);
    expect(before.body).not.toHaveProperty('membersTruncated');
    expect(before.body.valueFormats.member).toContain('me');

    for (let i = 0; i < 101; i++)
      await addMember(db.owner, ws, `Agent ${String(i).padStart(3, '0')}`);
    await addMember(db.owner, ws, 'Zohar Last');
    const after = await mcp.call<SchemaDescription>('describe_schema');
    expect(after.body.members).toHaveLength(100);
    expect(after.body.membersTruncated).toBe(true);
    const found = await mcp.call<MemberPage>('list_members', { search: 'zohar' });
    expect(found.body).toMatchObject({ members: [{ name: 'Zohar Last' }], nextCursor: null });
    const first = await mcp.call<MemberPage>('list_members', { limit: 100 });
    const second = await mcp.call<MemberPage>('list_members', {
      limit: 100,
      cursor: first.body.nextCursor,
    });
    const ids = [...first.body.members, ...second.body.members].map((member) => member.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(second.body.members.at(-1)?.name).toBe('Zohar Last');
    expect(second.body.nextCursor).toBeNull();
  });

  it('describes no members when no object has a member field', async () => {
    const { keys } = await t.setupWorkspace(
      { name: 'No accounts' },
      { agent: { actor: { type: 'agent', id: 'a' }, scopes: ['read'] } },
    );
    expect((await t.request('/v1/schema', { key: keys.agent })).body).not.toHaveProperty('members');
  });
});
