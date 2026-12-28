import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RetainerClient } from '@retainer/sdk';
import type { MemberPage } from '@retainer/shared';
import { decodeJwt } from 'jose';
import { beforeAll, expect, it, onTestFinished } from 'vitest';
import { pullPage, pushPage } from '../../../cli/src/page-folder.js';
import { createJobsApi } from '../../src/api/routes/jobs-service.js';
import { createApiKey } from '../../src/auth/keys.js';
import { lockSchemaShared } from '../../src/db/tx.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { Jobs } from '../../src/jobs/service.js';
import {
  assignCustomerNumber,
  setCustomerNumberWhatsApp,
} from '../../src/operator/customer-numbers.js';
import { VoiceAgents } from '../../src/voice-agents/service.js';
import { saveReceived } from '../../src/whatsapp-channel/messages.js';
import { deliverMail } from '../../src/worker/mail.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { type AccountsTestApp, ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { RUNTIME_SECRET } from '../helpers/agent.js';
import { holdLock, lockWaiters, useTestDatabase } from '../helpers/db.js';
import { testRunTokens } from '../helpers/model.js';
import { connect, fetchClientMetadata, token } from '../helpers/oauth.js';
import { startByteService } from '../helpers/recordings.js';

const db = useTestDatabase();
let app: AccountsTestApp;
let voiceAgents: VoiceAgents;
let storage: Awaited<ReturnType<typeof startByteService>>;
beforeAll(async () => {
  const { tokens } = await testRunTokens();
  storage = await startByteService();
  const sql = db.connect({ role: 'retainer_app' });
  const catalog = new ExtensionCatalog().runtime;
  const jobs = new Jobs(sql, { catalog, approvalSecret: 'cli-tests' });
  voiceAgents = new VoiceAgents(sql, { accounts: true, catalog });
  app = startAccountsApp(db, {
    jobs: createJobsApi(sql, jobs, { catalog, model: false, agent: false }),
    runTokens: tokens,
    mail: true,
    fetchClientMetadata,
    pagesOrigin: 'https://pages.test',
    fileStorage: storage.storage,
    agent: {
      runtimeSecret: RUNTIME_SECRET,
      readStoreUrl: db.url,
      upstream: 'http://agent.invalid',
    },
  });
  return () => storage.close();
});

const redir = 'http://127.0.0.1:58374/callback';
async function fixture(role: 'owner' | 'editor' | 'viewer' = 'owner', empty = false) {
  const person = await app.signIn();
  const [user] = await db.owner<
    { email: string }[]
  >`select email from users where id=${person.userId}`;
  if (!user) throw new Error('missing test account');
  const { email } = user;
  const organization = await createOrganization(db.owner, { name: 'CLI tests' });
  if (role !== 'owner') {
    const owner = await app.signIn();
    const [account] = await db.owner<
      { email: string }[]
    >`select email from users where id=${owner.userId}`;
    if (!account) throw new Error('missing owner');
    await setOrganizationMember(db.owner, {
      organization: organization.id,
      email: account.email,
      role: 'owner',
    });
  }
  await setOrganizationMember(db.owner, {
    organization: organization.id,
    email,
    role: role === 'owner' ? 'owner' : 'member',
  });
  const workspace = await createWorkspace(db.owner, {
    name: 'Sales',
    slug: `sales-${randomUUID().slice(0, 8)}`,
    organization: organization.id,
    ...(empty ? {} : { template: 'sales' }),
  });
  if (role !== 'owner')
    await setWorkspaceMember(db.owner, { workspace: workspace.id, email, role });
  const signIn = () =>
    connect(app.accounts, {
      cookie: person.cookie,
      clientId: 'retainer-cli',
      redirectUri: redir,
      scope: 'read offline_access',
      resource: `${ORIGIN}/cli`,
      state: `${randomBytes(32).toString('base64url')}.VGVzdCBNYWM`,
    });
  const login = await signIn();
  const userHeaders = { cookie: person.cookie, origin: ORIGIN, 'x-retainer-client': 'web' };
  const cliHeaders = {
    authorization: `Bearer ${login.access_token}`,
    'x-retainer-workspace': workspace.id,
  };
  const request = (
    path: string,
    method = 'GET',
    body?: unknown,
    headers: Record<string, string> = cliHeaders,
  ) => {
    const service = path.startsWith('/account') ? app.accounts : app.api;
    return service.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        ...headers,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };
  return { workspace, email, person, signIn, login, request, userHeaders, cliHeaders };
}

it('admits a CLI viewer to calendar reads while preserving route and recorder restrictions', async () => {
  const t = await fixture('viewer');
  const range = { from: '2031-03-03T00:00:00Z', to: '2031-03-04T00:00:00Z' };
  const response = await t.request('/v1/calendar/query', 'POST', { ...range, busyOnly: true });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    availability: [{ kind: 'member', id: t.person.userId, coverage: 'unknown', busy: [] }],
  });
  expect((await t.request('/v1/calendar/query', 'POST', { ...range, details: true })).status).toBe(
    403,
  );
  expect((await t.request('/v1/calendar/sources')).status).toBe(403);
  expect(
    (
      await t.request('/v1/calendar/query', 'POST', range, {
        ...t.cliHeaders,
        'x-retainer-workspace': randomUUID(),
      })
    ).status,
  ).toBe(404);
});

it('lets CLI logins prepare and poll builds and requires the owner’s browser to keep them', async () => {
  const t = await fixture();
  const res = await t.request('/v1/builds', 'POST', {
    feature: 'view',
    definition: { name: 'CLI view', object: 'deal', kind: 'table' },
  });
  expect(res.status).toBe(200);
  const { draftId } = (await res.json()) as { draftId: string };
  const review = `/v1/builds/${draftId}`;
  const status = `${review}/status`;
  expect(await (await t.request(status)).json()).toEqual({ status: 'pending' });
  const second = await t.signIn();
  expect(
    (
      await t.request(status, 'GET', undefined, {
        ...t.cliHeaders,
        authorization: `Bearer ${second.access_token}`,
      })
    ).status,
  ).toBe(404);
  expect((await t.request(review)).status).toBe(403);
  expect((await t.request(`${review}/keep`, 'POST', { action: 'save_view' })).status).toBe(403);
  const kept = await t.request(
    `${review}/keep`,
    'POST',
    { action: 'save_view' },
    {
      ...t.userHeaders,
      'x-retainer-workspace': t.workspace.id,
    },
  );
  expect(kept.status).toBe(200);
  expect(await (await t.request(status)).json()).toMatchObject({
    status: 'kept',
    receipt: { draftId, action: 'save_view' },
  });
});

const voiceAgentBuild = async (t: Awaited<ReturnType<typeof fixture>>) => {
  const { objects } = await voiceAgents.capabilities({
    workspaceId: t.workspace.id,
    actor: { type: 'user', id: t.person.userId },
    scopes: ['read'],
  });
  const object = (name: string) => {
    const found = objects.find((item) => item.name === name);
    if (!found) throw new Error(`missing object ${name}`);
    return found;
  };
  const phones = object('person').fields.find(({ name }) => name === 'phones');
  return {
    feature: 'voice_agent',
    definition: {
      name: 'Front desk',
      instructions: 'Ask what the customer needs.',
      language: 'English',
      knowledge: 'Open Monday through Friday.',
      event: object('conversation').id,
      voice: { greeting: 'Hello, how can I help?', style: 'Calm and brief.' },
      records: { match: [phones?.id], brief: [] },
      actions: [{ kind: 'end', name: 'end', description: 'End the call', channels: ['voice'] }],
    },
  };
};

it.each(['owner', 'editor'] as const)(
  'lets an unelevated CLI login of an %s prepare a voice agent that only the browser can keep',
  async (role) => {
    const t = await fixture(role);
    const res = await t.request('/v1/builds', 'POST', await voiceAgentBuild(t));
    const prepared = (await res.json()) as { draftId: string };
    expect(res.status, JSON.stringify(prepared)).toBe(200);
    expect(prepared).toMatchObject({ ok: true, feature: 'voice_agent' });
    const review = `/v1/builds/${prepared.draftId}`;
    expect(await (await t.request(`${review}/status`)).json()).toEqual({ status: 'pending' });

    // Elevation opens neither route.
    const approval = await t.request('/account/cli/approvals', 'POST', {
      workspaceIds: [t.workspace.id],
    });
    const { id } = (await approval.json()) as { id: string };
    const decided = await t.request(
      `/account/cli/approvals/${id}/decide`,
      'POST',
      { allow: true },
      t.userHeaders,
    );
    expect(decided.status).toBe(200);
    const keep = { action: 'propose' };
    expect((await t.request(`${review}/keep`, 'POST', keep)).status).toBe(403);
    expect(
      await db.owner`select id from voice_agents
      where workspace_id = ${t.workspace.id}`,
    ).toHaveLength(0);

    const userHeaders = { ...t.userHeaders, 'x-retainer-workspace': t.workspace.id };
    const kept = await t.request(`${review}/keep`, 'POST', keep, userHeaders);
    expect(kept.status).toBe(200);
    const { savedId, revision } = (await kept.json()) as { savedId: string; revision: string };
    expect(await (await t.request(`${review}/status`)).json()).toMatchObject({
      status: 'kept',
      receipt: { draftId: prepared.draftId, action: 'propose', savedId },
    });
    const publish = await t.request(`/v1/voice-agents/${savedId}/publish`, 'POST', {
      proposalId: revision,
    });
    expect(publish.status).toBe(403);
    expect(
      await db.owner`select id from voice_agents
      where id = ${savedId} and active_version_id is null`,
    ).toHaveLength(1);
  },
);

it('refuses a voice agent prepared through the CLI login of a viewer', async () => {
  const t = await fixture('viewer');
  const res = await t.request('/v1/builds', 'POST', await voiceAgentBuild(t));
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({
    error: { code: 'forbidden', message: 'Voice agents require workspace write access' },
  });
  expect(
    await db.owner`select id from feature_build_drafts
    where workspace_id = ${t.workspace.id}`,
  ).toHaveLength(0);
});

it('refuses a voice agent when its editor becomes a viewer before the revision is stored', async () => {
  const t = await fixture('editor');
  const build = await voiceAgentBuild(t);
  const first = await t.request('/v1/builds', 'POST', build);
  const { draftId } = (await first.json()) as { draftId: string };
  const held = await holdLock(
    db,
    (tx) => tx`select id from feature_build_drafts where id = ${draftId} for update`,
  );
  const pending = Promise.resolve(
    t.request('/v1/builds', 'POST', { ...build, revisesDraftId: draftId }),
  );
  try {
    await lockWaiters(db, 1);
    await setWorkspaceMember(db.owner, {
      workspace: t.workspace.id,
      email: t.email,
      role: 'viewer',
    });
  } finally {
    await held.release();
  }
  expect((await pending).status).toBe(403);
  expect(
    await db.owner`select id from feature_build_drafts
    where workspace_id = ${t.workspace.id}`,
  ).toHaveLength(1);
});

it('enables build tools in new CLI chats and keeps the tools on legacy chats pinned', async () => {
  const t = await fixture();
  const open = async (body: object) => {
    const created = await t.request('/v1/agent/chats', 'POST', body);
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const { token } = (await (await t.request(`/v1/agent/chats/${id}/token`, 'POST')).json()) as {
      token: string;
    };
    const path = `/v1/agent/runtime/sessions/${id}`;
    const claim = await t.request(
      `${path}/claim`,
      'POST',
      { streamToken: token },
      {
        authorization: `Bearer ${RUNTIME_SECRET}`,
      },
    );
    expect(claim.status).toBe(200);
    return {
      path,
      ...((await claim.json()) as { turnToken: string; session: { tools: { name: string }[] } }),
    };
  };
  const legacy = await open({});
  const cli = await open({ client: 'cli' });
  expect(legacy.session.tools.map(({ name }) => name)).not.toContain('prepare_build');
  expect(cli.session.tools.map(({ name }) => name)).toContain('prepare_build');
  const result = await t.request(
    `${cli.path}/tools/prepare_build`,
    'POST',
    {
      toolCallId: randomUUID(),
      input: {
        feature: 'view',
        definition: { object: 'company', kind: 'table', name: 'CLI chat view' },
      },
    },
    { authorization: `Bearer ${cli.turnToken}` },
  );
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({
    ok: true,
    output: { ok: true, previewUrl: expect.stringContaining(`/app/builds/${t.workspace.id}/`) },
  });
});

it('requires admin elevation for CLI synced corrections and records who approved them', async () => {
  const t = await fixture();
  const editor = await fixture('editor');
  const userHeaders = { ...t.userHeaders, 'x-retainer-workspace': t.workspace.id };
  const event = await t.request(
    '/v1/events',
    'POST',
    {
      type: 'conversation',
      channel: 'source:test',
      occurredAt: '2026-11-10T10:00:00Z',
      title: 'Original title',
    },
    userHeaders,
  );
  expect(event.status).toBe(201);
  const { id } = (await event.json()) as { id: string };
  const accountId = randomUUID(),
    itemId = randomUUID();
  await db.owner`insert into source_accounts (id, workspace_id, registration_id, provider, namespace, identity)
    values (${accountId}, ${t.workspace.id}, ${randomUUID()}, 'test', 'test', 'test')`;
  await db.owner`insert into source_items (id, workspace_id, account_id, external_id, state)
    values (${itemId}, ${t.workspace.id}, ${accountId}, 'test', 'live')`;
  await db.owner`insert into source_revisions (workspace_id, item_id, event_id, content_digest)
    values (${t.workspace.id}, ${itemId}, ${id}, 'test')`;

  const path = `/v1/events/${id}/correction`;
  const body = { title: 'Corrected by admin' };
  expect((await editor.request(path, 'POST', body)).status).toBe(403);
  expect(await (await t.request(path, 'POST', body)).json()).toMatchObject({
    error: { code: 'elevation_required' },
  });
  const approval = await t.request('/account/cli/approvals', 'POST', {
    workspaceIds: [t.workspace.id],
  });
  const approvalId = ((await approval.json()) as { id: string }).id;
  expect(
    (
      await t.request(
        `/account/cli/approvals/${approvalId}/decide`,
        'POST',
        {
          allow: true,
        },
        t.userHeaders,
      )
    ).status,
  ).toBe(200);

  const corrected = await t.request(path, 'POST', body);
  expect(corrected.status).toBe(200);
  expect(await corrected.json()).toMatchObject({ eventId: id, ...body });
  const [row] = await db.owner`select actor from field_assertions
    where record_id = ${id} and not is_initial and status = 'active'`;
  expect(row?.actor).toMatchObject({ type: 'user', id: t.person.userId, via: 'Retainer CLI' });
});

it('attributes ordinary CLI data writes to the login and rejects a downgrade while waiting on a record', async () => {
  const t = await fixture('editor');
  const records = '/v1/objects/company/records';
  const userHeaders = { ...t.userHeaders, 'x-retainer-workspace': t.workspace.id };
  const original = await t.request(records, 'POST', { values: { name: 'Original' } });
  expect(original.status).toBe(201);
  const { id, record } = (await original.json()) as { id: string; record: { createdBy: unknown } };
  const actor = { type: 'agent', id: `cli:${decodeJwt(t.login.access_token).cli_login}` };
  expect(record.createdBy).toMatchObject(actor);

  const contact = await t.request('/v1/objects/person/records', 'POST', {
    values: { name: { first: 'Maayan' } },
  });
  expect(contact.status).toBe(201);
  const { id: contactId } = (await contact.json()) as { id: string };
  const phones = { primary: { number: '+972501234567' } };
  const phoneUpdate = await t.request(`/v1/records/${contactId}`, 'PATCH', { values: { phones } });
  expect(phoneUpdate.status).toBe(200);
  expect(await phoneUpdate.json()).toMatchObject({
    record: {
      fields: { phones: { primary: { number: phones.primary.number } } },
      updatedBy: actor,
    },
  });

  const upsert = await t.request('/v1/objects/company/upsert', 'POST', {
    id,
    values: { name: 'Upserted' },
  });
  expect(upsert.status).toBe(200);
  const event = await t.request('/v1/events', 'POST', {
    type: 'conversation',
    channel: 'meeting',
    occurredAt: '2026-11-10T10:00:00Z',
    title: 'Test',
  });
  expect(event.status).toBe(201);
  const { id: eventId } = (await event.json()) as { id: string };
  expect((await t.request(`/v1/events/${eventId}/links`, 'POST', { about: [id] })).status).toBe(
    200,
  );
  for (const target of [id, 'me', 'workspace']) {
    const saved = await t.request(`/v1/records/${target}/facts`, 'POST', { text: 'A test fact' });
    expect(saved.status).toBe(201);
  }
  expect(await db.owner`select created_by from records where id=${eventId}`).toMatchObject([
    { created_by: actor },
  ]);
  expect(
    await db.owner`select actor from facts where workspace_id=${t.workspace.id} and content='A test fact'`,
  ).toMatchObject([{ actor }, { actor }, { actor }]);

  const elevation = await t.request('/account/cli/approvals', 'POST', {
    workspaceIds: [t.workspace.id],
  });
  const { id: approval } = (await elevation.json()) as { id: string };
  expect(
    (
      await t.request(
        `/account/cli/approvals/${approval}/decide`,
        'POST',
        { allow: true },
        t.userHeaders,
      )
    ).status,
  ).toBe(200);

  const path = `/v1/records/${id}`;
  expect(
    (await t.request(path, 'PATCH', { values: { name: 'Human decision' } }, userHeaders)).status,
  ).toBe(200);
  const suggestion = await t.request(path, 'PATCH', { values: { name: 'Agent suggestion' } });
  expect(suggestion.status).toBe(200);
  expect(await suggestion.json()).toMatchObject({
    record: { label: 'Human decision', updatedBy: { type: 'user' } },
  });

  const counter = await holdLock(
    db,
    (tx) =>
      tx`select position from change_counters where workspace_id=${t.workspace.id} for update`,
  );
  const [expiry] = await db.owner<{ expires_at: Date }[]>`
    update cli_approvals set expires_at=clock_timestamp()+interval '4 seconds' where id=${approval} returning expires_at`;
  const blocked = t.request(records, 'POST', { values: { name: 'Expired before publication' } });
  try {
    await lockWaiters(db, 1);
    await db.owner`select pg_sleep_until(${expiry?.expires_at ?? new Date()}::timestamptz)`;
  } finally {
    await counter.release();
  }
  expect((await blocked).status).toBe(201);
  expect(
    await db.owner`select id from records where workspace_id=${t.workspace.id} and label='Expired before publication'`,
  ).toHaveLength(1);

  const [pendingAssertion] = await db.owner<{ id: string }[]>`
    select id from field_assertions where record_id=${id} and status='pending_review'`;
  if (!pendingAssertion) throw new Error('Missing pending agent assertion');
  for (const decision of ['accept', 'reject']) {
    expect(
      await (await t.request(`/v1/assertions/${pendingAssertion.id}/${decision}`, 'POST')).json(),
    ).toMatchObject({ error: { code: 'elevation_required' } });
  }
  const lock = await holdLock(db, (tx) => tx`select id from records where id=${id} for update`);
  const pending = Promise.resolve(
    t.request(path, 'PATCH', { values: { name: 'After downgrade' } }),
  );
  try {
    await lockWaiters(db, 1);
    await setWorkspaceMember(db.owner, {
      workspace: t.workspace.id,
      email: t.email,
      role: 'viewer',
    });
  } finally {
    await lock.release();
  }
  expect(await (await pending).json()).toMatchObject({ error: { code: 'forbidden' } });
  expect(
    await db.owner`select 1 from field_assertions where record_id=${id} and value='"After downgrade"'::jsonb`,
  ).toHaveLength(0);
  expect((await t.request(path)).status).toBe(200);
});

it.each(['downgrade', 'logout'] as const)(
  'fences a checked ordinary CLI write against %s through publication and commit',
  async (action) => {
    const t = await fixture('editor');
    const path = '/v1/objects/company/records';
    expect((await t.request(path, 'POST', { values: { name: 'Seed counter' } })).status).toBe(201);
    const counter = await holdLock(
      db,
      (tx) =>
        tx`select position from change_counters where workspace_id=${t.workspace.id} for update`,
    );
    const written = t.request(path, 'POST', { values: { name: 'Before access ended' } });
    const endAccess = () =>
      action === 'downgrade'
        ? setWorkspaceMember(db.owner, {
            workspace: t.workspace.id,
            email: t.email,
            role: 'viewer',
          })
        : t.request('/account/cli/login', 'DELETE');
    let ended: ReturnType<typeof endAccess> | undefined;
    try {
      await lockWaiters(db, 1);
      ended = endAccess();
      await lockWaiters(db, 2);
    } finally {
      await counter.release();
    }
    expect((await written).status).toBe(201);
    await ended;
    expect((await t.request(path, 'POST', { values: { name: 'After access ended' } })).ok).toBe(
      false,
    );
    expect(
      await db.owner`select label from records where workspace_id=${t.workspace.id}
      and label in ('Before access ended', 'After access ended')`,
    ).toEqual([{ label: 'Before access ended' }]);
  },
);

it.each(['schema', 'template'] as const)(
  'refuses a queued CLI %s proposal after the login is revoked',
  async (kind) => {
    const t = await fixture();
    const workspace =
      kind === 'schema'
        ? t.workspace
        : await createWorkspace(db.owner, {
            name: 'Empty',
            slug: `cli-queued-template-${randomUUID().slice(0, 8)}`,
            organization: t.workspace.organizationId,
          });
    const headers = { ...t.cliHeaders, 'x-retainer-workspace': workspace.id };
    const before = await db.owner`select schema_version from workspaces where id=${workspace.id}`;
    const changes =
      await db.owner`select id from schema_changes where workspace_id=${workspace.id}`;
    const lock = await holdLock(db, (tx) => lockSchemaShared(tx, workspace.id));
    const proposal =
      kind === 'schema'
        ? t.request(
            '/v1/schema/changes',
            'POST',
            {
              operations: [
                {
                  op: 'create_field',
                  object: 'company',
                  field: { name: 'blockedNotes', label: 'Blocked notes', type: 'text' },
                },
              ],
            },
            headers,
          )
        : t.request('/v1/templates/sales/apply', 'POST', undefined, headers);
    try {
      await lockWaiters(db, 1);
      expect((await t.request('/account/cli/login', 'DELETE')).status).toBe(204);
    } finally {
      await lock.release();
    }
    expect(await (await proposal).json()).toMatchObject({ error: { code: 'forbidden' } });
    expect(await db.owner`select schema_version from workspaces where id=${workspace.id}`).toEqual(
      before,
    );
    expect(
      await db.owner`select id from schema_changes where workspace_id=${workspace.id}`,
    ).toEqual(changes);
  },
);

it('lets CLI logins create, change and delete saved views as ordinary writes', async () => {
  const t = await fixture('editor');
  const actor = { type: 'agent', id: `cli:${decodeJwt(t.login.access_token).cli_login}` };
  const created = await t.request('/v1/objects/company/views', 'POST', {
    name: 'Big companies',
    kind: 'table',
    sort: [{ field: 'name', direction: 'asc' }],
  });
  expect(created.status).toBe(201);
  const view = (await created.json()) as { id: string; createdBy: unknown };
  expect(view.createdBy).toMatchObject(actor);

  // A private view belongs to the person, so it outlives the login.
  const privateView = await t.request('/v1/objects/company/views', 'POST', {
    name: 'Only mine',
    kind: 'table',
    visibility: 'private',
  });
  expect(privateView.status).toBe(201);
  expect(await privateView.json()).toMatchObject({
    createdBy: { type: 'user', id: t.person.userId, via: 'Retainer CLI' },
  });

  const renamed = await t.request(`/v1/views/${view.id}`, 'PATCH', { name: 'Companies' });
  expect(renamed.status).toBe(200);
  expect(await renamed.json()).toMatchObject({ name: 'Companies', updatedBy: actor });

  const deleted = await t.request(`/v1/views/${view.id}`, 'DELETE');
  expect(deleted.status).toBe(200);
  expect(await db.owner`select id from views where id=${view.id}`).toHaveLength(0);

  const userHeaders = { ...t.userHeaders, 'x-retainer-workspace': t.workspace.id };
  const own = await t.request(
    '/v1/objects/company/views',
    'POST',
    { name: 'Mine', kind: 'table', visibility: 'private' },
    userHeaders,
  );
  expect(own.status).toBe(201);
  const { id: privateId } = (await own.json()) as { id: string };
  expect((await t.request(`/v1/views/${privateId}`)).status).toBe(200);
  // The person's agent works on their private views, as it can read them.
  expect((await t.request(`/v1/views/${privateId}`, 'PATCH', { name: 'Tidier' })).status).toBe(200);
  expect(
    await db.owner`select name, created_by->>'id' as owner from views where id=${privateId}`,
  ).toEqual([{ name: 'Tidier', owner: t.person.userId }]);

  const shared = await t.request(
    '/v1/objects/company/views',
    'POST',
    { name: 'Shared', kind: 'table' },
    userHeaders,
  );
  // Someone else made this one, so it stays shared.
  await db.owner`update views set created_by=jsonb_set(created_by,'{id}',to_jsonb(${randomUUID()}::text))
    where name='Shared'`;
  const { id: sharedId } = (await shared.json()) as { id: string };
  expect((await t.request(`/v1/views/${sharedId}`, 'PATCH', { name: 'Team' })).status).toBe(200);
  expect(
    (await t.request(`/v1/views/${sharedId}`, 'PATCH', { visibility: 'private' })).status,
  ).toBe(403);

  // The login is rechecked after the view's row lock, so a downgrade while it waits wins.
  const lock = await holdLock(db, (tx) => tx`select id from views where id=${sharedId} for update`);
  const pending = Promise.resolve(t.request(`/v1/views/${sharedId}`, 'DELETE'));
  try {
    await lockWaiters(db, 1);
    await setWorkspaceMember(db.owner, {
      workspace: t.workspace.id,
      email: t.email,
      role: 'viewer',
    });
  } finally {
    await lock.release();
  }
  expect((await pending).status).toBe(403);
  expect(await db.owner`select name from views where id=${sharedId}`).toMatchObject([
    { name: 'Team' },
  ]);

  const viewer = await fixture('viewer');
  const refused = await viewer.request('/v1/objects/company/views', 'POST', {
    name: 'Nope',
    kind: 'table',
  });
  expect(refused.status).toBe(403);
});

it('admits admin schema proposals as the agent and keeps destructive decisions gated', async () => {
  const t = await fixture();
  const actor = { type: 'agent', id: `cli:${decodeJwt(t.login.access_token).cli_login}` };
  const path = '/v1/schema/changes';
  const add = {
    operations: [
      {
        op: 'create_field',
        object: 'company',
        field: { name: 'websiteNotes', label: 'Website notes', type: 'text' },
      },
    ],
  };
  const applied = await t.request(path, 'POST', add);
  expect(applied.status, await applied.clone().text()).toBe(200);
  expect(await applied.json()).toMatchObject({ status: 'applied', change: { requestedBy: actor } });
  const rename = await t.request(path, 'POST', {
    operations: [
      { op: 'rename_field', object: 'company', field: 'websiteNotes', name: 'websiteDetails' },
    ],
  });
  expect(rename.status).toBe(202);
  const proposal = (await rename.json()) as { change: { id: string } };
  expect(
    await (await t.request(`${path}/${proposal.change.id}/approve`, 'POST')).json(),
  ).toMatchObject({
    error: { code: 'elevation_required' },
  });
  const empty = await createWorkspace(db.owner, {
    name: 'Empty',
    slug: `cli-template-${randomUUID().slice(0, 8)}`,
    organization: t.workspace.organizationId,
  });
  const headers = { ...t.cliHeaders, 'x-retainer-workspace': empty.id };
  expect((await t.request('/v1/templates', 'GET', undefined, headers)).status).toBe(200);
  const template = await t.request('/v1/templates/sales/apply', 'POST', undefined, headers);
  expect(template.status).toBe(200);
  expect(await template.json()).toMatchObject({
    status: 'proposed',
    change: { requestedBy: actor },
  });
  expect(await (await t.request('/v1/schema', 'GET', undefined, headers)).json()).toMatchObject({
    workspace: { initialized: false },
  });
  for (const role of ['editor', 'viewer'] as const) {
    const member = await fixture(role);
    expect((await member.request(path, 'POST', add)).status).toBe(403);
    expect((await member.request('/v1/templates/sales/apply', 'POST')).status).toBe(403);
    if (role === 'viewer') {
      for (const [route, method, body] of [
        ['/v1/objects/company/records', 'POST', { values: { name: 'Forbidden' } }],
        ['/v1/events', 'POST', {}],
        ['/v1/records/me/facts', 'POST', { text: 'Forbidden' }],
      ] as const)
        expect((await member.request(route, method, body)).status).toBe(403);
    }
  }
});

it('issues distinct CLI grants and fences their audiences and lifecycle', async () => {
  const t = await fixture();
  const second = await t.signIn();
  const firstClaims = decodeJwt(t.login.access_token);
  expect(firstClaims).toMatchObject({
    azp: 'retainer-cli',
    aud: `${ORIGIN}/cli`,
    scope: 'read offline_access',
  });
  expect(firstClaims.cli_login).not.toBe(decodeJwt(second.access_token).cli_login);
  expect((await t.request('/account')).status).toBe(200);
  expect((await t.request('/v1/schema')).status).toBe(200);
  const members = (await (await t.request('/v1/members')).json()) as MemberPage;
  const me = members.members.find((member) => member.you);
  expect(me).toBeDefined();
  expect((await t.request(`/v1/members/${me?.id}/assignments`)).status).toBe(200);
  expect(await (await t.request('/v1/assigned')).json()).toEqual({ items: [] });
  expect((await t.request('/account/auth/get-session')).status).toBe(403);
  expect((await t.request('/mcp', 'POST', {})).ok).toBe(false);
  const headers = { authorization: `Bearer ${t.login.access_token}` };
  expect((await t.request('/account/cli/login', 'DELETE', undefined, headers)).status).toBe(204);
  expect((await t.request('/account', 'GET', undefined, headers)).status).toBe(401);
  expect(
    (
      await t.request('/account', 'GET', undefined, {
        authorization: `Bearer ${second.access_token}`,
      })
    ).status,
  ).toBe(200);
  const refreshed = await token(app.accounts, {
    client_id: 'retainer-cli',
    grant_type: 'refresh_token',
    refresh_token: t.login.refresh_token ?? '',
    resource: `${ORIGIN}/cli`,
  });
  expect(refreshed.ok).toBe(false);
});

it('ends an elevation while schema approval is blocked on a lock', async () => {
  const t = await fixture();
  const key = await createApiKey(db.owner, {
    workspace: t.workspace.id,
    name: 'Schema agent',
    actor: { type: 'agent', id: 'test' },
    scopes: ['schema:write'],
  });
  const proposed = await t.request(
    '/v1/schema/changes',
    'POST',
    { operations: [{ op: 'rename_field', object: 'company', field: 'name', name: 'legalName' }] },
    { authorization: `Bearer ${key.key}` },
  );
  expect(proposed.status).toBe(202);
  const {
    change: { id: schemaChange },
  } = (await proposed.json()) as { change: { id: string } };
  const decision = () => t.request(`/v1/schema/changes/${schemaChange}/reject`, 'POST');
  expect(await (await decision()).json()).toMatchObject({ error: { code: 'elevation_required' } });
  const started = await t.request('/account/cli/approvals', 'POST', {
    workspaceIds: [t.workspace.id],
  });
  expect(started.status).toBe(201);
  const { id } = (await started.json()) as { id: string };
  const path = `/account/cli/approvals/${id}`;
  const clicks = await Promise.all(
    [true, true].map((allow) => t.request(`${path}/decide`, 'POST', { allow }, t.userHeaders)),
  );
  expect(clicks.map((click) => click.status).sort()).toEqual([200, 409]);
  const blocked = await db.owner.reserve();
  let pending: Promise<Response> | undefined;
  try {
    await blocked`begin`;
    await blocked`select id from schema_changes where id=${schemaChange} for update`;
    pending = Promise.resolve(decision());
    await expect
      .poll(async () => {
        const [row] = await db.owner<{ waiting: boolean }[]>`select exists (
        select 1 from pg_stat_activity where datname=current_database()
        and wait_event_type='Lock' and query like '%from schema_changes where id =%for update%') as waiting`;
        return row?.waiting;
      })
      .toBe(true);
    expect((await t.request(`${path}/end`, 'POST')).status).toBe(204);
  } finally {
    await blocked`rollback`;
    blocked.release();
  }
  expect(await (await pending)?.json()).toMatchObject({ error: { code: 'elevation_required' } });
});

it('consumes each API key confirmation once and retains only the result ID', async () => {
  const t = await fixture();
  const path = `/account/workspaces/${t.workspace.id}/keys`;
  const input = { name: 'Test key', access: 'read' };
  const started = await t.request(path, 'POST', input);
  const body = (await started.json()) as { error: { code: string; details: { id: string } } };
  expect(body.error.code).toBe('person_required');
  const approval = `/account/cli/approvals/${body.error.details.id}`;
  expect((await t.request(`${approval}/decide`, 'POST', { allow: true }, t.userHeaders)).ok).toBe(
    true,
  );
  const approved = { ...t.cliHeaders, 'x-retainer-approval': body.error.details.id };
  expect((await t.request(path, 'POST', { ...input, access: 'write' }, approved)).status).toBe(409);
  const results = await Promise.all([
    t.request(path, 'POST', input, approved),
    t.request(path, 'POST', input, approved),
  ]);
  expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
  const created = (await results.find((result) => result.ok)?.json()) as { id: string };
  expect(await (await t.request(approval)).json()).toMatchObject({
    status: 'used',
    resultId: created.id,
  });
});

it('refuses another login and another person, and checks the expiry after waiting on the approval row', async () => {
  const t = await fixture();
  const started = await t.request('/account/cli/approvals', 'POST', {
    workspaceIds: [t.workspace.id],
  });
  const { id } = (await started.json()) as { id: string };
  const path = `/account/cli/approvals/${id}`;
  const second = await t.signIn();
  const otherHeaders = { authorization: `Bearer ${second.access_token}` };
  expect((await t.request(path, 'GET', undefined, otherHeaders)).status).toBe(404);
  expect((await t.request(`${path}/end`, 'POST', undefined, otherHeaders)).status).toBe(404);
  expect((await t.request(`${path}/decide`, 'POST', { allow: true })).status).toBe(403);
  const other = await app.signIn();
  const forbidden = await t.request(
    `${path}/decide`,
    'POST',
    { allow: true },
    { ...t.userHeaders, cookie: other.cookie },
  );
  expect(forbidden.status).toBe(403);
  expect(await forbidden.json()).toMatchObject({
    error: { message: 'This request is for another account.' },
  });

  await db.owner`update cli_approvals set expires_at=clock_timestamp()+interval '2 seconds' where id=${id}`;
  const lock = await db.owner.reserve();
  let click: Promise<Response> | undefined;
  try {
    await lock`begin`;
    await lock`select id from cli_approvals where id=${id} for update`;
    click = Promise.resolve(t.request(`${path}/decide`, 'POST', { allow: true }, t.userHeaders));
    await expect
      .poll(async () => {
        const [row] = await db.owner<{ waiting: boolean }[]>`select exists (
        select 1 from pg_stat_activity where datname=current_database()
        and wait_event_type='Lock' and query like 'select id from cli_approvals where id=% for update') as waiting`;
        return row?.waiting;
      })
      .toBe(true);
    await lock`select pg_sleep(2)`;
  } finally {
    await lock`rollback`;
    lock.release();
  }
  expect((await click)?.status).toBe(409);
  expect(await (await t.request(path)).json()).toMatchObject({ status: 'expired' });
});

it('files a deletion request without elevation and links to it', async () => {
  const t = await fixture();
  const created = await t.request(
    '/v1/objects/company/records',
    'POST',
    { values: { name: 'Remove me' } },
    { ...t.userHeaders, 'x-retainer-workspace': t.workspace.id },
  );
  const { id: recordId } = (await created.json()) as { id: string };
  const filed = await t.request('/v1/deletion-requests', 'POST', {
    recordIds: [recordId],
    reason: 'Test data',
  });
  expect(filed.status).toBe(201);
  const request = (await filed.json()) as { id: string; reviewPath: string };
  expect(request).toMatchObject({ status: 'pending', requestedBy: { type: 'agent' } });
  expect(await (await t.request(`/v1/deletion-requests/${request.id}`)).json()).toMatchObject({
    records: [{ id: recordId }],
  });
  const remote = await t.request('/account/cli/remote-links', 'POST', {
    screen: { screen: 'record delete', target: request.id },
    reason: 'Test data',
  });
  expect(await remote.json()).toEqual({ url: `${ORIGIN}${request.reviewPath}` });
  await db.owner`delete from cli_mail where recipient=${t.email}`;
});

it('merges only the pending suggestion and records the CLI identity', async () => {
  const t = await fixture();
  const browser = { ...t.userHeaders, 'x-retainer-workspace': t.workspace.id };
  const records: string[] = [];
  for (const name of ['Alpha', 'Beta', 'Gamma']) {
    const response = await t.request(
      '/v1/objects/company/records',
      'POST',
      { values: { name } },
      browser,
    );
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    records.push(id);
  }
  const [a, b] = records.slice(0, 2).sort();
  const [suggestion] = await db.owner<{ id: string }[]>`insert into merge_suggestions
    (workspace_id, record_a_id, record_b_id, reason, status) values
    (${t.workspace.id},${a ?? ''},${b ?? ''},'test','pending') returning id`;
  if (!suggestion) throw new Error('missing test suggestion');
  const path = `/v1/review/merges/${suggestion.id}/merge`;
  expect(
    await (await t.request(`/v1/review/merges/${suggestion.id}/dismiss`, 'POST')).json(),
  ).toMatchObject({ error: { code: 'elevation_required' } });
  expect(await (await t.request(path, 'POST', { keep: b })).json()).toMatchObject({
    error: { code: 'elevation_required' },
  });
  const started = await t.request('/account/cli/approvals', 'POST', {
    workspaceIds: [t.workspace.id],
  });
  const { id } = (await started.json()) as { id: string };
  expect(
    (await t.request(`/account/cli/approvals/${id}/decide`, 'POST', { allow: true }, t.userHeaders))
      .status,
  ).toBe(200);
  expect((await t.request(`/v1/records/${b}/merge`, 'POST', { recordId: a })).status).toBe(403);
  expect(
    (await t.request(path, 'POST', { keep: b, values: { name: 'bad override' } })).status,
  ).toBe(400);
  expect((await t.request(path, 'POST', { keep: records[2] })).status).toBe(422);
  expect(await (await t.request(path, 'POST', { keep: b })).json()).toMatchObject({
    id: b,
    mergedId: a,
    merged: true,
  });
  expect((await t.request(path, 'POST', { keep: b })).status).toBe(409);
  expect(
    await db.owner`select decided_by from merge_suggestions where id=${suggestion.id}`,
  ).toEqual([
    {
      decided_by: expect.objectContaining({
        id: t.person.userId,
        type: 'user',
        via: 'Retainer CLI',
      }),
    },
  ]);
});

it('does not let dynamic registration link the CLI resource', async () => {
  await fixture();
  const response = await app.accounts.request(`${ORIGIN}/account/auth/oauth2/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Retainer CLI',
      redirect_uris: [redir],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: 'read offline_access',
      resources: [`${ORIGIN}/cli`],
    }),
  });
  expect(response.ok).toBe(false);
  expect(
    await db.owner`select client_id from oauth_client_resources where resource_id=${`${ORIGIN}/cli`}`,
  ).toEqual([{ client_id: 'retainer-cli' }]);
});

it('closes workspace windows when roles change and organization windows cannot substitute', async () => {
  const t = await fixture();
  const viewer = await app.signIn({ email: 'cli-viewer@example.test', name: 'Viewer' });
  await setOrganizationMember(db.owner, {
    organization: t.workspace.organizationId,
    email: 'cli-viewer@example.test',
    role: 'member',
  });
  const member = `/account/workspaces/${t.workspace.id}/members/${viewer.userId}`;
  const changeRole = (role: string) => t.request(member, 'PUT', { role }, t.userHeaders);
  expect((await changeRole('admin')).status).toBe(204);
  const granted = await connect(app.accounts, {
    cookie: viewer.cookie,
    clientId: 'retainer-cli',
    redirectUri: redir,
    scope: 'read offline_access',
    resource: `${ORIGIN}/cli`,
    state: `${randomBytes(32).toString('base64url')}.VGVzdCBNYWM`,
  });
  const headers = { ...t.cliHeaders, authorization: `Bearer ${granted.access_token}` };
  const workspace = `/account/workspaces/${t.workspace.id}`;
  const start = async (
    target: { workspaceIds: string[] } | { organizationId: string },
    owner = false,
  ) => {
    const response = await t.request(
      '/account/cli/approvals',
      'POST',
      target,
      owner ? { authorization: t.cliHeaders.authorization } : headers,
    );
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    const path = `/account/cli/approvals/${id}`;
    const approved = await t.request(
      `${path}/decide`,
      'POST',
      { allow: true },
      owner ? t.userHeaders : { ...t.userHeaders, cookie: viewer.cookie },
    );
    expect(approved.status).toBe(200);
    return path;
  };
  await start({ organizationId: t.workspace.organizationId }, true);
  expect(
    await (await t.request(workspace, 'PATCH', { name: 'Wrong target' })).json(),
  ).toMatchObject({
    error: { code: 'elevation_required' },
  });

  const approval = await start({ workspaceIds: [t.workspace.id] });
  expect((await t.request(workspace, 'PATCH', { name: 'Allowed' }, headers)).ok).toBe(true);
  expect((await changeRole('viewer')).status).toBe(204);
  expect(await (await t.request(approval, 'GET', undefined, headers)).json()).toMatchObject({
    status: 'ended',
  });
  await start({ workspaceIds: [t.workspace.id] });
  expect(
    (await t.request(workspace, 'PATCH', { name: 'Viewer cannot rename' }, headers)).status,
  ).toBe(403);
  expect((await changeRole('admin')).status).toBe(204);
  expect(
    await (
      await t.request(workspace, 'PATCH', { name: 'Old window cannot revive' }, headers)
    ).json(),
  ).toMatchObject({
    error: { code: 'elevation_required' },
  });
});

it('requires action-specific confirmation for owner invitations and workspace deletion', async () => {
  const t = await fixture();
  const headers = { authorization: t.cliHeaders.authorization };
  const invite = `/account/organizations/${t.workspace.organizationId}/invitations`;
  const workspace = `/account/workspaces/${t.workspace.id}`;
  for (const [method, path, args] of [
    ['POST', invite, { email: 'owner@example.test', role: 'owner', workspaces: [] }],
    ['DELETE', workspace, { name: t.workspace.name }],
  ] as const) {
    const result = await t.request(path, method, args, headers);
    const { error } = (await result.json()) as { error: { code: string; details: { id: string } } };
    expect(error.code).toBe('person_required');
    expect(
      (
        await t.request(
          `/account/cli/approvals/${error.details.id}/decide`,
          'POST',
          { allow: true },
          t.userHeaders,
        )
      ).status,
    ).toBe(200);
    const confirmation = { ...headers, 'x-retainer-approval': error.details.id };
    expect((await t.request(path, method, args, confirmation)).ok).toBe(true);
  }
});

it('keeps explicitly excluded routes closed even after workspace elevation', async () => {
  const t = await fixture();
  const id = randomUUID();
  const org = `/account/organizations/${t.workspace.organizationId}`;
  const extension = `/v1/extensions/${id}`;
  const routes = [
    ['GET', '/account/auth/get-session'],
    ['GET', '/account/providers'],
    ['GET', '/account/oauth/client'],
    ['POST', '/account/oauth/consent'],
    ['POST', `/account/invitations/${id}/accept`],
    ['PATCH', org],
    ['DELETE', org],
    ['POST', '/account/passkeys/change-options'],
    ['POST', `/account/passkeys/${id}/remove`],
    ['POST', `/account/cli/approvals/${id}/decide`],
    ['POST', `/v1/records/${id}/merge`],
    ['POST', '/v1/events/move'],
    ['DELETE', `/v1/records/${id}`],
    ['POST', '/v1/record-actions/confirm'],
    ['POST', `/v1/deletion-requests/${id}/approve`],
    ['POST', `/v1/deletion-requests/${id}/decline`],
    ['POST', '/v1/views'],
    ['POST', `${extension}/configure`],
    ['POST', `${extension}/bindings`],
  ] as const;
  const assertDenied = async () => {
    for (const [method, path] of routes) {
      const result = await t.request(path, method, method === 'GET' ? undefined : {});
      expect(result.status, `${method} ${path}`).toBe(403);
    }
  };
  await assertDenied();
  const response = await t.request('/account/cli/approvals', 'POST', {
    workspaceIds: [t.workspace.id],
  });
  expect(response.status).toBe(201);
  const approval = (await response.json()) as { id: string };
  expect(
    (
      await t.request(
        `/account/cli/approvals/${approval.id}/decide`,
        'POST',
        { allow: true },
        t.userHeaders,
      )
    ).ok,
  ).toBe(true);
  await assertDenied();
});

it('emails only the signing person, with independent request and redemption deadlines', async () => {
  const t = await fixture();
  const headers = {
    ...t.cliHeaders,
    'x-retainer-remote': '1',
    'x-retainer-cli-reason': 'reason=Archive+finished+work',
  };
  const id = randomUUID();
  await db.owner`insert into job_plans(id,workspace_id,kind,created_by) values(${id},${t.workspace.id},'shared','{"type":"system","id":"test"}')`;
  const request = await t.request(
    '/account/cli/actions',
    'POST',
    { operation: 'archive job plan', id },
    headers,
  );
  expect(request.status, await request.clone().text()).toBe(201);
  const approval = (await request.json()) as { id: string; url: string; expiresAt: string };
  expect(Date.parse(approval.expiresAt) - Date.now()).toBeGreaterThan(11.99 * 3600000);
  const messages: unknown[] = [];
  const worker = () =>
    deliverMail(
      db.connect({ role: 'retainer_control' }),
      async (mail) => {
        messages.push(mail);
      },
      Date.now() + 1000,
    );
  await Promise.all([worker(), worker()]);
  expect(messages).toEqual([
    expect.objectContaining({
      recipient: t.email,
      link: approval.url,
      body: expect.stringContaining('Archive finished work'),
    }),
  ]);
  const path = `/account/cli/approvals/${approval.id}`;
  expect(await (await t.request(path, 'GET', undefined, t.userHeaders)).json()).toMatchObject({
    status: 'pending',
  });
  await db.owner`update cli_approvals set created_at=created_at-interval '11 minutes', expires_at=expires_at-interval '11 minutes' where id=${approval.id}`;
  const [before] = await db.owner<{ stamp: Date }[]>`select clock_timestamp() as stamp`;
  expect((await t.request(`${path}/decide`, 'POST', { allow: true }, t.userHeaders)).ok).toBe(true);
  const status = (await (await t.request(path)).json()) as { expiresAt: string };
  const [after] = await db.owner<{ stamp: Date }[]>`select clock_timestamp() as stamp`;
  if (!before || !after) throw new Error('Missing database clock sample');
  expect(Date.parse(status.expiresAt)).toBeGreaterThanOrEqual(before.stamp.getTime() + 600000);
  expect(Date.parse(status.expiresAt)).toBeLessThanOrEqual(after.stamp.getTime() + 600000);
  const redeem = () =>
    t.request(
      `/v1/job-plans/${id}/archive`,
      'POST',
      {},
      { ...t.cliHeaders, 'x-retainer-approval': approval.id },
    );
  const results = await Promise.all([redeem(), redeem()]);
  expect(
    results.map((r) => r.status).sort(),
    (await Promise.all(results.map((r) => r.text()))).join('\n'),
  ).toEqual([200, 409]);
});

it('queues a server-built remote screen link and rejects an unverified mailbox', async () => {
  const t = await fixture();
  const screen = { screen: 'job-plan approve', target: randomUUID(), version: randomUUID() };
  const request = () =>
    t.request('/account/cli/remote-links', 'POST', { screen, reason: 'Review these changes' });
  const expected = `${ORIGIN}/app/w/${t.workspace.slug}/jobs/plans/${screen.target}?version=${screen.version}`;
  expect(await (await request()).json()).toEqual({ url: expected });
  expect(await db.owner`select recipient,link from cli_mail where recipient=${t.email}`).toEqual([
    { recipient: t.email, link: expected },
  ]);
  await db.owner`update users set email_verified=false where id=${t.person.userId}`;
  expect((await request()).status).toBe(403);
  expect(await db.owner`select id from cli_mail where recipient=${t.email}`).toHaveLength(1);
});

it('rolls back remote approvals without mail and expires emailed requests after twelve hours', async () => {
  const t = await fixture();
  const body = { workspaceIds: [t.workspace.id], reason: 'Review outstanding changes' };
  const headers = {
    ...t.cliHeaders,
    'content-type': 'application/json',
    'x-retainer-remote': '1',
    'x-retainer-cli-reason': 'reason=Clean+up',
  };
  const noMail = startAccountsApp(db);
  const disabled = await noMail.accounts.request(`${ORIGIN}/account/cli/approvals`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  expect(await disabled.json()).toMatchObject({ error: { code: 'email_not_configured' } });
  expect(
    await db.owner`select id from cli_approvals where workspace_id=${t.workspace.id}`,
  ).toHaveLength(0);
  const elevation = await t.request('/account/cli/approvals', 'POST', body, headers);
  expect(elevation.status).toBe(201);
  const { id } = (await elevation.json()) as { id: string };
  await db.owner`update cli_approvals set created_at=created_at-interval '12 hours', expires_at=expires_at-interval '12 hours' where id=${id}`;
  const closed = await t.request(
    `/account/cli/approvals/${id}/decide`,
    'POST',
    { allow: true },
    t.userHeaders,
  );
  expect(await closed.json()).toMatchObject({ error: { code: 'approval_closed' } });
  const click = await t.request(
    `/account/workspaces/${t.workspace.id}`,
    'DELETE',
    { name: t.workspace.name },
    headers,
  );
  expect(await click.json()).toMatchObject({ error: { code: 'person_required' } });
  const mail = await db.owner<
    { body: string }[]
  >`select body from cli_mail where recipient=${t.email} order by due_at`;
  expect(mail.map((row) => row.body)).toEqual([
    expect.stringContaining(body.reason),
    expect.stringContaining('Clean up'),
  ]);
});

async function unattendedFixture(empty = false) {
  const t = await fixture('owner', empty);
  const start = await t.request('/account/cli/approvals', 'POST', {
    workspaceIds: [t.workspace.id],
    unattended: true,
    reason: 'Review overnight',
  });
  expect(start.status, await start.clone().text()).toBe(201);
  const { id } = (await start.json()) as { id: string };
  const path = `/account/cli/approvals/${id}`;
  const approval = await t.request(path);
  expect(await approval.json()).toMatchObject({
    mode: 'unattended',
    action: { arguments: { minutes: 120, reason: 'Review overnight', unattended: true } },
  });
  const refused = await t.request(path + '/decide', 'POST', { allow: true }, t.userHeaders);
  expect(await refused.json()).toMatchObject({ error: { code: 'passkey_required' } });
  // The browser suite approves with a real WebAuthn assertion. Start these domain tests at that committed state.
  await db.owner.begin(async (tx) => {
    await tx`update cli_approvals set status='approved',decided_at=now(),decided_by=${t.person.userId},expires_at=now()+interval '2 hours' where id=${id}`;
    await tx`insert into cli_windows(approval_id,recipient,origin) values(${id},${t.email},${ORIGIN})`;
  });
  return { ...t, window: id, path };
}

it('requires a workspace, a reason and configured email for unattended elevation', async () => {
  const t = await fixture();
  for (const fields of [
    { organizationId: t.workspace.organizationId, reason: 'Review' },
    { workspaceIds: [t.workspace.id] },
    { workspaceIds: [t.workspace.id], minutes: 721, reason: 'Review' },
  ]) {
    const r = await t.request(
      '/account/cli/approvals',
      'POST',
      { ...fields, unattended: true },
      { authorization: t.cliHeaders.authorization },
    );
    expect(r.ok).toBe(false);
  }
  const r = await startAccountsApp(db).accounts.request(ORIGIN + '/account/cli/approvals', {
    method: 'POST',
    headers: { ...t.cliHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ workspaceIds: [t.workspace.id], unattended: true, reason: 'No mail' }),
  });
  expect(await r.json()).toMatchObject({ error: { code: 'email_not_configured' } });
});

it('requires separate approval for durable credentials, ownership, service consent and organization changes', async () => {
  const t = await unattendedFixture();
  const id = randomUUID();
  const org = `/account/organizations/${t.workspace.organizationId}`;
  const otherEmail = `second-${randomUUID()}@example.test`;
  const other = await app.signIn({ email: otherEmail });
  await setOrganizationMember(db.owner, {
    organization: t.workspace.organizationId,
    email: otherEmail,
    role: 'member',
  });
  const target = org + '/members/' + other.userId;
  const orgHeaders = { authorization: t.cliHeaders.authorization };
  expect(
    await (await t.request(target, 'PATCH', { role: 'owner' }, orgHeaders)).json(),
  ).toMatchObject({ error: { code: 'person_required' } });
  await setOrganizationMember(db.owner, {
    organization: t.workspace.organizationId,
    email: otherEmail,
    role: 'owner',
  });
  expect(await (await t.request(target, 'DELETE', undefined, orgHeaders)).json()).toMatchObject({
    error: { code: 'person_required' },
  });

  for (const [path, body] of [
    [`/account/workspaces/${t.workspace.id}/keys`, { name: 'New key', access: 'read' }],
    [org + '/invitations', { email: 'owner@example.test', role: 'owner', workspaces: [] }],
  ] as const)
    expect(
      await (
        await t.request(path, 'POST', body, { authorization: t.cliHeaders.authorization })
      ).json(),
    ).toMatchObject({ error: { code: 'person_required' } });
  expect(
    await (
      await t.request('/account/cli/approvals', 'POST', {
        workspaceIds: [t.workspace.id],
        unattended: true,
        reason: 'Another window',
      })
    ).json(),
  ).toMatchObject({ url: expect.any(String) });
  for (const [method, path] of [
    ['POST', '/account/oauth/consent'],
    ['POST', '/account/passkeys/change-options'],
    ['DELETE', org],
    ['POST', `/v1/job-plans/${id}/versions/${id}/consent`],
    ['POST', `/v1/job-plans/${id}/versions/${id}/withdraw`],
    ['POST', `/v1/extensions/${id}/connections`],
  ] as const)
    expect((await t.request(path, method, {})).status, path).toBe(403);
  expect(await db.owner`select id from cli_notices where window_id=${t.window}`).toHaveLength(0);
});

it('records the committed outcome when an unattended schema approval becomes stale', async () => {
  const t = await unattendedFixture();
  const key = await createApiKey(db.owner, {
    workspace: t.workspace.id,
    name: 'Schema proposer',
    actor: { type: 'agent', id: 'test' },
    scopes: ['schema:write'],
  });
  async function propose(name: string) {
    const proposed = await t.request(
      '/v1/schema/changes',
      'POST',
      {
        operations: [{ op: 'rename_field', object: 'company', field: 'name', name }],
      },
      { authorization: `Bearer ${key.key}` },
    );
    expect(proposed.status, await proposed.clone().text()).toBe(202);
    return ((await proposed.json()) as { change: { id: string } }).change.id;
  }
  const first = await propose('registeredName');
  const stale = await propose('legalName');
  const decide = (id: string) => t.request(`/v1/schema/changes/${id}/approve`, 'POST');
  expect((await decide(first)).status).toBe(200);
  const failed = await decide(stale);
  expect(failed.status).toBe(409);
  expect(await failed.json()).toMatchObject({ status: 'failed', change: { id: stale } });
  expect(
    await db.owner`select kind,detail from cli_notices where window_id=${t.window} order by id`,
  ).toEqual([
    { kind: 'Approved schema changes', detail: expect.stringContaining(first) },
    { kind: 'Failed schema changes', detail: expect.stringContaining(stale) },
  ]);
});

it('reports unattended schema request outcomes and skips no-op notices', async () => {
  const t = await unattendedFixture();
  const field = { name: 'cliNotes', label: 'CLI notes', type: 'text' };
  const request = (operations: unknown[]) =>
    t.request('/v1/schema/changes', 'POST', { operations });
  const add = await request([{ op: 'create_field', object: 'company', field }]);
  expect(add.status).toBe(200);
  const applied = (await add.json()) as { change: { id: string } };
  const unchanged = await request([]);
  expect(await unchanged.json()).toMatchObject({ status: 'unchanged' });
  const rename = await request([
    { op: 'rename_field', object: 'company', field: field.name, name: 'cliDetails' },
  ]);
  expect(rename.status).toBe(202);
  const proposed = (await rename.json()) as { change: { id: string } };
  expect(
    await db.owner`select kind,detail,workspace_path from cli_notices where window_id=${t.window} order by id`,
  ).toEqual([
    {
      kind: 'Applied schema changes',
      detail: expect.stringContaining(applied.change.id),
      workspace_path: 'schema',
    },
    {
      kind: 'Proposed schema changes',
      detail: expect.stringContaining(proposed.change.id),
      workspace_path: 'schema',
    },
  ]);
});

it('returns structured notice arguments while preserving legacy history and email text', async () => {
  const t = await unattendedFixture();
  const created = await t.request('/v1/objects/company/records', 'POST', {
    values: { name: 'דנה Levi' },
  });
  expect(created.status).toBe(201);
  await db.owner`insert into cli_notices(window_id, kind, detail, undo, urgent) values(${t.window}, 'Old historical kind', 'Old historical detail', 'Old historical undo', false)`;
  const changed = await t.request(`/account/workspaces/${t.workspace.id}`, 'PATCH', {
    name: 'דנה Acme Q4',
  });
  expect(changed.status).toBe(200);
  const browser = await t.request(t.path, 'GET', undefined, t.userHeaders);
  expect(browser.status).toBe(200);
  expect(await browser.json()).toMatchObject({
    history: [
      {
        kind: 'Renamed workspace',
        presentation: {
          event: { type: 'renamed_workspace', after: 'דנה Acme Q4' },
          undo: {
            kind: 'command',
            command: expect.stringContaining(`--workspace ${t.workspace.id}`),
          },
        },
      },
      {
        kind: 'Old historical kind',
        detail: 'Old historical detail',
        undo: 'Old historical undo',
        presentation: null,
      },
      {
        kind: 'Created records',
        presentation: {
          event: { type: 'created_records', target: 'company' },
          undo: { kind: 'irreversible' },
        },
      },
    ],
  });
});

it('reports an unattended template request as a proposal', async () => {
  const t = await unattendedFixture(true);
  const response = await t.request('/v1/templates/sales/apply', 'POST');
  expect(response.status).toBe(200);
  const proposed = (await response.json()) as { status: string; change: { id: string } };
  expect(proposed.status).toBe('proposed');
  expect(
    await db.owner`select kind,detail,workspace_path from cli_notices where window_id=${t.window}`,
  ).toEqual([
    {
      kind: 'Proposed schema changes',
      detail: expect.stringContaining(proposed.change.id),
      workspace_path: 'schema',
    },
  ]);
});

it.each(['account', 'record'] as const)(
  'fences an unattended %s change behind its domain lock',
  async (area) => {
    const t = await unattendedFixture();
    const company = await t.request('/v1/objects/company/records', 'POST', {
      values: { name: 'Before' },
    });
    expect(company.status).toBe(201);
    const { id, record } = (await company.json()) as {
      id: string;
      record: { createdBy: { type: string } };
    };
    expect(record.createdBy.type).toBe('agent');
    const before = await db.owner`select id from cli_notices where window_id=${t.window}`;
    const held = await holdLock(db, (tx) =>
      area === 'account'
        ? tx`select id from workspaces where id=${t.workspace.id} for no key update`
        : tx`select id from records where id=${id} for update`,
    );
    const pending = Promise.resolve(
      area === 'account'
        ? t.request(`/account/workspaces/${t.workspace.id}`, 'PATCH', { name: 'Too late' })
        : t.request(`/v1/records/${id}`, 'PATCH', { values: { name: 'Too late' } }),
    );
    try {
      await lockWaiters(db, 1);
      expect((await t.request(t.path + '/end', 'POST')).status).toBe(204);
    } finally {
      await held.release();
    }
    expect(await (await pending).json()).toMatchObject({ error: { code: 'elevation_required' } });
    expect(await db.owner`select id from cli_notices where window_id=${t.window}`).toEqual(before);
    expect(
      await db.owner`select id from workspaces where id=${t.workspace.id} and name='Too late'`,
    ).toHaveLength(0);
    expect(await db.owner`select id from records where id=${id} and label='Too late'`).toHaveLength(
      0,
    );
  },
);

it('groups dismissed duplicates and sends a final summary on expiry, retrying failed delivery', async () => {
  const t = await unattendedFixture();
  const ids: string[] = [];
  for (const name of ['Acme North', 'Acme South', 'Acme West']) {
    const r = await t.request('/v1/objects/company/records', 'POST', { values: { name } });
    expect(r.status, await r.clone().text()).toBe(201);
    ids.push(((await r.json()) as { id: string }).id);
  }
  ids.sort();
  for (const id of ids.slice(1)) {
    const [suggestion] = await db.owner<
      { id: string }[]
    >`insert into merge_suggestions(workspace_id,record_a_id,record_b_id,reason,status)
      values(${t.workspace.id},${ids[0] ?? ''},${id},'test','pending') returning id`;
    if (!suggestion) throw new Error('missing suggestion');
    const r = await t.request(`/v1/review/merges/${suggestion.id}/dismiss`, 'POST', {});
    expect(r.ok, await r.clone().text()).toBe(true);
  }
  await db.owner`update cli_approvals set expires_at=now()-interval '1 second' where id=${t.window}`;
  const control = db.connect({ role: 'retainer_control' });
  await expect(
    deliverMail(
      control,
      async () => {
        throw new Error('SMTP offline');
      },
      Date.now() + 1500,
    ),
  ).rejects.toThrow('SMTP offline');
  await db.owner`update cli_mail set due_at=now() where recipient=${t.email} and sent_at is null`;
  const messages: string[] = [];
  await deliverMail(
    control,
    async (mail) => {
      if (mail.recipient === t.email) messages.push(mail.body);
    },
    Date.now() + 1500,
  );
  expect(messages).toHaveLength(2);
  for (const body of messages) {
    expect(body).toContain('Dismissed duplicate suggestions: 2');
    expect(body).toContain('Created records: 3');
    expect(body).toContain("This can't be undone");
  }
});

type Window = { id: string; status?: string; expiresAt: string; endsAt?: string };
/** Opens windows for the workspaces the way a person does, and returns the first. */
async function openWindow(t: Awaited<ReturnType<typeof fixture>>, workspaceIds = [t.workspace.id]) {
  const started = await t.request('/account/cli/approvals', 'POST', { workspaceIds });
  expect(started.status, await started.clone().text()).toBe(201);
  const { id } = (await started.json()) as Window;
  const path = `/account/cli/approvals/${id}`;
  const decided = await t.request(`${path}/decide`, 'POST', { allow: true }, t.userHeaders);
  expect(decided.status, await decided.clone().text()).toBe(200);
  return (await (await t.request(path)).json()) as Window;
}
const minutesUntil = (at: string | Date | 0) => (new Date(at).getTime() - Date.now()) / 60_000;

it('keeps a window open while it is used, up to eight hours', async () => {
  const t = await fixture();
  const window = await openWindow(t);
  expect(minutesUntil(window.expiresAt)).toBeCloseTo(60, 0);
  expect(minutesUntil(window.endsAt ?? 0)).toBeCloseTo(480, 0);
  const left = async () => {
    const [row] = await db.owner<
      { expires_at: Date }[]
    >`select expires_at from cli_approvals where id=${window.id}`;
    return minutesUntil(row?.expires_at ?? 0);
  };
  const change = async (name: string) => {
    const proposed = await t.request(
      '/v1/schema/changes',
      'POST',
      { operations: [{ op: 'delete_field', object: 'deal', field: name }] },
      t.cliHeaders,
    );
    const body = (await proposed.json()) as { change: { id: string } };
    return t.request(`/v1/schema/changes/${body.change.id}/reject`, 'POST');
  };
  const [field] = await db.owner<{ name: string }[]>`select f.name from fields f
    join object_types o on o.id=f.object_type_id where o.workspace_id=${t.workspace.id}
    and o.name_singular='deal' and not f.is_protected and f.name='amount'`;
  const name = field?.name ?? 'amount';

  // A decision in the workspace, and one in the account, each move the end.
  await db.owner`update cli_approvals set expires_at=now()+interval '5 minutes' where id=${window.id}`;
  expect((await t.request('/account')).status).toBe(200);
  expect(await left(), 'reading does not use the window').toBeLessThan(6);
  expect((await change(name)).status).toBe(200);
  expect(await left()).toBeCloseTo(60, 0);
  await db.owner`update cli_approvals set expires_at=now()+interval '5 minutes' where id=${window.id}`;
  const email = `${randomUUID()}@example.test`;
  const member = await app.signIn({ email, name: 'New member' });
  await setOrganizationMember(db.owner, {
    organization: t.workspace.organizationId,
    email,
    role: 'member',
  });
  const added = await t.request(
    `/account/workspaces/${t.workspace.id}/members/${member.userId}`,
    'PUT',
    { role: 'viewer' },
  );
  expect(added.status, await added.clone().text()).toBeLessThan(300);
  expect(await left()).toBeCloseTo(60, 0);

  // Decisions made at the same moment share the window's row. They still keep it open.
  for (const decide of [
    () => change(name),
    () => t.request(`/account/workspaces/${t.workspace.id}`, 'PATCH', { name: 'Same moment' }),
  ]) {
    await db.owner`update cli_approvals set expires_at=now()+interval '5 minutes' where id=${window.id}`;
    const other = await holdLock(
      db,
      (tx) => tx`select id from cli_approvals where id=${window.id} for share`,
    );
    const decision = decide();
    await lockWaiters(db, 1);
    await other.release();
    expect((await decision).status).toBe(200);
    expect(await left()).toBeCloseTo(60, 0);
  }

  // The eight hours are the limit, however much it is used.
  await db.owner`update cli_approvals set expires_at=now()+interval '5 minutes',
    ends_at=now()+interval '20 minutes' where id=${window.id}`;
  expect((await change(name)).status).toBe(200);
  expect(await left()).toBeCloseTo(20, 0);
  // Not used for an hour: it has ended.
  await db.owner`update cli_approvals set expires_at=now()-interval '1 second' where id=${window.id}`;
  expect(await (await change(name)).json()).toMatchObject({
    error: { code: 'elevation_required' },
  });
});

it('returns the open window instead of asking again', async () => {
  const t = await fixture();
  const window = await openWindow(t);
  // A second agent on the same login gets the same window.
  const again = await t.request('/account/cli/approvals', 'POST', {
    workspaceIds: [t.workspace.id],
    reason: 'Another task',
  });
  expect(await again.json()).toMatchObject({ id: window.id, status: 'approved' });
  // Asking again keeps it open for another hour, and one near its limit is not offered.
  const ends = (idle: string, limit: string) => db.owner`update cli_approvals
    set expires_at=now()+${idle}::interval, ends_at=now()+${limit}::interval where id=${window.id}`;
  const ask = async () =>
    (await (
      await t.request('/account/cli/approvals', 'POST', { workspaceIds: [t.workspace.id] })
    ).json()) as Window;
  await ends('2 minutes', '5 hours');
  const kept = await ask();
  expect(kept.id).toBe(window.id);
  expect(minutesUntil(kept.expiresAt)).toBeCloseTo(60, 0);
  await ends('5 minutes', '5 minutes');
  expect((await ask()).id).not.toBe(window.id);
  await ends('60 minutes', '5 hours');
  // Another login has none, and an ended window does not count.
  const other = await t.signIn();
  const headers = { ...t.cliHeaders, authorization: `Bearer ${other.access_token}` };
  const body = { workspaceIds: [t.workspace.id] };
  const asked = await t.request('/account/cli/approvals', 'POST', body, headers);
  expect(await asked.json()).toMatchObject({ url: expect.any(String) });
  expect((await t.request(`/account/cli/approvals/${window.id}/end`, 'POST')).status).toBe(204);
  const fresh = (await (await t.request('/account/cli/approvals', 'POST', body)).json()) as {
    id: string;
    url?: string;
  };
  expect(fresh.url).toBeDefined();
  expect(fresh.id).not.toBe(window.id);
});

it('covers several workspaces with one approval, and only those named', async () => {
  const t = await fixture();
  const add = (name: string) =>
    createWorkspace(db.owner, {
      name,
      slug: `extra-${randomUUID().slice(0, 8)}`,
      organization: t.workspace.organizationId as string,
      template: 'sales',
    });
  const [support, legal] = [await add('Support'), await add('Legal')];
  const headers = { authorization: t.cliHeaders.authorization };
  const ids = [t.workspace.id, support.id];
  const started = await t.request('/account/cli/approvals', 'POST', { workspaceIds: ids }, headers);
  const { id } = (await started.json()) as Window;
  const path = `/account/cli/approvals/${id}`;
  expect(await (await t.request(path, 'GET', undefined, headers)).json()).toMatchObject({
    workspaces: expect.arrayContaining(ids.map((id) => expect.objectContaining({ id }))),
  });
  expect((await t.request(`${path}/decide`, 'POST', { allow: true }, t.userHeaders)).status).toBe(
    200,
  );
  const rename = async (workspace: string) =>
    (await t.request(`/account/workspaces/${workspace}`, 'PATCH', { name: 'Renamed' }, headers))
      .status;
  expect(await rename(t.workspace.id)).toBe(200);
  expect(await rename(support.id)).toBe(200);
  expect(await rename(legal.id)).toBe(403);
  // Only the one without a window is asked for.
  const more = await t.request(
    '/account/cli/approvals',
    'POST',
    { workspaceIds: [...ids, legal.id] },
    headers,
  );
  const { id: next } = (await more.json()) as Window;
  expect(await db.owner`select workspace_id from cli_approvals where id=${next}`).toEqual([
    { workspace_id: legal.id },
  ]);
  // Ending one leaves the other.
  expect((await t.request(`${path}/end`, 'POST', undefined, headers)).status).toBe(204);
  expect([await rename(t.workspace.id), await rename(support.id)].sort()).toEqual([200, 403]);
});

it('never lets a decision through after the person ends the window, while others use it', async () => {
  const t = await fixture();
  for (let round = 0; round < 3; round++) {
    const window = await openWindow(t);
    await db.owner`update cli_approvals set expires_at=now()+interval '5 minutes' where id=${window.id}`;
    const rename = (name: string) =>
      t.request(`/account/workspaces/${t.workspace.id}`, 'PATCH', { name });
    const results = await Promise.all([
      rename('One'),
      rename('Two'),
      t.request(`/account/cli/approvals/${window.id}/end`, 'POST'),
      rename('Three'),
    ]);
    expect(results[2]?.status).toBe(204);
    for (const at of [0, 1, 3]) expect([200, 403]).toContain(results[at]?.status);
    const [row] = await db.owner`select status from cli_approvals where id=${window.id}`;
    expect(row).toEqual({ status: 'ended' });
    expect((await rename('After')).status).toBe(403);
  }
});

it('lets the CLI make, publish and share pages without a person’s trust', async () => {
  const t = await fixture('editor');
  const json = async <T = any>(path: string, method = 'GET', body?: unknown) => {
    const response = await t.request(`/v1${path}`, method, body);
    return { status: response.status, body: (await response.json()) as T };
  };
  const made = await json('/pages', 'POST', { title: 'Survey', html: '<p>Hi' });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const page = `/pages/${made.body.id}`;
  expect((await json(page, 'PATCH', { revision: 1, title: 'Two' })).body.revision).toBe(2);
  expect((await json(`${page}/preview`, 'POST', {})).status).toBe(201);
  expect((await json(`${page}/publish`, 'POST', { revision: 2 })).body.state).toBe('published');
  const link = await json(`${page}/share`, 'POST', {});
  expect(link.body.url).toContain('https://pages.test/p/');
  expect((await json(`${page}/use-version`, 'POST', { version: 1 })).status).toBe(200);
  expect((await json(`${page}/links`)).body.items).toHaveLength(1);
  expect((await json(`/page-links/${link.body.id}/stop`, 'POST', {})).status).toBe(200);
  expect((await json(`/page-submissions?page=${made.body.id}`)).body.items).toEqual([]);

  await setWorkspaceMember(db.owner, {
    workspace: t.workspace.id,
    email: t.email,
    role: 'viewer',
  });
  expect((await json(page)).status).toBe(200);
  expect((await json(`${page}/preview`, 'POST', {})).status).toBe(201);
  for (const [path, method, body] of [
    [`${page}/share`, 'POST', {}],
    ['/pages', 'POST', { title: 'x', html: 'x' }],
    [`${page}/unpublish`, 'POST', {}],
    [page, 'DELETE'],
  ] as const)
    expect((await json(path, method, body)).status, `${method} ${path}`).toBe(403);
});

it.each([false, true])('pushes and pulls a page with its files (unattended: %s)', async (alone) => {
  const t = alone ? await unattendedFixture() : await fixture('editor');
  // The client the CLI makes, with its own login.
  const api = new RetainerClient({
    baseUrl: ORIGIN,
    apiKey: t.login.access_token,
    fetch: (async (input, init) => {
      const request = new Request(input, init);
      request.headers.set('x-retainer-workspace', t.workspace.id);
      return app.api.fetch(request);
    }) as typeof fetch,
  });
  const dir = await mkdtemp(join(tmpdir(), 'retainer-cli-page-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'page.json'), '{"title":"Plan"}');
  await writeFile(join(dir, 'index.html'), '<link rel="stylesheet" href="look.css">');
  await writeFile(join(dir, 'look.css'), 'p{}');
  const { id } = await pushPage(api, dir, {});
  await rm(join(dir, 'look.css'));
  await pullPage(api, id, dir, {});
  expect(await readFile(join(dir, 'look.css'), 'utf8')).toBe('p{}');
  if ('window' in t)
    expect(
      await db.owner`select kind from cli_notices where window_id=${String(t.window)}`,
    ).toEqual([{ kind: 'Changed pages' }]);

  await setWorkspaceMember(db.owner, {
    workspace: t.workspace.id,
    email: t.email,
    role: 'viewer',
  });
  if (!alone) expect((await t.request('/v1/files/intents', 'POST', {})).status).toBe(403);
});

it('lets the CLI read WhatsApp chats, and use the switch only when an Admin trusts it', async () => {
  const t = await fixture();
  const page = '/v1/whatsapp-chats/page';
  expect((await t.request(page)).status).toBe(200);
  expect((await t.request('/v1/whatsapp-chats')).status).toBe(409);
  expect((await t.request(page, 'PUT', { on: false })).status).toBe(403);
  await db.owner`update cli_logins set trusted_at=now() where user_id=${t.person.userId}`;
  const number = '+12025550123';
  await assignCustomerNumber(db.owner, {
    number,
    providerId: `PN${randomUUID().replaceAll('-', '')}`,
    workspace: t.workspace.id,
    confirmWorkspace: t.workspace.id,
  });
  await setCustomerNumberWhatsApp(db.owner, number, true);
  await saveReceived(db.owner, {
    to: number,
    from: '+12025550141',
    sid: `SM${randomUUID()}`,
    body: 'Are you open?',
    at: new Date(),
  });
  expect((await t.request(page, 'PUT', { on: true })).status).toBe(200);
  const list = (await (await t.request('/v1/whatsapp-chats')).json()) as any;
  expect(list.chats).toMatchObject([{ number, contact: { phone: '+12025550141' } }]);
  const chat = await t.request(`/v1/whatsapp-chats/${list.chats[0].id}`);
  expect(await chat.json()).toMatchObject({ messages: [{ text: 'Are you open?' }] });
  const off = await t.request(page, 'PUT', { on: false });
  expect(await off.json()).toMatchObject({
    on: false,
    changedBy: { type: 'user', id: t.person.userId, via: expect.stringContaining('CLI') },
  });
});

it('records what unattended work does with pages, without any address', async () => {
  const t = await unattendedFixture();
  const json = async (path: string, method = 'GET', body?: unknown) =>
    (await (await t.request(`/v1${path}`, method, body)).json()) as any;
  const { id } = await json('/pages', 'POST', { title: 'Survey', html: '<p>Hi' });
  await json(`/pages/${id}/publish`, 'POST', { revision: 1 });
  const link = await json(`/pages/${id}/share`, 'POST', {});
  await json(`/pages/${id}/preview`, 'POST', {});
  await json(`/page-links/${link.id}/stop`, 'POST', {});
  const notices = await db.owner<{ kind: string; detail: string }[]>`
    select kind, detail from cli_notices where window_id=${t.window} order by created_at, id`;
  expect(notices.map(({ kind }) => kind).sort()).toEqual([
    'Changed pages',
    'Changed pages',
    'Changed pages',
    'Changed pages',
  ]);
  expect(JSON.stringify(notices)).not.toContain('/p/');
});
