import { randomBytes, randomUUID } from 'node:crypto';
import { decodeJwt } from 'jose';
import { beforeAll, expect, it } from 'vitest';
import { createJobsApi } from '../../src/api/routes/jobs-service.js';
import { createApiKey } from '../../src/auth/keys.js';
import { CustomerAgents } from '../../src/customer-agents/service.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { Jobs } from '../../src/jobs/service.js';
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

const db = useTestDatabase();
let app: AccountsTestApp;
beforeAll(async () => {
  const { tokens } = await testRunTokens();
  const sql = db.connect({ role: 'retainer_app' });
  const catalog = new ExtensionCatalog().runtime;
  const jobs = new Jobs(sql, { catalog, approvalSecret: 'cli-tests' });
  app = startAccountsApp(db, {
    jobs: createJobsApi(sql, jobs, { catalog, model: false, agent: false }),
    runTokens: tokens,
    mail: true,
    routines: { available: true },
    fetchClientMetadata,
    agent: {
      runtimeSecret: RUNTIME_SECRET,
      readStoreUrl: db.url,
      upstream: 'http://agent.invalid',
    },
  });
});

const redir = 'http://127.0.0.1:58374/callback';
async function fixture(role: 'owner' | 'editor' | 'viewer' = 'owner') {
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
    template: 'sales',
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

const customerAgentBuild = async (t: Awaited<ReturnType<typeof fixture>>) => {
  const agents = new CustomerAgents(db.connect({ role: 'retainer_app' }), {
    accounts: true,
    catalog: new ExtensionCatalog().runtime,
  });
  const { objects } = await agents.capabilities({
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
    feature: 'customer_agent',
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
  'lets an unelevated CLI login of an %s prepare a customer agent that only the browser can keep',
  async (role) => {
    const t = await fixture(role);
    const res = await t.request('/v1/builds', 'POST', await customerAgentBuild(t));
    const prepared = (await res.json()) as { draftId: string };
    expect(res.status, JSON.stringify(prepared)).toBe(200);
    expect(prepared).toMatchObject({ ok: true, feature: 'customer_agent' });
    const review = `/v1/builds/${prepared.draftId}`;
    expect(await (await t.request(`${review}/status`)).json()).toEqual({ status: 'pending' });

    // Elevation opens neither route.
    const approval = await t.request('/account/cli/approvals', 'POST', {
      workspaceId: t.workspace.id,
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
      await db.owner`select id from customer_agents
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
    const publish = await t.request(`/v1/customer-agents/${savedId}/publish`, 'POST', {
      proposalId: revision,
    });
    expect(publish.status).toBe(403);
    expect(
      await db.owner`select id from customer_agents
      where id = ${savedId} and active_version_id is null`,
    ).toHaveLength(1);
  },
);

it('refuses a customer agent prepared through the CLI login of a viewer', async () => {
  const t = await fixture('viewer');
  const res = await t.request('/v1/builds', 'POST', await customerAgentBuild(t));
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({
    error: { code: 'forbidden', message: 'Customer agents require workspace write access' },
  });
  expect(
    await db.owner`select id from feature_build_drafts
    where workspace_id = ${t.workspace.id}`,
  ).toHaveLength(0);
});

it('refuses a customer agent when its editor becomes a viewer before the revision is stored', async () => {
  const t = await fixture('editor');
  const build = await customerAgentBuild(t);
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
    workspaceId: t.workspace.id,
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

it('attributes elevated CLI data writes to the login and rejects a downgrade while waiting on a record', async () => {
  const t = await fixture('editor');
  const records = '/v1/objects/company/records';
  const userHeaders = { ...t.userHeaders, 'x-retainer-workspace': t.workspace.id };
  const denied = await t.request(records, 'POST', { values: { name: 'No elevation' } });
  expect(await denied.json()).toMatchObject({ error: { code: 'elevation_required' } });
  const elevation = await t.request('/account/cli/approvals', 'POST', {
    workspaceId: t.workspace.id,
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

  const original = await t.request(records, 'POST', { values: { name: 'Original' } });
  expect(original.status).toBe(201);
  const { id, record } = (await original.json()) as { id: string; record: { createdBy: unknown } };
  expect(record.createdBy).toMatchObject({
    type: 'agent',
    id: `cli:${decodeJwt(t.login.access_token).cli_login}`,
  });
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
  expect(await (await blocked).json()).toMatchObject({ error: { code: 'elevation_required' } });
  expect(
    await db.owner`select id from records where workspace_id=${t.workspace.id} and label='Expired before publication'`,
  ).toHaveLength(0);
  await db.owner`update cli_approvals set expires_at=clock_timestamp()+interval '5 minutes' where id=${approval}`;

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
  expect(await (await pending).json()).toMatchObject({ error: { code: 'elevation_required' } });
  expect(
    await db.owner`select 1 from field_assertions where record_id=${id} and value='"After downgrade"'::jsonb`,
  ).toHaveLength(0);
  expect((await t.request(path)).status).toBe(200);
});

async function approvedRoutine(
  t: Awaited<ReturnType<typeof fixture>>,
  kind: 'manual' | 'enrollment',
) {
  const headers = { ...t.userHeaders, 'x-retainer-workspace': t.workspace.id };
  const source = {
    manifest: {
      when: {
        kind,
        object: 'company',
        ...(kind === 'enrollment' ? { events: ['conversation'] } : {}),
      },
      uses: { tools: [], model: false },
    },
    code: 'export async function main() {}',
  };
  const check = await t.request('/v1/routines/validate?wait=0', 'POST', source);
  expect(check.status).toBe(200);
  const { jobId, sourceId } = (await check.json()) as { jobId: string; sourceId: string };
  await db.owner`update routine_runs set status='succeeded',finished_at=clock_timestamp(),
    output=jsonb_build_object('valid',true,'typesFingerprint',input->>'typesFingerprint')
    where id=${jobId} and mode='check'`;
  const proposal = await t.request(
    '/v1/routines',
    'POST',
    {
      sourceId,
      name: 'Review company',
      description: 'Review the company',
      summary: 'Reads the company',
      report: { verdict: 'full', gaps: [] },
    },
    headers,
  );
  expect(proposal.status).toBe(201);
  const { routineId, versionId } = (await proposal.json()) as {
    routineId: string;
    versionId: string;
  };
  expect(
    (
      await t.request(
        `/v1/routines/${routineId}/versions/${versionId}/approve`,
        'POST',
        {},
        headers,
      )
    ).status,
  ).toBe(200);
  const created = await t.request(
    '/v1/objects/company/records',
    'POST',
    { values: { name: 'Target company' } },
    headers,
  );
  const { id } = (await created.json()) as { id: string };
  return { headers, routineId, versionId, id, recordIds: [id] };
}

it('binds a prepared run to the account reviewer and fences explicit CLI execution', async () => {
  const t = await fixture();
  const { headers, routineId, versionId, id, recordIds } = await approvedRoutine(t, 'manual');
  const prepared = await t.request('/v1/routine-actions', 'POST', {
    kind: 'run',
    routineId,
    recordIds,
  });
  expect(prepared.status).toBe(200);
  const { actionId } = (await prepared.json()) as { actionId: string };
  const review = `/v1/routine-actions/${actionId}`;
  expect((await t.request(review)).status).toBe(403);
  expect(await (await t.request(review, 'GET', undefined, headers)).json()).toMatchObject({
    versionId,
    status: 'pending',
    records: [{ id }],
  });
  const other = await app.signIn({ email: 'routine-action-reviewer@example.test' });
  await setOrganizationMember(db.owner, {
    organization: t.workspace.organizationId ?? '',
    email: 'routine-action-reviewer@example.test',
    role: 'member',
  });
  await setWorkspaceMember(db.owner, {
    workspace: t.workspace.id,
    email: 'routine-action-reviewer@example.test',
    role: 'admin',
  });
  const otherHeaders = { ...headers, cookie: other.cookie };
  expect((await t.request(review, 'GET', undefined, otherHeaders)).status).toBe(404);
  expect((await t.request(`${review}/confirm`, 'POST', {}, otherHeaders)).status).toBe(404);

  const direct = `/v1/routines/${routineId}/run`;
  expect((await t.request(direct, 'POST', { recordIds })).status).toBe(400);
  const directHeaders = { ...t.cliHeaders, 'idempotency-key': randomUUID() };
  const execute = () =>
    t.request(direct, 'POST', { recordIds, expectedVersionId: versionId }, directHeaders);
  expect(await (await execute()).json()).toMatchObject({ error: { code: 'elevation_required' } });
  const elevation = await t.request('/account/cli/approvals', 'POST', {
    workspaceId: t.workspace.id,
  });
  const approval = (await elevation.json()) as { id: string };
  expect(
    (
      await t.request(
        `/account/cli/approvals/${approval.id}/decide`,
        'POST',
        { allow: true },
        t.userHeaders,
      )
    ).status,
  ).toBe(200);
  const ran = await execute();
  expect(ran.status).toBe(202);
  const receipt = (await ran.json()) as { runs: string[] };
  expect(await (await execute()).json()).toEqual(receipt);
  const [run] = await db.owner`select version_id,record_id,initiated_by,initiator_user_id
    from routine_runs where id=${receipt.runs[0] ?? ''}`;
  expect(run).toMatchObject({
    version_id: versionId,
    record_id: id,
    initiated_by: { type: 'agent' },
    initiator_user_id: null,
  });
  await db.owner`update cli_approvals set expires_at=clock_timestamp()-interval '1 second' where id=${approval.id}`;
  expect(await (await execute()).json()).toMatchObject({ error: { code: 'elevation_required' } });
  expect((await t.request(`${review}/confirm`, 'POST', {}, headers)).status).toBe(202);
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
    workspaceId: t.workspace.id,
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
  expect(body.error.code).toBe('confirmation_required');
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
    workspaceId: t.workspace.id,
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
  expect(await (await t.request(path, 'POST', { keep: b })).json()).toMatchObject({
    error: { code: 'elevation_required' },
  });
  const started = await t.request('/account/cli/approvals', 'POST', {
    workspaceId: t.workspace.id,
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
    target: { workspaceId: string } | { organizationId: string },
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

  const approval = await start({ workspaceId: t.workspace.id });
  expect((await t.request(workspace, 'PATCH', { name: 'Allowed' }, headers)).ok).toBe(true);
  expect((await changeRole('viewer')).status).toBe(204);
  expect(await (await t.request(approval, 'GET', undefined, headers)).json()).toMatchObject({
    status: 'ended',
  });
  await start({ workspaceId: t.workspace.id });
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
    expect(error.code).toBe('confirmation_required');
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
  const routine = `/v1/routines/${id}`;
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
    ['POST', '/v1/schema/changes'],
    ['DELETE', `/v1/records/${id}`],
    ['POST', '/v1/record-actions/confirm'],
    ['POST', `/v1/deletion-requests/${id}/approve`],
    ['POST', `/v1/deletion-requests/${id}/decline`],
    ['POST', `/v1/routine-actions/${id}/confirm`],
    ['POST', '/v1/views'],
    ['POST', `${routine}/versions/${id}/approve`],
    ['POST', '/v1/extensions'],
    ['POST', `${extension}/upgrade`],
    ['POST', `${extension}/configure`],
    ['POST', `${extension}/bindings`],
    ['PUT', '/v1/workspace/extension-ai'],
  ] as const;
  const assertDenied = async () => {
    for (const [method, path] of routes) {
      const result = await t.request(path, method, method === 'GET' ? undefined : {});
      expect(result.status, `${method} ${path}`).toBe(403);
    }
  };
  await assertDenied();
  const response = await t.request('/account/cli/approvals', 'POST', {
    workspaceId: t.workspace.id,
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
  expect((await t.request(`${path}/decide`, 'POST', { allow: true }, t.userHeaders)).ok).toBe(true);
  const status = (await (await t.request(path)).json()) as { expiresAt: string };
  expect(Date.parse(status.expiresAt) - Date.now()).toBeLessThanOrEqual(600000);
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

it('archives only the routine on the approved click and leaves failed redemption unused', async () => {
  const t = await fixture();
  const [a, b] = await db.owner<
    { id: string }[]
  >`insert into routines(workspace_id,name,description,created_by)
    select ${t.workspace.id},name,'Test','{"type":"system","id":"test"}'::jsonb from unnest(array['First','Second']) name returning id`;
  if (!a || !b) throw new Error('missing routine');
  const click = (await (
    await t.request('/account/cli/actions', 'POST', { operation: 'archive routine', id: a.id })
  ).json()) as { id: string };
  const path = `/account/cli/approvals/${click.id}`;
  expect((await t.request(`${path}/decide`, 'POST', { allow: true }, t.userHeaders)).ok).toBe(true);
  const headers = { ...t.cliHeaders, 'x-retainer-approval': click.id };
  expect((await t.request(`/v1/routines/${b.id}/archive`, 'POST', {}, headers)).status).toBe(409);
  expect(
    await (await t.request(`/v1/routines/${a.id}/archive`, 'POST', {}, headers)).json(),
  ).toMatchObject({ routineId: a.id, status: 'archived' });
});

it('rolls back remote approvals without mail and expires emailed requests after twelve hours', async () => {
  const t = await fixture();
  const body = { workspaceId: t.workspace.id, reason: 'Review outstanding changes' };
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
  expect(await click.json()).toMatchObject({ error: { code: 'confirmation_required' } });
  const mail = await db.owner<
    { body: string }[]
  >`select body from cli_mail where recipient=${t.email} order by due_at`;
  expect(mail.map((row) => row.body)).toEqual([
    expect.stringContaining(body.reason),
    expect.stringContaining('Clean up'),
  ]);
});

async function unattendedFixture() {
  const t = await fixture();
  const start = await t.request('/account/cli/approvals', 'POST', {
    workspaceId: t.workspace.id,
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

it.each([
  ['manual', 'run', 'Started routine runs'],
  ['enrollment', 'enrollments', 'Started enrollments'],
] as const)(
  'records one urgent notice for concurrent %s starts with the same key',
  async (kind, route, notice) => {
    const t = await unattendedFixture();
    const { routineId, versionId, recordIds } = await approvedRoutine(t, kind);
    const url = `/v1/routines/${routineId}/${route}`;
    const headers = { ...t.cliHeaders, 'idempotency-key': randomUUID() };
    const body = {
      recordIds,
      expectedVersionId: versionId,
      ...(kind === 'enrollment' ? { input: {} } : {}),
    };
    const start = () => t.request(url, 'POST', body, headers);
    const [first, replay] = await Promise.all([start(), start()]);
    expect(first.status, await first.clone().text()).toBe(202);
    expect(replay.status, await replay.clone().text()).toBe(202);
    expect(await replay.json()).toEqual(await first.json());
    expect(await db.owner`select kind,urgent from cli_notices where window_id=${t.window}`).toEqual(
      [{ kind: notice, urgent: true }],
    );
    await db.owner`update cli_approvals set expires_at=now() where id=${t.window}`;
    expect(await (await start()).json()).toMatchObject({ error: { code: 'elevation_required' } });
  },
);

it('requires a workspace, a reason and configured email for unattended elevation', async () => {
  const t = await fixture();
  for (const fields of [
    { organizationId: t.workspace.organizationId, reason: 'Review' },
    { workspaceId: t.workspace.id },
    { workspaceId: t.workspace.id, minutes: 721, reason: 'Review' },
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
    body: JSON.stringify({ workspaceId: t.workspace.id, unattended: true, reason: 'No mail' }),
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
  ).toMatchObject({ error: { code: 'confirmation_required' } });
  await setOrganizationMember(db.owner, {
    organization: t.workspace.organizationId,
    email: otherEmail,
    role: 'owner',
  });
  expect(await (await t.request(target, 'DELETE', undefined, orgHeaders)).json()).toMatchObject({
    error: { code: 'confirmation_required' },
  });

  for (const [path, body] of [
    [`/account/workspaces/${t.workspace.id}/keys`, { name: 'New key', access: 'read' }],
    [org + '/invitations', { email: 'owner@example.test', role: 'owner', workspaces: [] }],
  ] as const)
    expect(
      await (
        await t.request(path, 'POST', body, { authorization: t.cliHeaders.authorization })
      ).json(),
    ).toMatchObject({ error: { code: 'confirmation_required' } });
  expect(
    await (
      await t.request('/account/cli/approvals', 'POST', {
        workspaceId: t.workspace.id,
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

it('queues urgent, digest and end-of-window mail once, with the actions that committed', async () => {
  const t = await unattendedFixture();
  const [routine] = await db.owner<
    { id: string }[]
  >`insert into routines(workspace_id,name,description,created_by) values(${t.workspace.id},'Sample','Test','{"type":"system","id":"test"}') returning id`;
  if (!routine) throw new Error('Missing routine');
  const failed = await t.request(`/v1/routines/${routine.id}/resume`, 'POST', {});
  expect(failed.ok).toBe(false);
  expect(await db.owner`select id from cli_notices where window_id=${t.window}`).toHaveLength(0);
  const renamed = await t.request(`/account/workspaces/${t.workspace.id}`, 'PATCH', {
    name: 'Overnight review',
  });
  expect(renamed.ok, await renamed.clone().text()).toBe(true);
  const archive = await t.request(`/v1/routines/${routine.id}/archive`, 'POST', {});
  expect(archive.ok, await archive.clone().text()).toBe(true);
  expect((await t.request(`/v1/routines/${routine.id}/archive`, 'POST', {})).ok).toBe(true);
  expect(
    await db.owner`select state_changed_by->>'via' as via from routines where id=${routine.id}`,
  ).toEqual([{ via: 'Retainer CLI, unattended' }]);
  const sent: { subject: string; recipient: string; body: string }[] = [];
  const worker = () =>
    deliverMail(
      db.connect({ role: 'retainer_control' }),
      async (mail) => {
        if (mail.recipient === t.email) sent.push(mail);
      },
      Date.now() + 2000,
    );
  await Promise.all([worker(), worker()]);
  expect(sent).toMatchObject([
    {
      subject: expect.stringContaining('Archived routine'),
      body: expect.stringContaining("can't be undone"),
    },
  ]);
  await db.owner`update cli_windows set next_digest_at=now()-interval '1 second' where approval_id=${t.window}`;
  await Promise.all([worker(), worker()]);
  expect(sent[1]).toMatchObject({
    subject: expect.stringContaining('Unattended activity'),
    body: expect.stringContaining('workspace rename'),
  });
  expect((await t.request(t.path + '/end', 'POST')).status).toBe(204);
  await Promise.all([worker(), worker()]);
  expect(sent).toHaveLength(3);
  expect(sent[2]?.body).toContain('Renamed workspace: 1');
  expect(sent[2]?.body).toContain('Archived routine: 1');
});

it('rejects an unattended action after its window ends while waiting for the routine lock', async () => {
  const t = await unattendedFixture();
  const [routine] = await db.owner<
    { id: string }[]
  >`insert into routines(workspace_id,name,description,created_by) values(${t.workspace.id},'Lock test','Test','{"type":"system","id":"test"}') returning id`;
  if (!routine) throw new Error('missing routine');
  const held = await db.owner.reserve();
  let attempt: Promise<Response> | undefined;
  try {
    await held`begin`;
    await held`select id from routines where id=${routine.id} for update`;
    attempt = Promise.resolve(t.request(`/v1/routines/${routine.id}/archive`, 'POST', {}));
    await expect
      .poll(async () => {
        const [row] = await db.owner<
          { waiting: boolean }[]
        >`select exists(select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like '%from routines%for%update%') as waiting`;
        return row?.waiting;
      })
      .toBe(true);
    expect((await t.request(t.path + '/end', 'POST')).status).toBe(204);
  } finally {
    await held`rollback`;
    held.release();
  }
  expect(await (await attempt)?.json()).toMatchObject({ error: { code: 'elevation_required' } });
  expect(await db.owner`select id from cli_notices where window_id=${t.window}`).toHaveLength(0);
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
