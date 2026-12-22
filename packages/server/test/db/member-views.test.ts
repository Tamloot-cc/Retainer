import { beforeAll, describe, expect, it } from 'vitest';
import { FeatureBuilds } from '../../src/builds/service.js';
import type { Caller } from '../../src/caller.js';
import { checkDashboard, createDashboard, readDashboard } from '../../src/dashboards/service.js';
import { RUNTIME_ROLE, type Sql } from '../../src/db/client.js';
import { createRecord } from '../../src/records/service.js';
import { aggregateWithView, queryWithView, viewQuerySchema } from '../../src/views/read.js';
import { checkView, createView, listViews, readView, updateView } from '../../src/views/service.js';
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
let dana: TestMember;
let omer: TestMember;
let asDana: Caller;
let asOmer: Caller;
let bot: Caller;

beforeAll(async () => {
  app = db.connect({ role: RUNTIME_ROLE });
  const { workspaceId } = await workspaceWithMembers(db.owner, { name: 'Member views' });
  dana = await addMember(db.owner, workspaceId, 'Dana Levi');
  omer = await addMember(db.owner, workspaceId, 'Omer Katz');
  asDana = await personalKey(db.owner, workspaceId, dana);
  asOmer = await personalKey(db.owner, workspaceId, omer);
  bot = agentCaller(workspaceId);
  for (const [title, assignee] of [
    ['danas', dana.id],
    ['omers', omer.id],
    ['free', null],
  ])
    await createRecord(app, bot, 'task', { title, assignee });
});

const titles = async (caller: Caller, view: string) =>
  (await queryWithView(app, caller, 'task', viewQuerySchema.parse({ view }))).records.map(
    (r) => r.fields.title,
  );

describe('member views', () => {
  it('shows each reader of a shared view their own records', async () => {
    const view = await createView(app, asDana, 'task', {
      name: 'My tasks',
      kind: 'table',
      visibility: 'workspace',
      filter: { assignee: 'me' },
    });
    expect((await readView(app, asOmer, view.id)).filter).toEqual({ assignee: 'me' });
    expect(await titles(asDana, view.id)).toEqual(['danas']);
    expect(await titles(asOmer, view.id)).toEqual(['omers']);
    await expect(titles(bot, view.id)).rejects.toMatchObject({ status: 422, code: 'no_person' });
    await expect(aggregateWithView(app, bot, 'task', { view: view.id })).rejects.toMatchObject({
      code: 'no_person',
    });
  });

  it('lets an agent prepare a view filtered by me, and its person review it', async () => {
    const builds = new FeatureBuilds(app, true);
    const signed = (caller: Caller): Caller => {
      const check = caller.person?.check;
      if (check?.kind !== 'key') throw new Error('expected a personal key');
      return { ...caller, apiKey: { hash: check.hash } };
    };
    const agent = signed(
      await personalKey(db.owner, asDana.workspaceId, dana, { type: 'agent', id: 'helper' }),
    );
    const definition = {
      object: 'task',
      name: 'Mine',
      kind: 'table' as const,
      filter: { assignee: 'me' },
    };
    const prepared = await builds.prepare(agent, 'rest', { feature: 'view', definition });
    expect(prepared).toMatchObject({ ok: true, summary: { count: 1 } });
    if (!prepared.ok) return;
    const review = await builds.review(signed(asDana), prepared.draftId, true);
    expect(review).toMatchObject({
      status: 'pending',
      problems: [],
      view: { count: 1, preview: { filter: { assignee: 'me' } } },
    });
  });

  it('stores an email as an ID, and names it when read', async () => {
    const view = await createView(app, asDana, 'task', {
      name: 'Omer',
      kind: 'table',
      visibility: 'workspace',
      filter: { or: [{ assignee: omer.email.toUpperCase() }] },
    });
    expect(view.filter).toEqual({ or: [{ assignee: omer.id }] });
    const listed = (await listViews(app, bot, 'task')).views.find((v) => v.id === view.id);
    expect(listed?.members).toEqual({
      [omer.id]: { id: omer.id, name: 'Omer Katz', status: 'active' },
    });
    expect(await titles(bot, view.id)).toEqual(['omers']);
    await expect(
      updateView(app, asDana, view.id, { filter: { assignee: 'Omer' } }),
    ).rejects.toMatchObject({ code: 'invalid_filter' });
  });

  it('starts a member board with empty groups hidden, and can show everyone', async () => {
    const view = await createView(app, asDana, 'task', {
      name: 'By assignee',
      kind: 'board',
      visibility: 'workspace',
      groupBy: 'assignee',
    });
    expect(view.hideEmptyGroups).toBe(true);
    const groups = async () => {
      const checked = await checkView(app, asDana, { view: view.id });
      if (!checked.ok) throw new Error(JSON.stringify(checked.problems));
      return checked.groups?.map((g) => g.label);
    };
    expect(await groups()).toEqual(['Dana Levi', 'Omer Katz', 'No one']);
    await updateView(app, asDana, view.id, { hideEmptyGroups: false });
    expect(await groups()).toEqual(['Boss Owner', 'Dana Levi', 'Omer Katz', 'No one']);
    await updateView(app, asDana, view.id, { hiddenGroups: [omer.id] });
    expect(await groups()).toEqual(['Boss Owner', 'Dana Levi', 'No one']);
    const column = await queryWithView(
      app,
      asDana,
      'task',
      viewQuerySchema.parse({
        view: view.id,
        groupMatch: { field: 'assignee', values: [omer.id] },
      }),
    );
    expect(column.records.map((r) => r.fields.title)).toEqual(['omers']);
  });
});

describe('member dashboards', () => {
  const program = (filter: string) =>
    [
      'root = Dashboard("Tasks", [total])',
      `rows = Query("aggregate_records", {object: "task", filter: {assignee: ${JSON.stringify(filter)}}, groupBy: "assignee"}, {total: 0, groups: []})`,
      'total = Metric("Tasks", rows.total)',
    ].join('\n');

  it('keeps me as the word, stores emails as IDs, and refuses names', async () => {
    const mine = await createDashboard(app, asDana, {
      name: 'Mine',
      visibility: 'workspace',
      program: program('me'),
    });
    expect(mine.program).toContain('"me"');
    const omers = await createDashboard(app, asDana, {
      name: 'Omer',
      visibility: 'workspace',
      program: program(omer.email),
    });
    expect(omers.program).toContain(omer.id);
    expect((await readDashboard(app, asDana, omers.id)).program).not.toContain(omer.email);
    expect((await checkDashboard(app, asDana, program('me'))).ok).toBe(true);
    const refused = await checkDashboard(app, asDana, program('Omer'));
    expect(refused.problems[0]?.message).toContain('is not a member of this workspace');
    const nobody = await checkDashboard(app, bot, program('me'));
    expect(nobody.problems[0]?.message).toContain('does not work for a person');
  });
});
