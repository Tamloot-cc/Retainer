import type { AgentChanges, SavedDashboard, SavedItemDeleted, SavedView } from '@retainer/shared';
import { expect, it } from 'vitest';
import { ORIGIN } from '../helpers/accounts.js';
import { authoringHelpers } from '../helpers/automation-authoring.js';
import { useTestDatabase } from '../helpers/db.js';

// An agent saves, edits, deletes and brings back views and dashboards by itself,
// through MCP and the CLI (docs/specs/agent-trust.md 6, 10, 13).

const db = useTestDatabase();
const { fixture, oauth, cliAccess } = authoringHelpers(db);

type Fixture = Awaited<ReturnType<typeof fixture>>;
const program = 'root = Dashboard("Tasks", [])';
const undo = expect.objectContaining({ id: expect.any(String) });

async function agent(f: Fixture, cookie = f.admin.cookie, scope = 'read write') {
  const { client } = await oauth(f, cookie, false, scope);
  return async <T>(name: string, input: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: input });
    const body = result.structuredContent as T & { error?: { code: string; message: string } };
    return { ...body, failed: result.isError === true };
  };
}
const read = async <T>(response: Response | Promise<Response>) =>
  (await (await response).json()) as T;
const views = async (f: Fixture, cookie = f.admin.cookie) =>
  (await read<{ views: SavedView[] }>(f.browser('/v1/objects/task/views', undefined, cookie)))
    .views;

it('saves, edits, deletes and restores a view over MCP with no browser step', async () => {
  const f = await fixture();
  const call = await agent(f);
  const created = await call<SavedView>('save_view', {
    object: 'task',
    name: 'My tasks',
    kind: 'table',
  });
  expect(created).toMatchObject({ failed: false, visibility: 'workspace', undo });
  expect((await views(f, f.named.cookie)).map(({ id }) => id)).toContain(created.id);

  const edited = await call<SavedView>('save_view', {
    id: created.id,
    updatedAt: created.updatedAt,
    name: 'Team tasks',
  });
  expect(edited).toMatchObject({ failed: false, id: created.id, name: 'Team tasks', undo });
  expect(
    await call('save_view', { id: created.id, updatedAt: created.updatedAt, name: 'Late' }),
  ).toMatchObject({ failed: true, error: { code: 'view_changed' } });
  expect(await call('save_view', { id: created.id, name: 'Blind' })).toMatchObject({
    failed: true,
    error: { code: 'invalid_request' },
  });
  // The first change was replaced by the second, so only the second can be undone.
  expect(await call('undo_change', { id: created.undo?.id })).toMatchObject({
    failed: true,
    error: { code: 'nothing_to_undo' },
  });
  expect(await call('undo_change', { id: edited.undo?.id })).toMatchObject({
    failed: false,
    undone: true,
    kind: 'view',
    id: created.id,
  });
  expect((await views(f)).find(({ id }) => id === created.id)?.name).toBe('My tasks');

  const deleted = await call<SavedItemDeleted>('delete_view', { id: created.id });
  expect(deleted).toMatchObject({ failed: false, id: created.id, deleted: true, undo });
  expect((await views(f)).some(({ id }) => id === created.id)).toBe(false);
  // Twice, at the same time: it comes back once.
  const restored = await Promise.all([
    call('undo_change', { id: deleted.undo.id }),
    call('undo_change', { id: deleted.undo.id }),
  ]);
  expect(restored).toEqual([
    expect.objectContaining({ undone: true, failed: false }),
    expect.objectContaining({ undone: true, failed: false }),
  ]);
  expect((await views(f)).find(({ id }) => id === created.id)).toMatchObject({
    name: 'My tasks',
    createdBy: created.createdBy,
  });
});

it('saves, edits, deletes and restores a dashboard over the CLI with no browser step', async () => {
  const f = await fixture();
  const { client } = await cliAccess(f);
  const created = await client.createDashboard({ name: 'Tasks', program, visibility: 'workspace' });
  expect(created).toMatchObject({ visibility: 'workspace', undo });
  const edited = await client.updateDashboard(created.id, {
    name: 'All tasks',
    expectedUpdatedAt: created.updatedAt,
  });
  expect(await client.undo(edited.undo?.id ?? '')).toMatchObject({
    undone: true,
    kind: 'dashboard',
  });
  expect(await client.dashboard(created.id)).toMatchObject({ name: 'Tasks' });
  const deleted = await client.deleteDashboard(created.id);
  await expect(client.dashboard(created.id)).rejects.toMatchObject({ status: 404 });
  expect(await client.undo(deleted.undo.id)).toMatchObject({ undone: true, id: created.id });
  expect(await client.dashboard(created.id)).toMatchObject({ name: 'Tasks', program });
  // Undoing what created it removes it.
  const other = await client.createDashboard({ name: 'Extra', program, visibility: 'workspace' });
  await client.undo(other.undo?.id ?? '');
  await expect(client.dashboard(other.id)).rejects.toMatchObject({ status: 404 });
});

it('gives a private item to the person, and nobody else can see or restore it', async () => {
  const f = await fixture();
  const call = await agent(f);
  const { client } = await cliAccess(f);
  const view = await call<SavedView>('save_view', {
    object: 'task',
    name: 'Only mine',
    kind: 'table',
    visibility: 'private',
  });
  expect(view.createdBy).toMatchObject({ type: 'user', id: f.admin.userId, via: 'Claude' });
  const dashboard = await client.createDashboard({ name: 'Mine', program, visibility: 'private' });
  expect((await views(f)).some(({ id }) => id === view.id)).toBe(true);
  expect((await f.browser(`/v1/dashboards/${dashboard.id}`)).status).toBe(200);

  const other = await agent(f, f.named.cookie);
  expect((await views(f, f.named.cookie)).some(({ id }) => id === view.id)).toBe(false);
  expect(await other('delete_view', { id: view.id })).toMatchObject({ failed: true });
  expect(await other('delete_dashboard', { id: dashboard.id })).toMatchObject({ failed: true });
  const gone = await call<SavedItemDeleted>('delete_view', { id: view.id });
  expect(await other('undo_change', { id: gone.undo.id })).toMatchObject({ failed: true });
  // The person's own other agent works on the same item.
  expect(await client.undo(gone.undo.id)).toMatchObject({ undone: true, id: view.id });
});

it('never undoes over a newer change, even one saved at the same moment', async () => {
  const f = await fixture();
  const call = await agent(f);
  const { client } = await cliAccess(f);
  for (let round = 0; round < 4; round++) {
    const created = await call<SavedDashboard>('save_dashboard', { name: 'Before', program });
    const edited = await call<SavedDashboard>('save_dashboard', {
      id: created.id,
      updatedAt: created.updatedAt,
      name: 'Agent',
    });
    const [undone, saved] = await Promise.allSettled([
      call<{ failed: boolean }>('undo_change', { id: edited.undo?.id }),
      client.updateDashboard(created.id, {
        name: 'Person',
        expectedUpdatedAt: edited.updatedAt,
      }),
    ]);
    const undoWon = undone.status === 'fulfilled' && !undone.value.failed;
    expect(undoWon).toBe(saved.status === 'rejected');
    expect(await client.dashboard(created.id)).toMatchObject({
      name: undoWon ? 'Before' : 'Person',
    });
  }
});

it('lists what agents changed on Home, for the person they work for', async () => {
  const f = await fixture();
  const call = await agent(f);
  const view = await call<SavedView>('save_view', { object: 'task', name: 'Mine', kind: 'table' });
  const board = await call<SavedDashboard>('save_dashboard', { name: 'Board', program });
  const { changes } = await call<AgentChanges>('list_agent_changes');
  expect(changes).toMatchObject([
    {
      kind: 'dashboard',
      title: 'Board',
      agent: 'Claude',
      change: 'created',
      undo: { id: board.undo?.id },
      path: `/app/w/${f.workspace.slug}/dashboards/${board.id}`,
    },
    { kind: 'view', title: 'Mine', change: 'created', undo: { id: view.undo?.id }, path: null },
  ]);
  const theirs = await read<AgentChanges>(
    f.browser('/v1/automations/agent-changes', undefined, f.named.cookie),
  );
  expect(theirs.changes).toEqual([]);
  const edited = await call<SavedDashboard>('save_dashboard', {
    id: board.id,
    name: 'Renamed',
    updatedAt: board.updatedAt,
  });
  await call('undo_change', { id: edited.undo?.id });
  // Undoing an edit leaves the dashboard, and its link.
  expect((await call<AgentChanges>('list_agent_changes')).changes[0]).toMatchObject({
    change: 'edited',
    undone: true,
    path: `/app/w/${f.workspace.slug}/dashboards/${board.id}`,
  });
  const other = await call<SavedDashboard>('save_dashboard', { name: 'Other', program });
  await call('undo_change', { id: other.undo?.id });
  expect((await call<AgentChanges>('list_agent_changes')).changes[0]).toMatchObject({
    undone: true,
    undo: null,
    path: null,
  });
});

it('refuses a viewer’s agent, and an undo older than 30 days', async () => {
  const f = await fixture();
  const call = await agent(f);
  const view = await call<SavedView>('save_view', {
    object: 'task',
    name: 'Shared',
    kind: 'table',
  });
  await db.owner`update workspace_members set role='viewer'
    where workspace_id=${f.workspace.id} and user_id=${f.named.userId}`;
  const viewer = await agent(f, f.named.cookie, 'read');
  for (const [name, input] of [
    ['save_view', { object: 'task', name: 'No', kind: 'table' }],
    ['delete_view', { id: view.id }],
    ['save_dashboard', { name: 'No', program }],
    ['undo_change', { id: view.undo?.id }],
  ] as const)
    expect(await viewer(name, input), name).toMatchObject({ failed: true });
  const cli = await cliAccess(f, false, f.named.cookie);
  await expect(cli.client.deleteView(view.id)).rejects.toMatchObject({ status: 403 });

  await db.owner`update saved_item_undos set created_at=now()-interval '31 days' where item_id=${view.id}`;
  expect(await call('undo_change', { id: view.undo?.id })).toMatchObject({
    failed: true,
    error: { code: 'nothing_to_undo' },
  });
});

it('says why a view can’t return after its object was removed, and drops a deleted chat link', async () => {
  const f = await fixture();
  const call = await agent(f);
  const view = await call<SavedView>('save_view', { object: 'task', name: 'Late', kind: 'table' });
  const gone = await call<SavedItemDeleted>('delete_view', { id: view.id });
  const { change } = await read<{ change: { id: string } }>(
    f.browser('/v1/schema/changes', { operations: [{ op: 'delete_object', object: 'task' }] }),
  );
  await f.browser(`/v1/schema/changes/${change.id}/approve`, {});
  expect(await call('undo_change', { id: gone.undo.id })).toMatchObject({
    failed: true,
    error: { code: 'object_removed' },
  });
  expect(await db.owner`select undone_at from saved_item_undos where id=${gone.undo.id}`).toEqual([
    { undone_at: null },
  ]);

  const chat = await read<{ id: string }>(f.browser('/v1/agent/chats', { client: 'web' }));
  const saved = await read<SavedDashboard>(
    f.browser('/v1/dashboards', { name: 'From chat', program, chatId: chat.id }),
  );
  const del = (path: string) =>
    f.app.api.request(`${ORIGIN}${path}`, {
      method: 'DELETE',
      headers: {
        cookie: f.admin.cookie,
        origin: ORIGIN,
        'x-retainer-client': 'web',
        'x-retainer-workspace': f.workspace.id,
      },
    });
  const deleted = await read<SavedItemDeleted>(del(`/v1/dashboards/${saved.id}`));
  expect((await del(`/v1/agent/chats/${chat.id}`)).status).toBeLessThan(300);
  const back = await f.browser(`/v1/undo/${deleted.undo.id}`, {});
  expect(back.status, await back.clone().text()).toBe(200);
  expect(await read<SavedDashboard>(f.browser(`/v1/dashboards/${saved.id}`))).toMatchObject({
    id: saved.id,
    visibility: 'private',
    chatId: null,
  });
});

it('keeps an undo when a person keeps a prepared draft', async () => {
  const f = await fixture();
  const call = await agent(f);
  const saved = await call<SavedDashboard>('save_dashboard', { name: 'Tasks', program });
  const draft = await call<{ draftId: string }>('prepare_build', {
    feature: 'dashboard',
    definition: { name: 'Tasks, broken', program },
    target: { id: saved.id, expectedUpdatedAt: saved.updatedAt },
  });
  const receipt = await read<{ savedId: string; undo: { id: string } }>(
    f.browser(`/v1/builds/${draft.draftId}/keep`, { action: 'update' }),
  );
  expect(receipt).toMatchObject({ savedId: saved.id, undo: { id: expect.any(String) } });
  await call('undo_change', { id: receipt.undo.id });
  expect(await call('get_dashboard', { id: saved.id })).toMatchObject({ name: 'Tasks' });
});

it('takes the updatedAt of a view in any valid form', async () => {
  const f = await fixture();
  const call = await agent(f);
  const view = await call<SavedView>('save_view', { object: 'task', name: 'Late', kind: 'table' });
  expect(
    await call('save_view', {
      id: view.id,
      name: 'Overdue',
      updatedAt: view.updatedAt.replace('Z', '+00:00'),
    }),
  ).toMatchObject({ name: 'Overdue' });
});

it('undoes a dashboard edit while its chat is deleted', async () => {
  const f = await fixture();
  const chat = await read<{ id: string }>(f.browser('/v1/agent/chats', { client: 'web' }));
  const saved = await read<SavedDashboard>(
    f.browser('/v1/dashboards', { name: 'From chat', program, chatId: chat.id }),
  );
  const edited = await read<SavedDashboard>(
    f.app.api.request(`${ORIGIN}/v1/dashboards/${saved.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: f.admin.cookie,
        origin: ORIGIN,
        'x-retainer-client': 'web',
        'x-retainer-workspace': f.workspace.id,
      },
      body: JSON.stringify({ name: 'Renamed', expectedUpdatedAt: saved.updatedAt }),
    }),
  );
  const undo = await db.owner.begin(async (tx) => {
    // Chat deletion holds the chat, then clears the dashboard's link.
    await tx`select id from agent_sessions where id=${chat.id} for update`;
    const undoing = f.browser(`/v1/undo/${edited.undo?.id}`, {});
    await expect
      .poll(async () => {
        const [row] = await db.owner<{ waiting: number }[]>`select count(*)::int as waiting
          from pg_stat_activity where datname=current_database() and wait_event_type='Lock'`;
        return row?.waiting;
      })
      .toBe(1);
    await tx`update dashboards set chat_id=null, updated_at=updated_at where id=${saved.id}`;
    return { undoing };
  });
  expect((await undo.undoing).status).toBe(200);
});
