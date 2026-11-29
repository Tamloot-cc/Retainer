import { randomUUID } from 'node:crypto';
import { EXAMPLE_DASHBOARD } from '@retainer/shared';
import { beforeAll, expect, it } from 'vitest';
import { RUNTIME_SECRET } from '../helpers/agent.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';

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
