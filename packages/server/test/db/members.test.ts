import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Caller } from '../../src/caller.js';
import { RUNTIME_ROLE, type Sql } from '../../src/db/client.js';
import { inWorkspace } from '../../src/db/tx.js';
import { logEventFor } from '../../src/memory/service.js';
import { aggregateInputSchema } from '../../src/records/aggregate.js';
import {
  currentMembers,
  listMembers,
  memberAssignments,
  memberReferences,
} from '../../src/records/members.js';
import { queryInputSchema } from '../../src/records/query.js';
import {
  aggregate,
  createRecord,
  findRecords,
  mergeRecord,
  patchRecord,
  readRecord,
} from '../../src/records/service.js';
import { getSchema } from '../../src/schema/compiled.js';
import { runSchemaChange, SYSTEM_ACTOR } from '../../src/schema-engine/engine.js';
import { endLostMemberships } from '../../src/workspaces/leaving.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { useTestDatabase } from '../helpers/db.js';
import {
  addMember,
  agentCaller,
  personalKey,
  type TestMember,
  workspaceWithMembers,
} from '../helpers/members.js';

const db = useTestDatabase();
let app: Sql;
let ws: string;
let boss: TestMember;
let dana: TestMember;
let omer: TestMember;
let asDana: Caller;
let asOmer: Caller;
let bot: Caller;

async function remove(member: TestMember, workspaceId = ws) {
  await db.owner.begin(async (tx) => {
    await tx`delete from workspace_members where user_id = ${member.id} and workspace_id = ${workspaceId}`;
    await tx`update organization_members set role = 'member' where user_id = ${member.id}`;
    await endLostMemberships(tx as never, [{ workspaceId, userId: member.id }]);
  });
}
const task = (caller: Caller, values: Record<string, unknown>) =>
  createRecord(app, caller, 'task', { title: 'Call', ...values });
const patch = (caller: Caller, id: string, values: Record<string, unknown>) =>
  patchRecord(app, caller, id, { values });
const query = async (caller: Caller, filter: Record<string, unknown>) =>
  (await findRecords(app, caller, 'task', queryInputSchema.parse({ filter }))).records.map(
    (r) => r.id,
  );
const groups = async (caller: Caller, view = false, filter?: Record<string, unknown>) => {
  const { aggregateWithView } = await import('../../src/views/read.js');
  const input = { ...aggregateInputSchema.parse({ groupBy: 'assignee', filter }) };
  return view
    ? aggregateWithView(app, caller, 'task', { ...input, viewGroups: {} })
    : aggregate(app, caller, 'task', input);
};

beforeAll(async () => {
  app = db.connect({ role: RUNTIME_ROLE });
  ({ workspaceId: ws, boss } = await workspaceWithMembers(db.owner, { name: 'Members' }));
  dana = await addMember(db.owner, ws, 'Dana Levi');
  omer = await addMember(db.owner, ws, 'Omer Katz', 'viewer');
  asDana = await personalKey(db.owner, ws, dana);
  asOmer = await personalKey(db.owner, ws, omer);
  bot = agentCaller(ws);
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
});

describe('members and names', () => {
  it('returns workspace members and organization managers, never another workspace', async () => {
    const other = await workspaceWithMembers(db.owner, { name: 'Other' });
    const stranger = await addMember(db.owner, other.workspaceId, 'Stranger');
    const members = await inWorkspace(app, ws, currentMembers);
    expect(members.map((m) => [m.user_id, m.role])).toEqual([
      [boss.id, 'admin'],
      [dana.id, 'editor'],
      [omer.id, 'viewer'],
    ]);
    expect(members.map((m) => m.user_id)).not.toContain(stranger.id);
    expect(await app`select * from retainer_workspace_members()`).toHaveLength(0);
  });

  it('keeps a name after leaving, and makes assignments current again on return', async () => {
    const noa = await addMember(db.owner, ws, 'Noa Bar');
    const { id } = await task(bot, { assignee: noa.id });
    await remove(noa);
    const names = () => inWorkspace(app, ws, (tx) => memberReferences(tx, [noa.id]));
    expect((await names())[noa.id]).toEqual({ id: noa.id, name: 'Noa Bar', status: 'left' });
    const former = await inWorkspace(app, ws, async (tx) =>
      listMembers(tx, await getSchema(tx, ws), { former: true }),
    );
    expect(former.members).toEqual([{ id: noa.id, name: 'Noa Bar', status: 'left' }]);
    expect(
      await inWorkspace(app, ws, async (tx) =>
        memberAssignments(tx, await getSchema(tx, ws), noa.id),
      ),
    ).toEqual([{ object: 'task', field: 'assignee', count: 1 }]);

    // Reads, unchanged saves and filters still work; a new assignment does not.
    expect((await patch(bot, id, { title: 'Same', assignee: noa.id })).fields.assignee).toBe(
      'applied',
    );
    expect(await query(bot, { assignee: noa.id })).toEqual([id]);
    await expect(task(bot, { assignee: noa.id })).rejects.toMatchObject({
      details: {
        errors: [{ field: 'assignee', message: 'Noa Bar no longer has access to this workspace' }],
      },
    });

    await db.owner`insert into workspace_members (organization_id, workspace_id, user_id, role)
      select organization_id, id, ${noa.id}, 'editor' from workspaces where id = ${ws}`;
    await db.owner`update users set name = 'Noa Bar-On' where id = ${noa.id}`;
    expect((await names())[noa.id]).toMatchObject({ name: 'Noa Bar-On', status: 'active' });
    await patch(bot, id, { assignee: null });
    await remove(noa);
  });

  it('keeps a disabled member on records and refuses to assign them', async () => {
    const gil = await addMember(db.owner, ws, 'Gil Off');
    const { id } = await task(bot, { assignee: gil.id });
    await db.owner`update users set disabled_at = now() where id = ${gil.id}`;
    const refs = await inWorkspace(app, ws, (tx) => memberReferences(tx, [gil.id]));
    expect(refs[gil.id]).toMatchObject({ name: 'Gil Off', status: 'disabled' });
    await expect(task(bot, { assignee: gil.email })).rejects.toMatchObject({
      code: 'invalid_values',
    });
    await patch(bot, id, { assignee: null });
    await remove(gil);
  });
});

describe('writing', () => {
  it('stores the same ID for an ID, an email in any case and me', async () => {
    for (const assignee of [dana.id, dana.id.toUpperCase(), ` ${dana.email.toUpperCase()}`, 'me']) {
      const { record } = await task(asDana, { assignee });
      expect(record.fields.assignee).toBe(dana.id);
      await patch(asDana, record.id, { assignee: null });
    }
  });

  it('refuses names and outsiders with the members to choose from, and me without a person', async () => {
    for (const assignee of ['Dana', 'invited@example.com', randomUUID()]) {
      await expect(task(bot, { assignee })).rejects.toMatchObject({
        code: 'invalid_values',
        details: {
          errors: [
            {
              field: 'assignee',
              message: expect.stringContaining('is not a member of this workspace'),
              allowed: expect.arrayContaining([
                { id: dana.id, name: dana.name, email: dana.email },
              ]),
            },
          ],
        },
      });
    }
    await expect(task(bot, { assignee: 'me' })).rejects.toMatchObject({
      details: {
        errors: [{ message: expect.stringContaining('does not work for a person') }],
      },
    });
  });

  it("applies an agent's reassignment over a person's choice, and lets them change it back", async () => {
    const { id } = await task(asDana, { assignee: dana.id });
    const moved = await patch(bot, id, { assignee: omer.id });
    expect(moved.fields).toEqual({ assignee: 'applied' });
    expect(moved.record.fields.assignee).toBe(omer.id);
    // Another field still waits, so the exception is only for members.
    await patch(asDana, id, { title: 'Mine' });
    expect((await patch(bot, id, { title: 'Bot' })).fields.title).toBe('pending_review');
    expect((await patch(asDana, id, { assignee: dana.id })).record.fields.assignee).toBe(dana.id);
  });

  it('supersedes a write that cites an event older than the assignment', async () => {
    const event = await logEventFor(app, bot, {
      type: 'conversation',
      channel: 'api',
      occurredAt: '2025-01-01T10:00:00Z',
      summary: 'old',
      fields: {},
      participants: [],
      about: [],
    });
    const { id } = await task(asDana, { assignee: dana.id });
    const old = await patchRecord(app, bot, id, {
      values: { assignee: omer.id },
      source: event.id,
    });
    expect(old.fields.assignee).toBe('superseded');
    expect(old.record.fields.assignee).toBe(dana.id);
  });

  it('ends an assignment racing a removal as refused or as a named former member', async () => {
    for (let round = 0; round < 5; round++) {
      const temp = await addMember(db.owner, ws, `Temp ${round}`);
      const { id } = await task(bot, {});
      const [write] = await Promise.allSettled([
        patch(bot, id, { assignee: temp.id }),
        remove(temp),
      ]);
      const { fields } = await readRecord(app, bot, id);
      if (write.status === 'rejected') expect(fields.assignee ?? null).toBeNull();
      else expect(fields.assignee).toBe(temp.id);
      const refs = await inWorkspace(app, ws, (tx) => memberReferences(tx, [temp.id]));
      expect(refs[temp.id]).toEqual({ id: temp.id, name: temp.name, status: 'left' });
      await patch(bot, id, { assignee: null });
    }
  });
});

describe('several members', () => {
  it('normalizes the set, clears with [] and refuses null', async () => {
    const { record } = await task(asDana, { reviewers: [omer.id, dana.email, 'me', dana.id] });
    expect(record.fields.reviewers).toEqual([dana.id, omer.id].sort());
    expect((await patch(bot, record.id, { reviewers: [] })).record.fields.reviewers).toEqual([]);
    expect((await task(bot, {})).record.fields.reviewers).toEqual([]);
    await expect(patch(bot, record.id, { reviewers: null })).rejects.toMatchObject({
      code: 'invalid_values',
    });
  });

  it('counts [] as no value when a set becomes required, but not for options or JSON', async () => {
    const change = (operations: unknown[]) =>
      inWorkspace(db.owner, ws, (tx) =>
        runSchemaChange(tx, {
          workspaceId: ws,
          actor: SYSTEM_ACTOR,
          scopes: [],
          trusted: true,
          operations: operations as never,
        }),
      );
    await change([
      {
        op: 'create_object',
        object: {
          nameSingular: 'room',
          namePlural: 'rooms',
          labelSingular: 'Room',
          labelPlural: 'Rooms',
          labelField: 'title',
          fields: [
            { name: 'title', label: 'Title', type: 'text' },
            { name: 'people', label: 'People', type: 'member', settings: { multiple: true } },
            { name: 'layout', label: 'Layout', type: 'json' },
            {
              name: 'tags',
              label: 'Tags',
              type: 'multi_select',
              settings: { options: [{ value: 'big', label: 'Big' }] },
            },
          ],
        },
      },
    ]);
    await createRecord(app, asDana, 'room', { title: 'One', people: [], layout: [], tags: [] });
    const required = (name: string) =>
      change([{ op: 'update_field', object: 'room', field: name, isNullable: false }]);
    expect(await required('people')).toMatchObject({
      status: 'failed',
      change: { error: expect.stringContaining('room.people: records have no value') },
    });
    expect(await required('layout')).toMatchObject({ status: 'applied' });
    expect(await required('tags')).toMatchObject({ status: 'applied' });
  });

  it('filters by any, all and empty, and refuses grouping', async () => {
    const both = await task(bot, { title: 'both', reviewers: [dana.id, omer.id] });
    const one = await task(bot, { title: 'one', reviewers: [omer.id] });
    const none = await task(bot, { title: 'none' });
    expect((await query(asDana, { reviewers: { containsAny: ['me'] } })).sort()).toEqual([both.id]);
    expect((await query(bot, { reviewers: { containsAny: [dana.id, omer.id] } })).sort()).toEqual(
      [both.id, one.id].sort(),
    );
    expect(await query(bot, { reviewers: { containsAll: [dana.email, omer.id] } })).toEqual([
      both.id,
    ]);
    const empty = await query(bot, { reviewers: { isEmpty: true } });
    expect(empty).toContain(none.id);
    expect(empty).not.toContain(one.id);
    await expect(
      aggregate(app, bot, 'task', aggregateInputSchema.parse({ groupBy: 'reviewers' })),
    ).rejects.toThrow('holds several members');
  });

  it('leaves one complete set after two concurrent replacements', async () => {
    const { id } = await task(bot, {});
    const sets = [[dana.id], [boss.id, omer.id].sort()];
    await Promise.all(sets.map((reviewers) => patch(bot, id, { reviewers })));
    expect(sets).toContainEqual((await readRecord(app, bot, id)).fields.reviewers);
  });

  it("keeps one record's whole set on a merge", async () => {
    const a = await task(bot, { reviewers: [dana.id] });
    const b = await task(bot, { reviewers: [boss.id, omer.id] });
    const { record } = await mergeRecord(app, asDana, a.id, { recordId: b.id });
    expect(record.fields.reviewers).toEqual([boss.id, omer.id].sort());
  });

  it('lets a merge keep someone without access whom either record held', async () => {
    const gone = await addMember(db.owner, ws, 'Gone Soon');
    const pairs = [];
    for (const keep of ['survivor', 'merged'] as const) {
      const held = { assignee: gone.id, reviewers: [gone.id, dana.id] };
      const now = { assignee: omer.id, reviewers: [omer.id] };
      // The other record's claim is newer, so it wins unless the merge says otherwise.
      const [a, b] =
        keep === 'survivor'
          ? [await task(bot, held), await task(bot, now)]
          : [await task(bot, now), await task(bot, held)];
      pairs.push({ a: a.id, b: b.id, held });
    }
    const outsider = await task(bot, { assignee: dana.id });
    const other = await task(bot, { assignee: dana.id });
    await remove(gone);
    for (const { a, b, held } of pairs) {
      const { record } = await mergeRecord(app, asDana, a, { recordId: b, values: held });
      expect(record.fields.assignee).toBe(gone.id);
      expect(record.fields.reviewers).toEqual([gone.id, dana.id].sort());
      // Boards below list everyone who still holds a task.
      await patch(asDana, a, { assignee: null });
    }
    await expect(
      mergeRecord(app, asDana, outsider.id, {
        recordId: other.id,
        values: { assignee: gone.id },
      }),
    ).rejects.toMatchObject({ code: 'invalid_values' });
  });
});

describe('me, filters and groups', () => {
  it('shows each person their own records, and refuses a credential with no person', async () => {
    const mine = await task(bot, { title: 'mine', assignee: dana.id });
    const theirs = await task(bot, { title: 'theirs', assignee: omer.id });
    expect(await query(asDana, { assignee: 'me' })).toContain(mine.id);
    expect(await query(asDana, { assignee: 'me' })).not.toContain(theirs.id);
    expect(await query(asOmer, { or: [{ assignee: { in: ['me'] } }] })).toContain(theirs.id);
    expect(await query(bot, { assignee: dana.email })).toContain(mine.id);
    await expect(query(bot, { assignee: 'me' })).rejects.toMatchObject({
      status: 422,
      code: 'no_person',
    });
    await expect(query(bot, { assignee: 'Dana' })).rejects.toMatchObject({
      code: 'invalid_filter',
    });
  });

  it('includes unassigned records in neq', async () => {
    const free = await task(bot, { title: 'free' });
    const cleared = await task(bot, { title: 'cleared', assignee: null });
    const hits = await query(bot, { assignee: { neq: dana.id } });
    expect(hits).toEqual(expect.arrayContaining([free.id, cleared.id]));
  });

  it('groups current members by name, former ones who hold records, then no one', async () => {
    const zed = await addMember(db.owner, ws, 'Aaa Former');
    const held = await task(bot, { title: 'held', assignee: zed.id });
    await remove(zed);
    const view = await groups(bot, true);
    expect(view.groups?.map((g) => [g.label, g.memberStatus])).toEqual([
      ['Boss Owner', 'active'],
      ['Dana Levi', 'active'],
      ['Omer Katz', 'active'],
      ['Aaa Former', 'left'],
      ['No one', undefined],
    ]);
    expect(view.groups?.[0]).toMatchObject({
      value: boss.id,
      total: 0,
      match: { field: 'assignee', values: [boss.id] },
    });
    const plain = await groups(bot);
    expect(plain.groups?.map((g) => g.label)).not.toContain('Boss Owner');
    await patch(bot, held.id, { assignee: null });
    expect((await groups(bot, true)).groups?.map((g) => g.label)).not.toContain('Aaa Former');
  });
});

describe('without accounts', () => {
  it('refuses a member field and gives templates text assignees', async () => {
    const { id } = await createWorkspace(db.owner, { name: 'Keys only', template: 'clinic' });
    await inWorkspace(app, id, async (tx) => {
      const schema = await getSchema(tx, id);
      expect(schema.objectsByName.get('task')?.fieldsByName.get('assignee')?.type).toBe('text');
      expect(schema.objectsByName.get('appointment')?.fieldsByName.has('practitioner')).toBe(false);
      expect(schema.objectsByName.get('appointment')?.state.calendar).toBeDefined();
      expect(schema.objectsByName.get('appointment')?.state.calendar?.blocks).toBeUndefined();
      await expect(
        runSchemaChange(tx, {
          workspaceId: id,
          actor: SYSTEM_ACTOR,
          scopes: [],
          trusted: true,
          operations: [
            {
              op: 'update_object',
              object: 'task',
              calendar: { start: 'dueDate', blocks: { member: 'me' } },
            },
          ],
        }),
      ).rejects.toMatchObject({ code: 'members_unavailable' });

      await expect(
        runSchemaChange(tx, {
          workspaceId: id,
          actor: SYSTEM_ACTOR,
          scopes: [],
          trusted: true,
          operations: [
            {
              op: 'create_field',
              object: 'task',
              field: { name: 'owner', label: 'Owner', type: 'member' },
            },
          ],
        }),
      ).rejects.toMatchObject({ code: 'members_unavailable' });
    });
    const clinic = await workspaceWithMembers(db.owner, { name: 'Clinic', template: 'clinic' });
    await inWorkspace(app, clinic.workspaceId, async (tx) => {
      const schema = await getSchema(tx, clinic.workspaceId);
      expect(schema.objectsByName.get('appointment')?.fieldsByName.get('practitioner')?.type).toBe(
        'member',
      );
      const appointment = schema.objectsByName.get('appointment');
      expect(appointment?.state.calendar?.blocks).toEqual({
        field: appointment?.fieldsByName.get('practitioner')?.universalId,
      });
    });
  });
});
