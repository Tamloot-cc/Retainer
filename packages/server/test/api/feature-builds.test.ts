import { randomUUID } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { EXAMPLE_DASHBOARD } from '@retainer/shared';
import { beforeAll, expect, it } from 'vitest';
import { createApiKey, revokeApiKey } from '../../src/auth/keys.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { RUNTIME_SECRET } from '../helpers/agent.js';
import { callTool, startTestApp, type TestApp } from '../helpers/app.js';
import { holdLock, lockWaiters, useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();
let app: TestApp;
let workspaceId: string;
let keys: Record<'agent' | 'writer' | 'reader' | 'other', string>;

beforeAll(async () => {
  app = startTestApp(db, {
    publicOrigin: 'https://retainer.example',
    agent: {
      runtimeSecret: RUNTIME_SECRET,
      readStoreUrl: db.url,
      upstream: 'http://agent.invalid',
    },
  });
  const workspace = await app.setupWorkspace(
    { name: 'Builds', template: 'sales' },
    {
      agent: { actor: { type: 'agent', id: 'external' }, scopes: ['read'] },
      writer: { actor: { type: 'user', id: 'manager' }, scopes: ['admin'] },
      reader: { actor: { type: 'user', id: 'viewer' }, scopes: ['read'] },
    },
  );
  const other = await app.setupWorkspace(
    { name: 'Another workspace' },
    {
      other: { actor: { type: 'user', id: 'manager' }, scopes: ['admin'] },
    },
  );
  workspaceId = workspace.workspace.id;
  keys = { ...workspace.keys, ...other.keys };
});

async function browser(actor: keyof typeof keys) {
  const login = await app.request('/auth/session', {
    headers: { 'X-Retainer-Client': 'web' },
    body: { key: keys[actor] },
  });
  expect(login.status).toBe(200);
  const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
  const headers = { cookie, 'X-Retainer-Client': 'web', origin: 'https://retainer.example' };
  return {
    review: (id: string) => app.request(`/v1/builds/${id}`, { headers }),
    keep: (id: string, action: string) =>
      app.request(`/v1/builds/${id}/keep`, { headers, body: { action } }),
  };
}

const dashboard = (name: string) => ({
  feature: 'dashboard',
  definition: { name, program: EXAMPLE_DASHBOARD },
});
const view = (name: string) => ({
  feature: 'view',
  definition: { name, object: 'deal', kind: 'table', filter: { stage: 'won' } },
});

it('shares REST preparation and status with browser review and MCP for the preparing actor', async () => {
  const prepared = await app.request('/v1/builds', { key: keys.agent, body: view('REST view') });
  expect(prepared.status).toBe(200);
  const { draftId } = prepared.body;
  expect(prepared.body).toMatchObject({
    ok: true,
    previewUrl: `https://retainer.example/app/builds/${workspaceId}/${draftId}`,
  });
  const status = `/v1/builds/${draftId}/status`;
  expect((await app.request(status, { key: keys.agent })).body).toEqual({ status: 'pending' });
  expect((await app.request(status, { key: keys.writer })).status).toBe(404);
  expect((await app.request(status, { key: keys.other })).status).toBe(404);
  expect((await app.request(`/v1/builds/${draftId}`, { key: keys.agent })).status).toBe(404);
  const reviewer = await browser('writer');
  const kept = await reviewer.keep(draftId, 'save_view');
  expect(kept.status).toBe(200);
  expect((await app.request(status, { key: keys.agent })).body).toMatchObject({
    status: 'kept',
    receipt: { draftId, action: 'save_view' },
  });
  const mcp = await app.mcpClient(keys.agent);
  try {
    expect((await mcp.call('get_build_status', { draftId })).body).toEqual(
      (await app.request(status, { key: keys.agent })).body,
    );
  } finally {
    await mcp.close();
  }
});

async function pinnedChat() {
  const chat = (await app.request('/v1/agent/chats', { key: keys.writer, body: { client: 'web' } }))
    .body;
  const token = (
    await app.request(`/v1/agent/chats/${chat.id}/token`, { key: keys.writer, method: 'POST' })
  ).body;
  const claim = (
    await app.request(`/v1/agent/runtime/sessions/${chat.id}/claim`, {
      key: RUNTIME_SECRET,
      body: { streamToken: token.token },
    })
  ).body;
  const call = (tool: string, input = {}) =>
    app.request(`/v1/agent/runtime/sessions/${chat.id}/tools/${tool}`, {
      key: claim.turnToken,
      body: { toolCallId: randomUUID(), input },
    });
  return { chat, claim, call };
}

it('prepares through HTTP MCP and keeps privately with a separate browser key', async () => {
  const agent = await app.mcpClient(keys.agent);
  try {
    const draft = (await agent.call('prepare_build', dashboard('Pipeline'))).body;
    expect(draft).toMatchObject({
      ok: true,
      feature: 'dashboard',
      title: 'Pipeline',
      previewUrl: `https://retainer.example/app/builds/${workspaceId}/${draft.draftId}`,
      summary: {
        warnings: expect.arrayContaining([
          expect.objectContaining({ message: 'The query returned no records' }),
        ]),
      },
    });
    const [writer, reader, outsider] = await Promise.all([
      browser('writer'),
      browser('reader'),
      browser('other'),
    ]);
    expect((await reader.review(draft.draftId)).body).toMatchObject({
      actions: [],
      status: 'pending',
    });
    expect((await reader.keep(draft.draftId, 'pin')).status).toBe(403);
    expect((await outsider.review(draft.draftId)).status).toBe(404);
    expect((await app.request(`/v1/builds/${draft.draftId}`, { key: keys.writer })).status).toBe(
      404,
    );
    const [first, second] = await Promise.all([
      writer.keep(draft.draftId, 'pin'),
      writer.keep(draft.draftId, 'pin'),
    ]);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(second.body).toEqual(first.body);
    const { savedId, revision } = first.body;
    const saved = await app.request(`/v1/dashboards/${savedId}`, { key: keys.writer });
    expect(saved.body).toMatchObject({
      createdBy: { id: 'manager' },
      visibility: 'private',
      updatedAt: revision,
    });
    expect((await app.request(`/v1/dashboards/${savedId}`, { key: keys.reader })).status).toBe(404);
    const status = (await agent.call('get_build_status', { draftId: draft.draftId })).body;
    expect(status).toMatchObject({ status: 'kept', receipt: { draftId: draft.draftId } });
    expect(status.receipt).not.toHaveProperty('savedId');
    expect(await db.owner`select id from dashboards where name = 'Pipeline'`).toHaveLength(1);
  } finally {
    await agent.close();
  }
});

it('settles a series across a revision racing its predecessor and preserves the chosen receipt', async () => {
  const agent = await app.mcpClient(keys.agent);
  const writer = await browser('writer');
  try {
    const prior = (await agent.call('prepare_build', view('Won deals'))).body;
    expect(prior).toMatchObject({ ok: true, summary: { count: 0 } });
    const [revision, kept] = await Promise.all([
      agent.call('prepare_build', { ...view('Renewals'), revisesDraftId: prior.draftId }),
      writer.keep(prior.draftId, 'save_view'),
    ]);
    expect(kept.status).toBe(200);
    if (revision.isError) {
      expect(revision.body).toMatchObject({ error: { code: 'build_kept' } });
    } else {
      const later = await writer.keep(revision.body.draftId, 'save_view');
      expect(later.status).toBe(409);
      expect(later.body.error.details.receipt).toEqual(kept.body);
    }
    expect((await writer.keep(prior.draftId, 'save_view')).body).toEqual(kept.body);
  } finally {
    await agent.close();
  }
});

it('prepares through the pinned web chat and refuses stale updates without settling the draft', async () => {
  const writer = await browser('writer');
  const reader = await browser('reader');
  const saved = (
    await app.request('/v1/dashboards', {
      key: keys.writer,
      body: dashboard('Original').definition,
    })
  ).body;
  const { chat, claim, call } = await pinnedChat();
  expect(claim.addedParts[0]).toContain('prepare_build');
  expect((await call('get_dashboard', { id: saved.id })).body).toMatchObject({
    ok: true,
    output: { updatedAt: saved.updatedAt },
  });
  const draft = (
    await call('prepare_build', {
      ...dashboard('Edited'),
      target: { id: saved.id, expectedUpdatedAt: saved.updatedAt },
    })
  ).body.output;
  expect(draft).toMatchObject({ ok: true });
  expect((await reader.review(draft.draftId)).status).toBe(404);
  await app.request(`/v1/dashboards/${saved.id}`, {
    key: keys.writer,
    method: 'PATCH',
    body: { name: 'New name', expectedUpdatedAt: saved.updatedAt },
  });
  expect((await writer.keep(draft.draftId, 'update')).status).toBe(409);
  expect((await writer.review(draft.draftId)).body).toMatchObject({
    status: 'pending',
    actions: ['save_as_new'],
    target: { stale: true, name: 'New name' },
  });
  expect((await writer.keep(draft.draftId, 'save_as_new')).body.savedId).not.toBe(saved.id);
  expect(
    (await app.request(`/v1/agent/chats/${chat.id}`, { key: keys.writer, method: 'DELETE' }))
      .status,
  ).toBe(204);
  expect((await writer.review(draft.draftId)).status).toBe(404);
});

it('records a chat view update and settles competing Keep actions with one write', async () => {
  const writer = await browser('writer');
  const { chat, call } = await pinnedChat();
  const saved = await app.request('/v1/objects/deal/views', {
    key: keys.writer,
    body: { name: 'Before update', kind: 'table', visibility: 'private' },
  });
  expect(saved.status).toBe(201);
  const id = saved.body.id;
  async function prepare(name: string, expectedUpdatedAt: string) {
    const result = await call('prepare_build', {
      ...view(name),
      target: { id, expectedUpdatedAt },
    });
    expect(result.body.output).toMatchObject({ ok: true });
    return result.body.output.draftId;
  }
  const activity = () =>
    db.owner`select event_key, target_id from feature_activity
      where chat_id = ${chat.id} and feature = 'view' and event = 'keep'`;

  const first = await prepare('Updated view', saved.body.updatedAt);
  const updated = await writer.keep(first, 'update');
  expect(updated.status, JSON.stringify(updated.body)).toBe(200);
  expect(updated.body.savedId).toBe(id);
  expect(await activity()).toEqual([{ event_key: `${chat.id}:${first}:0:0`, target_id: id }]);

  const next = await prepare('Competing edit', updated.body.revision);
  const responses = await Promise.all([
    writer.keep(next, 'update'),
    writer.keep(next, 'save_as_new'),
  ]);
  expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
  const winner = responses.find(({ status }) => status === 200)?.body;
  const conflict = responses.find(({ status }) => status === 409)?.body;
  expect(conflict.error).toMatchObject({ code: 'build_kept', details: { receipt: winner } });
  expect((await writer.keep(next, winner.action)).body).toEqual(winner);
  const rows =
    await db.owner`select id, name from views where id = ${id} or name = 'Competing edit'`;
  expect(rows).toEqual(
    winner.action === 'update'
      ? [{ id, name: 'Competing edit' }]
      : expect.arrayContaining([
          { id, name: 'Updated view' },
          { id: winner.savedId, name: 'Competing edit' },
        ]),
  );
  expect(rows).toHaveLength(winner.action === 'update' ? 1 : 2);
  expect(await activity()).toEqual(
    expect.arrayContaining([
      { event_key: `${chat.id}:${first}:0:0`, target_id: id },
      { event_key: `${chat.id}:${next}:0:0`, target_id: winner.savedId },
    ]),
  );
});

it('removes expired standalone definitions and keeps the series while its newer revision is live', async () => {
  const agent = await app.mcpClient(keys.agent);
  const writer = await browser('writer');
  try {
    const root = (await agent.call('prepare_build', view('Expiring view'))).body.draftId;
    const revised = (
      await agent.call('prepare_build', { ...view('Fresh revision'), revisesDraftId: root })
    ).body.draftId;
    await db.owner`update feature_build_drafts set expires_at = now() - interval '31 days' where id = ${root}`;
    const executor = db.connect({ role: 'retainer_executor', max: 1 });
    await executor`select retainer_prune_feature_build_drafts()`;
    const rows =
      await db.owner`select id, definition from feature_build_drafts where series_id = ${root}`;
    expect(rows).toEqual(
      expect.arrayContaining([
        { id: root, definition: null },
        { id: revised, definition: expect.any(Object) },
      ]),
    );
    expect((await writer.review(root)).body.status).toBe('expired');
    expect((await writer.keep(root, 'save_view')).status).toBe(410);
    const renewed = (
      await agent.call('prepare_build', {
        ...view('Prepared again'),
        revisesDraftId: root,
      })
    ).body;
    expect(renewed.ok).toBe(true);
    const kept = await writer.keep(revised, 'save_view');
    expect(kept.status).toBe(200);
    expect((await agent.call('get_build_status', { draftId: root })).body).toMatchObject({
      status: 'kept',
      receipt: { draftId: revised },
    });
  } finally {
    await agent.close();
  }
});

it('rechecks a view on keep after schema repair and leaves no view or receipt on failure', async () => {
  const createField = await app.request('/v1/schema/changes', {
    key: keys.writer,
    body: {
      operations: [
        {
          op: 'create_field',
          object: 'deal',
          field: { name: 'draftNote', label: 'Draft note', type: 'text', isFilterable: true },
        },
      ],
    },
  });
  expect(createField.status).toBe(200);
  const agent = await app.mcpClient(keys.agent);
  const writer = await browser('writer');
  try {
    const draft = (
      await agent.call('prepare_build', {
        feature: 'view',
        definition: {
          object: 'deal',
          name: 'Needs review',
          kind: 'table',
          filter: { draftNote: 'open' },
        },
      })
    ).body;
    expect(draft.ok).toBe(true);
    const removed = await app.request('/v1/schema/changes', {
      key: keys.writer,
      body: { operations: [{ op: 'delete_field', object: 'deal', field: 'draftNote' }] },
    });
    expect(removed.status).toBe(200);
    expect((await writer.review(draft.draftId)).body).toMatchObject({
      actions: [],
      status: 'pending',
    });
    expect((await writer.keep(draft.draftId, 'save_view')).status).toBe(422);
    expect(await db.owner`select id from views where name = 'Needs review'`).toHaveLength(0);
    expect((await agent.call('get_build_status', { draftId: draft.draftId })).body).toEqual({
      status: 'pending',
    });
  } finally {
    await agent.close();
  }
});

it('enforces accounts-mode ownership, current roles and revocation on HTTP MCP and browser paths', async () => {
  const accounts = startAccountsApp(db);
  const email = 'draft-editor@example.test';
  const [editor, admin] = await Promise.all([
    accounts.signIn({ email }),
    accounts.signIn({ email: 'draft-admin@example.test' }),
  ]);
  const org = await createOrganization(db.owner, { name: 'Draft access' });
  await setOrganizationMember(db.owner, {
    organization: org.id,
    email: 'draft-admin@example.test',
    role: 'owner',
  });
  await setOrganizationMember(db.owner, { organization: org.id, email, role: 'member' });
  const workspace = await createWorkspace(db.owner, {
    name: 'Role tests',
    template: 'sales',
    organization: org.id,
  });
  const role = (value: string) =>
    setWorkspaceMember(db.owner, { workspace: workspace.id, email, role: value });
  await role('editor');
  const { id, key } = await createApiKey(db.owner, {
    workspace: workspace.id,
    name: 'MCP Delegate',
    actor: { type: 'agent', id: 'delegate' },
    scopes: ['read'],
    actsForUser: editor.userId,
  });
  const unbound = await createApiKey(db.owner, {
    workspace: workspace.id,
    name: 'No Delegate',
    actor: { type: 'agent', id: 'unbound' },
    scopes: ['read'],
  });
  const connect = async (token: string) => {
    const client = new Client({ name: 'accounts-test', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', ORIGIN), {
        fetch: (url, init) => Promise.resolve(accounts.api.request(url.toString(), init)),
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    return client;
  };
  const agent = await connect(key);
  const blind = await connect(unbound.key);
  try {
    expect((await blind.listTools()).tools.map(({ name }) => name)).not.toContain('prepare_build');
    const { body: prepared } = await callTool(
      agent,
      'prepare_build',
      dashboard('Delegated dashboard'),
    );
    expect(prepared.ok).toBe(true);
    const review = (cookie: string) =>
      accounts.v1(`/v1/builds/${prepared.draftId}`, { cookie, workspace: workspace.id });
    const keep = () =>
      accounts.v1(`/v1/builds/${prepared.draftId}/keep`, {
        method: 'POST',
        body: { action: 'pin' },
        workspace: workspace.id,
        cookie: editor.cookie,
      });
    expect((await review(admin.cookie)).status).toBe(404);
    expect((await review(editor.cookie)).status).toBe(200);
    await role('viewer');
    expect(await (await review(editor.cookie)).json()).toMatchObject({ actions: [] });
    expect((await keep()).status).toBe(403);
    await role('editor');
    const series = await holdLock(
      db,
      (tx) => tx`select id from feature_build_drafts where id=${prepared.draftId} for update`,
    );
    const pending = keep();
    try {
      await lockWaiters(db, 1);
      await role('viewer');
    } finally {
      await series.release();
    }
    expect((await pending).status).toBe(403);
    expect(await (await review(editor.cookie)).json()).toMatchObject({ status: 'pending' });
    await role('editor');
    const kept = await keep();
    expect(kept.status).toBe(200);
    const { savedId, revision } = (await kept.json()) as { savedId: string; revision: string };
    expect((await callTool(agent, 'get_dashboard', { id: savedId })).body).toMatchObject({
      updatedAt: revision,
    });
    const edited = await callTool(agent, 'prepare_build', {
      ...dashboard('Edited delegated dashboard'),
      target: { id: savedId, expectedUpdatedAt: revision },
    });
    expect(edited.body.ok).toBe(true);
    await revokeApiKey(db.owner, id);
    await expect(
      callTool(agent, 'get_build_status', { draftId: edited.body.draftId }),
    ).rejects.toThrow();
    const retry = await accounts.v1(`/v1/builds/${edited.body.draftId}/keep`, {
      method: 'POST',
      body: { action: 'update' },
      workspace: workspace.id,
      cookie: editor.cookie,
    });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ savedId });
  } finally {
    await Promise.all([agent.close(), blind.close()]);
  }
});
