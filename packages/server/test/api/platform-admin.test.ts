import { randomBytes, randomUUID } from 'node:crypto';
import { executeRoutine } from '@retainer/runner/routine';
import { customerAgentDefinition } from '@retainer/shared';
import { beforeAll, expect, it } from 'vitest';
import { createApiKey } from '../../src/auth/keys.js';
import { CustomerConversations } from '../../src/customer-agents/conversation.js';
import { CustomerAgents } from '../../src/customer-agents/service.js';
import { lockExtension } from '../../src/db/tx.js';
import { createExtensionControlApp } from '../../src/extension-control/app.js';
import { ExtensionQueue } from '../../src/extension-runtime/queue.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { runCli } from '../../src/operator/commands.js';
import { RoutineExecutor } from '../../src/worker/routines.js';
import { restoreWorkspace } from '../../src/workspaces/deletion.js';
import { createOrganization, setOrganizationMember } from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import {
  type AccountsTestApp,
  AUTH_SECRET,
  ORIGIN,
  startAccountsApp,
} from '../helpers/accounts.js';
import { RUNTIME_SECRET } from '../helpers/agent.js';
import { holdLock, lockWaiters, useTestDatabase } from '../helpers/db.js';
import { extensionFixture } from '../helpers/extensions.js';
import { testRunTokens } from '../helpers/model.js';
import {
  authorize,
  callToolOverHttp,
  connect,
  consent,
  fetchClientMetadata,
} from '../helpers/oauth.js';

const db = useTestDatabase();
const staffDirectory = '/account/platform-admin/workspaces';
const staffEnter = '/account/platform-admin/enter';
let app: AccountsTestApp;
let executor: RoutineExecutor;
const emptyObject = { type: 'object', additionalProperties: false } as const;
const memberTool = extensionFixture({
  connection: 'member',
  settings: {
    enabled: {
      type: 'boolean',
      label: 'Enabled',
      secret: false,
      required: false,
      reconnect: false,
    },
  },
  functions: [
    ...(['install', 'connect'] as const).map((kind) => ({
      universalId: randomUUID(),
      name: kind,
      description: 'Sets up the fixture',
      handlerDigest: 'b'.repeat(64),
      timeoutSeconds: 60,
      trigger: { kind },
      inputSchema: emptyObject,
    })),
    {
      universalId: randomUUID(),
      name: 'read_personal_inbox',
      description: 'Reads a personal inbox',
      handlerDigest: 'b'.repeat(64),
      timeoutSeconds: 60,
      inputSchema: emptyObject,
      trigger: {
        kind: 'tool',
        title: 'Read inbox',
        connection: 'member',
        effect: 'read',
        outputSchema: emptyObject,
      },
    },
  ],
});
const catalog = new ExtensionCatalog([
  { manifest: memberTool, actorCeiling: 'integration', runtimeEnabled: true },
]);
beforeAll(async () => {
  const { tokens } = await testRunTokens();
  app = startAccountsApp(db, {
    platformAdmin: true,
    hostedOnboarding: true,
    fetchClientMetadata,
    agent: { runtimeSecret: RUNTIME_SECRET, readStoreUrl: db.url, upstream: 'http://agent.test' },
    runTokens: tokens,
    routines: { available: true },
    extensionCatalog: catalog,
    extensionActivation: new Set(catalog.list().map((release) => release.digest)),
  });
  executor = new RoutineExecutor({
    sql: db.connect({ role: 'retainer_app' }),
    discoverySql: db.connect({ role: 'retainer_executor', max: 1 }),
    tokens,
    driver: {
      invoke: (_executable, input, signal) =>
        executeRoutine(input, signal, (url, init) =>
          Promise.resolve(app.api.fetch(new Request(url, init))),
        ),
    },
    executable: { releaseDigest: 'a'.repeat(64) } as never,
    apiOrigin: ORIGIN,
    owner: 'test-platform-admin',
    config: { modelAvailable: false, catalog: catalog.runtime },
  });
});

async function body<T>(response: Response, status = 200): Promise<T> {
  const json = await response.json();
  expect(response.status, JSON.stringify(json)).toBe(status);
  return json as T;
}

async function grantChange(action: 'grant' | 'revoke', userId: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(['platform-admin', action, '--user-id', userId, '--json'], {
    sql: db.owner,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  expect(code, err.join('\n')).toBe(0);
  return JSON.parse(out.join('')) as { grantId: string | null; changed: boolean };
}

async function workspace(organization: string, name = 'Sales') {
  const org = await createOrganization(db.owner, { name: organization });
  return createWorkspace(db.owner, {
    name,
    slug: `sales-${randomUUID().slice(0, 8)}`,
    organization: org.id,
    template: 'sales',
  });
}

async function enter(cookie: string, workspaceId: string) {
  return body<{ grantId: string }>(
    await app.account(staffEnter, {
      cookie,
      method: 'POST',
      body: { workspaceId },
    }),
  );
}

async function staff(name = 'Platform operator') {
  const signed = await app.signIn({ name });
  const { grantId } = await grantChange('grant', signed.userId);
  if (!grantId) throw new Error('expected a grant');
  return {
    ...signed,
    grantId,
    call: (workspace: string, path: string, method = 'GET', payload?: unknown) =>
      app.v1(path, {
        cookie: signed.cookie,
        staffGrant: grantId,
        workspace,
        method,
        body: payload,
      }),
  };
}

it('keeps directory and direct entry separate from membership, deletion, and external credentials', async () => {
  const acme = await workspace('Acme directory');
  const operator = await staff();
  const beta = await workspace('Beta directory');
  const ordinary = await app.signIn();
  await db.owner`update organizations set limits = '{"members":0}' where id in (${acme.organizationId}, ${beta.organizationId})`;
  const { organizations, platformAdmin } = await body<{
    organizations: unknown[];
    platformAdmin: boolean;
  }>(await app.account('/account', operator));
  expect(organizations).toEqual([]);
  expect(platformAdmin).toBe(true);
  expect(await grantChange('grant', operator.userId)).toMatchObject({ changed: false });
  const directory = (search = '') => app.account(`${staffDirectory}${search}`, operator);
  expect(await body(await directory('?q=Sales'))).toMatchObject({
    workspaces: expect.arrayContaining([
      expect.objectContaining({ id: acme.id, name: 'Sales', organizationName: 'Acme directory' }),
      expect.objectContaining({ id: beta.id, name: 'Sales', organizationName: 'Beta directory' }),
    ]),
  });
  expect(await body(await directory('?q=Beta%20directory'))).toMatchObject({
    workspaces: [{ id: beta.id, slug: beta.slug }],
  });
  expect(await body(await directory('?q=Beta%20directory&page=2'))).toEqual({
    workspaces: [],
    hasNext: false,
  });
  expect(await enter(operator.cookie, acme.id)).toEqual({
    grantId: operator.grantId,
    workspace: expect.objectContaining({ id: acme.id }),
  });
  expect(await body(await operator.call(beta.id, '/v1/me'), 404)).toMatchObject({
    error: { code: 'platform_access_lost' },
  });
  await enter(operator.cookie, beta.id);
  expect(await body(await operator.call(acme.id, '/v1/me'))).toMatchObject({
    workspace: { id: acme.id },
    actor: { type: 'user', id: operator.userId },
    person: false,
  });
  expect(
    await body(
      await operator.call(acme.id, '/v1/recordings/settings', 'PUT', {
        enabled: false,
        keepAudioDays: 30,
      }),
    ),
  ).toMatchObject({ enabled: false, keepAudioDays: 30 });
  expect((await app.v1('/v1/me', { cookie: operator.cookie, workspace: acme.id })).status).toBe(
    404,
  );
  expect((await app.account(`${staffDirectory}/${acme.id}`, ordinary)).status).toBe(404);
  expect((await app.account(staffDirectory, ordinary)).status).toBe(404);
  const flow = await authorize(app.accounts, { cookie: operator.cookie });
  expect(
    (await consent(app.accounts, flow, { cookie: operator.cookie, workspaceId: acme.id })).status,
  ).toBe(404);
  expect((await app.account(`/account/workspaces/${acme.id}/keys`, operator)).status).toBe(404);
  expect((await app.account(`/account/workspaces/${acme.id}/members`, operator)).status).toBe(404);
  expect(
    (await app.account(`/account/organizations/${acme.organizationId}`, operator)).status,
  ).toBe(404);

  const key = await createApiKey(db.owner, {
    workspace: acme.id,
    name: 'Workspace key',
    actor: { type: 'user', id: operator.userId },
    scopes: ['read'],
  });
  const bearer = (path: string, token: string, headers: Record<string, string> = {}) =>
    app.api.request(`${ORIGIN}${path}`, {
      headers: { authorization: `Bearer ${token}`, ...headers },
    });
  expect(await body(await bearer('/v1/me', key.key))).toMatchObject({
    workspace: { id: acme.id },
    scopes: ['read'],
  });
  expect((await bearer('/v1/me', key.key, { 'x-retainer-workspace': beta.id })).status).toBe(400);
  for (const token of [key.key, 'external-bearer']) {
    expect(
      (
        await bearer('/v1/me', token, {
          'x-retainer-workspace': beta.id,
          'x-retainer-platform-admin': operator.grantId,
          cookie: operator.cookie,
        })
      ).status,
    ).toBe(404);
  }
  const disabled = startAccountsApp(db, { hostedOnboarding: true });
  expect((await disabled.account(staffDirectory, operator)).status).toBe(404);
  expect(
    (
      await disabled.v1('/v1/me', {
        cookie: operator.cookie,
        workspace: beta.id,
        staffGrant: operator.grantId,
      })
    ).status,
  ).toBe(404);

  await db.owner`update workspaces set deletion_scheduled_at=clock_timestamp() where id=${acme.id}`;
  expect(await body(await directory('?q=Acme%20directory'))).toMatchObject({ workspaces: [] });
  expect((await app.account(`${staffDirectory}/${acme.id}`, operator)).status).toBe(404);
  expect(
    (await app.account(staffEnter, { ...operator, method: 'POST', body: { slug: acme.slug } }))
      .status,
  ).toBe(404);
  expect((await operator.call(acme.id, '/v1/me')).status).toBe(404);
  await restoreWorkspace(db.owner, acme.id);
  expect((await app.account(`${staffDirectory}/${acme.id}`, operator)).status).toBe(200);
  expect(
    await db.owner`select 1 from organization_members where organization_id in (${acme.organizationId}, ${beta.organizationId})`,
  ).toEqual([]);
  expect(
    await db.owner`select 1 from workspace_members where workspace_id in (${acme.id}, ${beta.id})`,
  ).toEqual([]);

  await grantChange('revoke', operator.userId);
  expect(await grantChange('revoke', operator.userId)).toMatchObject({ changed: false });
  const [principal] = await db.owner`select session_user as operator`;
  expect(
    await db.owner`select action, grant_id, workspace_id, operator, at from platform_admin_audit
    where user_id=${operator.userId} order by at`,
  ).toEqual([
    {
      action: 'grant',
      grant_id: operator.grantId,
      workspace_id: null,
      operator: principal?.operator,
      at: expect.any(Date),
    },
    {
      action: 'enter',
      grant_id: operator.grantId,
      workspace_id: acme.id,
      operator: null,
      at: expect.any(Date),
    },
    {
      action: 'enter',
      grant_id: operator.grantId,
      workspace_id: beta.id,
      operator: null,
      at: expect.any(Date),
    },
    {
      action: 'revoke',
      grant_id: operator.grantId,
      workspace_id: null,
      operator: principal?.operator,
      at: expect.any(Date),
    },
  ]);
});

async function chat(operator: Awaited<ReturnType<typeof staff>>, workspaceId: string) {
  const { id } = await body<{ id: string }>(
    await operator.call(workspaceId, '/v1/agent/chats', 'POST', { client: 'web' }),
    201,
  );
  const { token } = await body<{ token: string }>(
    await operator.call(workspaceId, `/v1/agent/chats/${id}/token`, 'POST'),
  );
  const request = async (path: string, key: string, input: unknown) =>
    app.api.request(`${ORIGIN}/v1/agent/runtime/sessions/${id}/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  const claim = () => request('claim', RUNTIME_SECRET, { streamToken: token });
  const { turnToken } = await body<{ turnToken: string }>(await claim());
  return {
    id,
    claim,
    turnToken,
    tool: (name: string, input: object) =>
      request(`tools/${name}`, turnToken, { toolCallId: randomUUID(), input }),
  };
}

const source = (kind: 'manual' | 'enrollment', tools: string[] = []) => ({
  manifest: {
    when: { kind, object: 'company', label: 'Follow up' },
    uses: { tools, model: false },
    ...(kind === 'enrollment' ? { limits: { runs: 8, days: 12 } } : {}),
  },
  code: 'export async function main() { return "completed"; }',
});
const definition = (sourceId: string) => ({
  sourceId,
  name: 'Follow-up',
  description: 'Follow up on companies',
  summary: 'Reports a completed follow-up.',
  report: { verdict: 'full', gaps: [] },
});

async function propose(
  operator: Awaited<ReturnType<typeof staff>>,
  workspaceId: string,
  kind: 'manual' | 'enrollment' = 'manual',
) {
  const checked = await body<{ sourceId: string }>(
    await operator.call(workspaceId, '/v1/routines/validate', 'POST', source(kind)),
  );
  await executor.tick();
  return body<{ routineId: string; versionId: string }>(
    await operator.call(workspaceId, '/v1/routines', 'POST', definition(checked.sourceId)),
    201,
  );
}

async function company(
  operator: Awaited<ReturnType<typeof staff>>,
  workspaceId: string,
  name: string,
) {
  return (
    await body<{ id: string }>(
      await operator.call(workspaceId, '/v1/objects/company/records', 'POST', { values: { name } }),
      201,
    )
  ).id;
}

it('uses the originating staff session for customer-agent preview claims and later turns', async () => {
  const target = await workspace('Staff customer-agent preview');
  const operator = await staff();
  await enter(operator.cookie, target.id);
  const [session] = await db.owner<
    { id: string }[]
  >`select id from sessions where user_id=${operator.userId}`;
  if (!session) throw new Error('Missing staff session');
  const caller = {
    workspaceId: target.id,
    actor: { type: 'user', id: operator.userId, name: 'Staff' } as const,
    scopes: ['admin' as const],
    staff: { userId: operator.userId, sessionId: session.id, grantId: operator.grantId },
  };
  const text = {
    secret: 'staff-preview-test-secret',
    model: { provider: 'fixture', model: 'text' },
  };
  const agents = new CustomerAgents(db.connect({ role: 'retainer_app' }), {
    catalog: catalog.runtime,
    text,
    accounts: true,
    speechAvailable: false,
  });
  const conversations = new CustomerConversations(agents);
  const event = (await agents.capabilities(caller)).objects.find(
    (object) => object.name === 'conversation',
  );
  const draft = customerAgentDefinition.parse({
    name: 'Test support',
    language: 'English',
    instructions: 'Answer the question.',
    event: event?.id,
    voice: { greeting: 'Hello' },
  });
  const first = await conversations.preview(caller, draft, 'text', {});
  const claim = await conversations.claim(first.id, first.admission, text.secret);
  await conversations.finish(first.id, claim.token, {
    outcome: 'answered',
    summary: '',
    transcript: [],
  });
  const next = await conversations.preview(caller, draft, 'text', { conversationId: first.id });
  expect(next.id).toBe(first.id);
  await grantChange('revoke', operator.userId);
  await expect(conversations.claim(next.id, next.admission, text.secret)).rejects.toMatchObject({
    code: 'platform_access_lost',
  });
});

for (const order of ['writes first', 'revocation first'] as const) {
  it(`serializes real routine approvals and queued agent writes when ${order}`, async () => {
    const target = await workspace(`Race ${order}`);
    const operator = await staff();
    await enter(operator.cookie, target.id);
    const record = await company(operator, target.id, 'Follow up with Acme');
    const { routineId, versionId } = await propose(operator, target.id);
    const agent = await chat(operator, target.id);
    const approve = () =>
      operator.call(target.id, `/v1/routines/${routineId}/versions/${versionId}/approve`, 'POST');
    const write = () =>
      agent.tool('upsert_record', {
        object: 'company',
        id: record,
        values: { name: 'Queued agent edit' },
      });
    let approval: Promise<Response> | undefined;
    let mutation: Promise<Response> | undefined;
    let revoked: Promise<unknown> | undefined;
    const blocker =
      order === 'writes first'
        ? await holdLock(db, async (tx) => {
            await tx`select id from routines where id=${routineId} for update`;
            await tx`select id from records where id=${record} for update`;
          })
        : await holdLock(db, (tx) => tx`lock table platform_admin_audit in share mode`);
    try {
      if (order === 'revocation first') {
        revoked = grantChange('revoke', operator.userId);
        await lockWaiters(db, 1);
      }
      approval = approve();
      mutation = write();
      await lockWaiters(db, order === 'writes first' ? 2 : 3);
      if (order === 'writes first') {
        revoked = grantChange('revoke', operator.userId);
        await lockWaiters(db, 3);
      }
    } finally {
      await blocker.release();
    }
    if (!revoked || !approval || !mutation)
      throw new Error('The competing operations did not start');
    await revoked;
    const accepted = order === 'writes first';
    expect(await body(await approval, accepted ? 200 : 404)).toMatchObject(
      accepted ? { versionId } : { error: { code: 'platform_access_lost' } },
    );
    expect(await body(await mutation)).toMatchObject(
      accepted ? { ok: true } : { ok: false, error: { code: 'platform_access_lost' } },
    );
    expect(
      await db.owner`select state, approved_by from routine_versions where id=${versionId}`,
    ).toEqual([
      accepted
        ? {
            state: 'approved',
            approved_by: expect.objectContaining({ type: 'user', id: operator.userId }),
          }
        : { state: 'proposed', approved_by: null },
    ]);
    const assertions =
      await db.owner`select actor from field_assertions where record_id=${record} and value='"Queued agent edit"'`;
    expect(assertions).toEqual(
      accepted ? [{ actor: expect.objectContaining({ type: 'agent' }) }] : [],
    );
    expect((await operator.call(target.id, '/v1/me')).status).toBe(404);
    const next = await grantChange('grant', operator.userId);
    expect(next.grantId).not.toEqual(operator.grantId);
    expect((await agent.claim()).status).toBe(404);
    expect(await body(await write())).toMatchObject({
      ok: false,
      error: { code: 'platform_access_lost' },
    });
    if (accepted && next.grantId) {
      await enter(operator.cookie, target.id);
      const { runs } = await body<{ runs: string[] }>(
        await app.v1(`/v1/routines/${routineId}/run`, {
          cookie: operator.cookie,
          workspace: target.id,
          staffGrant: next.grantId,
          method: 'POST',
          body: { recordIds: [record], expectedVersionId: versionId },
        }),
        202,
      );
      await grantChange('revoke', operator.userId);
      await executor.tick();
      expect(await db.owner`select status from routine_runs where id=${runs[0] ?? ''}`).toEqual([
        { status: 'succeeded' },
      ]);
    }
  });
}

function extensionRequests(operator: Awaited<ReturnType<typeof staff>>, workspaceId: string) {
  const control = createExtensionControlApp({
    sql: db.connect({ role: 'retainer_app' }),
    publicOrigin: ORIGIN,
    accountsSecret: AUTH_SECRET,
    platformAdmin: true,
    extensionCatalog: catalog,
    extensionActivation: new Set(catalog.list().map((release) => release.digest)),
  });
  return async (path: string, method: string, data: unknown = {}) =>
    control.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        cookie: operator.cookie,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
        'x-retainer-client': 'web',
        'x-retainer-workspace': workspaceId,
        'x-retainer-platform-admin': operator.grantId,
      },
      body: JSON.stringify(data),
    });
}

async function installFixture(call: ReturnType<typeof extensionRequests>) {
  const install = {
    registrationId: memberTool.universalId,
    version: memberTool.version,
    settings: { enabled: true },
  };
  const { planDigest } = await body<{ planDigest: string }>(
    await call('/v1/extensions/preview', 'POST', install),
  );
  return body<{ id: string }>(
    await call('/v1/extensions', 'POST', { ...install, planDigest }),
    201,
  );
}

for (const first of ['retry', 'revocation'] as const) {
  it(`serializes a shared extension retry when ${first} obtains authority first`, async () => {
    const target = await workspace(`Extension retry ${first}`);
    const operator = await staff();
    await enter(operator.cookie, target.id);
    const call = extensionRequests(operator, target.id);
    const installed = await installFixture(call);
    const [job] = await db.owner<{ id: string }[]>`select id from extension_jobs
      where installation_id=${installed.id} and trigger_kind='install'`;
    if (!job) throw new Error('Missing setup job');
    const queue = new ExtensionQueue(db.connect({ role: 'retainer_app' }), catalog.runtime);
    const lease = await queue.claim(target.id, job.id, 'staff-test');
    if (!lease) throw new Error('Missing setup lease');
    await queue.complete(lease, { status: 'failed', code: 'connection_required' });
    const retry = () => call(`/v1/extensions/${installed.id}/runs/${job.id}/retry`, 'POST');
    const revoke = () => grantChange('revoke', operator.userId);
    const blocker = await holdLock(db, async (tx) => {
      if (first === 'retry') await lockExtension(tx, target.id, memberTool.universalId);
      else await tx`lock table platform_admin_audit in share mode`;
    });
    let retried: Promise<Response> | undefined;
    let revoked: ReturnType<typeof revoke> | undefined;
    try {
      if (first === 'retry') retried = retry();
      else revoked = revoke();
      await lockWaiters(db, 1);
      if (first === 'retry') revoked = revoke();
      else retried = retry();
      await lockWaiters(db, 2);
    } finally {
      await blocker.release();
    }
    if (!retried || !revoked) throw new Error('The competing operations did not start');
    await revoked;
    await body(await retried, first === 'retry' ? 200 : 404);
    expect(await db.owner`select status from extension_jobs where id=${job.id}`).toEqual([
      { status: first === 'retry' ? 'queued' : 'failed' },
    ]);
  });
}

it('starts a shared enrollment and refuses personal connections and resources by direct ID', async () => {
  const target = await workspace('Enrollment lab');
  const operator = await staff();
  await enter(operator.cookie, target.id);
  const record = await company(operator, target.id, 'Enrollment company');
  const { routineId, versionId } = await propose(operator, target.id, 'enrollment');
  await body(
    await operator.call(
      target.id,
      `/v1/routines/${routineId}/versions/${versionId}/approve`,
      'POST',
    ),
  );
  const { enrollments } = await body<{ enrollments: string[] }>(
    await operator.call(target.id, `/v1/routines/${routineId}/enrollments`, 'POST', {
      recordIds: [record],
      input: {},
    }),
    202,
  );
  await executor.tick();
  expect(
    await db.owner`select started_by, starter_user_id from routine_enrollments where id=${enrollments[0] ?? ''}`,
  ).toEqual([
    {
      started_by: expect.objectContaining({ id: operator.userId, type: 'user' }),
      starter_user_id: null,
    },
  ]);

  const extensionCall = extensionRequests(operator, target.id);
  const installed = await installFixture(extensionCall);
  const [job] = await db.owner<{ id: string }[]>`
    select id from extension_jobs where installation_id=${installed.id} and trigger_kind='install'`;
  const queue = new ExtensionQueue(db.connect({ role: 'retainer_app' }), catalog.runtime);
  const setup = await queue.claim(target.id, job?.id ?? '', 'platform-fixture');
  if (!setup) throw new Error('Missing extension setup job');
  await queue.complete(setup, { status: 'succeeded' });

  const privateSource = source('manual', ['read_personal_inbox']);
  const { sourceId, problems } = await body<{ sourceId: string; problems: unknown[] }>(
    await operator.call(target.id, '/v1/routines/validate', 'POST', privateSource),
  );
  expect(problems).toEqual([]);
  await executor.tick();
  const memberRoutine = await body<{ routineId: string; versionId: string }>(
    await operator.call(target.id, '/v1/routines', 'POST', definition(sourceId)),
    201,
  );
  const path = `/v1/routines/${memberRoutine.routineId}`;
  await body(
    await operator.call(target.id, `${path}/versions/${memberRoutine.versionId}/approve`, 'POST'),
  );
  for (const action of [`${path}/run`, `${path}/versions/${memberRoutine.versionId}/test`])
    expect(
      await body(
        await operator.call(
          target.id,
          action,
          'POST',
          action.endsWith('/test') ? { recordId: record } : { recordIds: [record] },
        ),
        409,
      ),
    ).toMatchObject({ error: { code: 'tool_not_connected' } });
  expect(
    await db.owner`select 1 from routine_runs where routine_id=${memberRoutine.routineId}`,
  ).toHaveLength(0);

  const operatorEmail = 'dual-role@example.test';
  const member = await app.signIn({ email: operatorEmail, name: 'Dual role' });
  const { grantId } = await grantChange('grant', member.userId);
  if (!grantId) throw new Error('Missing second grant');
  await enter(member.cookie, target.id);
  await setOrganizationMember(db.owner, {
    organization: target.organizationId,
    email: operatorEmail,
    role: 'owner',
  });
  const cli = await connect(app.accounts, {
    cookie: member.cookie,
    clientId: 'retainer-cli',
    redirectUri: 'http://127.0.0.1:58374/callback',
    scope: 'read offline_access',
    resource: `${ORIGIN}/cli`,
    state: `${randomBytes(32).toString('base64url')}.VGVzdCBNYWM`,
  });
  const oauth = await connect(app.accounts, { cookie: member.cookie, workspaceId: target.id });
  const cliRequest = (staffGrant?: string) =>
    app.api.request(`${ORIGIN}/v1/schema`, {
      headers: {
        authorization: `Bearer ${cli.access_token}`,
        'x-retainer-workspace': target.id,
        ...(staffGrant ? { 'x-retainer-platform-admin': staffGrant, cookie: member.cookie } : {}),
      },
    });
  expect(await body(await cliRequest())).toMatchObject({
    workspace: { id: target.id },
  });
  expect((await cliRequest(grantId)).status).toBe(404);
  expect(await callToolOverHttp(app.api, oauth.access_token, 'describe_schema', {})).toMatchObject({
    status: 200,
    isError: false,
  });
  expect(
    (
      await app.api.request(`${ORIGIN}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${oauth.access_token}`,
          'x-retainer-workspace': target.id,
          'x-retainer-platform-admin': grantId,
          cookie: member.cookie,
        },
      })
    ).status,
  ).toBe(404);
  const ordinary = (path: string, method = 'GET', payload?: unknown) =>
    app.v1(path, {
      cookie: member.cookie,
      workspace: target.id,
      method,
      body: payload,
    });
  const managing = (path: string, method = 'GET', payload?: unknown) =>
    app.v1(path, {
      cookie: member.cookie,
      workspace: target.id,
      staffGrant: grantId,
      method,
      body: payload,
    });
  await body(await ordinary('/v1/records/me/facts', 'POST', { text: 'A private preference' }), 201);
  const privateRecords = () => db.owner<{ id: string }[]>`
    select id from records where workspace_id=${target.id} and private_to_user is not null order by id`;
  const before = await privateRecords();
  const [profile] = before;
  if (!profile) throw new Error('Missing private record');
  expect((await operator.call(target.id, `/v1/records/${profile.id}/facts`)).status).toBe(404);
  expect((await managing(`/v1/records/${profile.id}/facts`)).status).toBe(404);
  expect(
    await body(
      await operator.call(target.id, '/v1/records/me/facts', 'POST', { text: 'staff attempt' }),
      422,
    ),
  ).toMatchObject({ error: { code: 'no_person' } });
  expect(await privateRecords()).toEqual(before);

  const ordinaryChat = await body<{ id: string }>(
    await ordinary('/v1/agent/chats', 'POST', { client: 'web' }),
    201,
  );
  expect((await managing(`/v1/agent/chats/${ordinaryChat.id}`)).status).toBe(404);
  const staffChat = await chat(operator, target.id);
  expect((await ordinary(`/v1/agent/chats/${staffChat.id}`)).status).toBe(404);
  expect((await managing(`/v1/agent/chats/${staffChat.id}`)).status).toBe(404);
  expect((await ordinary(`/v1/routines/drafts/${sourceId}`)).status).toBe(404);
  expect((await managing(`/v1/routines/drafts/${sourceId}`)).status).toBe(404);
  expect(
    (
      await operator.call(target.id, `/v1/extensions/${installed.id}/connections`, 'POST', {
        settings: {},
      })
    ).status,
  ).toBe(403);
  expect((await managing(`/v1/extensions/${installed.id}/connections`)).status).toBe(404);
  expect(
    await db.owner`select 1 from extension_connections where workspace_id=${target.id}`,
  ).toHaveLength(0);
  const connection = await body<{ id: string }>(
    await ordinary(`/v1/extensions/${installed.id}/connections`, 'POST', { settings: {} }),
    201,
  );
  const [personalJob] = await db.owner<{ id: string }[]>`select id from extension_jobs
    where connection_id=${connection.id} and trigger_kind='connect'`;
  if (!personalJob) throw new Error('Missing member setup job');
  const memberSetup = await queue.claim(target.id, personalJob.id, 'staff-test-personal');
  if (!memberSetup) throw new Error('Missing member setup lease');
  await queue.complete(memberSetup, { status: 'failed', code: 'provider_unavailable' });
  await body(
    await extensionCall(`/v1/extensions/${installed.id}/runs/${personalJob.id}/retry`, 'POST'),
    404,
  );
  expect(await db.owner`select status from extension_jobs where id=${personalJob.id}`).toEqual([
    { status: 'failed' },
  ]);
  const [priorConnection] = await db.owner<{ generation: number }[]>`
    select generation from extension_connections where id=${connection.id}`;
  if (!priorConnection) throw new Error('Missing member connection');
  await body(
    await ordinary(
      `/v1/extensions/${installed.id}/connections/${connection.id}/reconnect`,
      'POST',
      { settings: {}, expectedGeneration: priorConnection.generation },
    ),
  );
  const [reconnect] = await db.owner<{ id: string }[]>`select id from extension_jobs
    where connection_id=${connection.id} and trigger_kind='connect' and status='queued'`;
  if (!reconnect) throw new Error('Missing member reconnect job');
  const memberReconnect = await queue.claim(target.id, reconnect.id, 'staff-test-personal');
  if (!memberReconnect) throw new Error('Missing member reconnect lease');
  await queue.complete(memberReconnect, { status: 'succeeded' });
  const previewInput = source('enrollment', ['read_personal_inbox']);
  const dryRuns = () => db.owner`select id, initiator_user_id from routine_runs
    where workspace_id=${target.id} and mode='dry' order by id`;
  const beforePreview = await dryRuns();
  expect(
    await body(await managing('/v1/routines/preview', 'POST', previewInput), 409),
  ).toMatchObject({ error: { code: 'tool_not_connected' } });
  expect(await dryRuns()).toEqual(beforePreview);
  const preview = await body<{ runs: string[] }>(
    await ordinary('/v1/routines/preview', 'POST', previewInput),
  );
  expect(preview.runs).not.toHaveLength(0);
  expect(await dryRuns()).toEqual([
    ...beforePreview,
    ...preview.runs
      .map((id) => ({ id, initiator_user_id: member.userId }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  ]);

  await body(
    await extensionCall(`/v1/extensions/${installed.id}/settings`, 'PATCH', {
      expectedRevision: 1,
      settings: { enabled: false },
    }),
  );

  const { token } = await body<{ token: string }>(
    await operator.call(target.id, `/v1/agent/chats/${staffChat.id}/token`, 'POST'),
  );
  const signedOut = await app.account('/account/auth/sign-out', {
    ...operator,
    method: 'POST',
    body: {},
  });
  expect(signedOut.status).toBe(200);
  expect((await operator.call(target.id, '/v1/me')).status).toBe(401);
  expect(
    await body(
      await staffChat.tool('upsert_record', {
        object: 'company',
        id: record,
        values: { name: 'After sign-out' },
      }),
    ),
  ).toMatchObject({ ok: false });
  const unclaimed = await app.api.request(
    `${ORIGIN}/v1/agent/runtime/sessions/${staffChat.id}/claim`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${RUNTIME_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ streamToken: token }),
    },
  );
  expect(unclaimed.status).toBe(404);
});
