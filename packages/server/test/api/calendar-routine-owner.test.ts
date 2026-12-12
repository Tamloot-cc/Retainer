import { randomUUID } from 'node:crypto';
import { customerAgentDefinition, GOOGLE_CALENDAR_REGISTRATION_ID } from '@retainer/shared';
import { generateKeyPair } from 'jose';
import { expect, it } from 'vitest';
import type { Caller } from '../../src/caller.js';
import { CustomerActions } from '../../src/customer-agents/actions.js';
import { CustomerConversations } from '../../src/customer-agents/conversation.js';
import { CustomerAgents } from '../../src/customer-agents/service.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { inWorkspace } from '../../src/db/tx.js';
import { ExtensionQueue } from '../../src/extension-runtime/queue.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { queueRun } from '../../src/routines/runs.js';
import { Routines } from '../../src/routines/service.js';
import { RoutineExecutor } from '../../src/worker/routines.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { RUNTIME_SECRET } from '../helpers/agent.js';
import { useTestDatabase } from '../helpers/db.js';
import { extensionFixture } from '../helpers/extensions.js';
import { testRunTokens } from '../helpers/model.js';

const db = useTestDatabase();

it('keeps the creator’s calendar through another admin’s approval and pauses a disconnected owner before execution', async () => {
  const accounts = startAccountsApp(db);
  const author = await accounts.signIn({ email: 'builder@example.test', name: 'Builder' });
  const approver = await accounts.signIn({ email: 'approver@example.test', name: 'Approver' });
  const organization = await createOrganization(db.owner, { name: 'Calendar routines' });
  await setOrganizationMember(db.owner, {
    organization: organization.id,
    email: 'approver@example.test',
    role: 'owner',
  });
  await setOrganizationMember(db.owner, {
    organization: organization.id,
    email: 'builder@example.test',
    role: 'member',
  });
  const workspace = await createWorkspace(db.owner, {
    name: 'Calendar routines',
    organization: organization.id,
    template: 'starter',
  });
  await setWorkspaceMember(db.owner, {
    workspace: workspace.id,
    email: 'builder@example.test',
    role: 'editor',
  });
  const creator: Caller = {
    workspaceId: workspace.id,
    userId: author.userId,
    actor: { type: 'user', id: author.userId, name: 'Builder' },
    scopes: ['read', 'write'],
  };
  const admin: Caller = {
    workspaceId: workspace.id,
    userId: approver.userId,
    actor: { type: 'user', id: approver.userId, name: 'Approver' },
    scopes: ['admin'],
  };
  const inputSchema = { type: 'object', additionalProperties: false } as const;
  const syncId = randomUUID();
  const toolId = randomUUID();
  const manifest = extensionFixture({
    name: 'google-calendar',
    universalId: GOOGLE_CALENDAR_REGISTRATION_ID,
    calendar: { qualify: 'participants' },
    connection: 'member',
    scopes: ['read', 'write'],
    functions: [
      {
        universalId: syncId,
        name: 'sync',
        description: 'Sync a calendar.',
        handlerDigest: 'b'.repeat(64),
        trigger: { kind: 'job' },
        timeoutSeconds: 120,
        inputSchema,
      },
      {
        universalId: randomUUID(),
        name: 'connect',
        description: 'Connect a calendar.',
        handlerDigest: 'b'.repeat(64),
        trigger: { kind: 'connect' },
        timeoutSeconds: 120,
        inputSchema,
      },
      {
        universalId: toolId,
        name: 'google_calendar_create_event',
        description: 'Send a meeting invitation.',
        handlerDigest: 'b'.repeat(64),
        trigger: {
          kind: 'tool',
          title: 'Send an invite',
          effect: 'send',
          connection: 'member',
          outputSchema: inputSchema,
        },
        timeoutSeconds: 120,
        inputSchema,
      },
    ],
  });
  const catalog = new ExtensionCatalog([
    { manifest, actorCeiling: 'integration', runtimeEnabled: true },
  ]);
  const config = { catalog: catalog.runtime, modelAvailable: false, agentAvailable: true };
  const installation = randomUUID();
  const account = randomUUID();
  const connection = randomUUID();
  const release = catalog.list()[0];
  if (!release) throw new Error('missing release');
  await db.owner`insert into extension_installations(id,workspace_id,registration_id,version,release_digest,state,
    connection_health,granted_actor,granted_scopes,granted_uses,created_by)
    values (${installation},${workspace.id},${manifest.universalId},${manifest.version},${release.digest},'active',
      'ok','integration','["read","write"]','["calendar_participants"]',${db.owner.json(admin.actor)})`;
  await db.owner`insert into source_accounts(id,workspace_id,registration_id,provider,namespace,identity)
    values (${account},${workspace.id},${manifest.universalId},'google-calendar',${account},${account})`;
  await db.owner`insert into extension_connections(id,workspace_id,installation_id,owner,owner_id,state,source_account_id)
    values (${connection},${workspace.id},${installation},${db.owner.json(creator.actor)},${author.userId},'active',${account})`;
  const sql = db.connect({ role: RUNTIME_ROLE });
  // Exercise the queue lock with competing workers. The selected winner can
  // finish before the other job claims, regardless of which worker got there first.
  const queue = new ExtensionQueue(sql, catalog.runtime);
  const sync = randomUUID();
  await db.owner`insert into extension_jobs(id,workspace_id,installation_id,connection_id,
    connection_generation,generation,release_digest,function_id,input,input_hash,dedupe_key,cause,trigger_kind)
    values (${sync},${workspace.id},${installation},${connection},1,1,${release.digest},
      ${syncId},'{}','calendar-sync-fixture','calendar-sync-fixture','[]','job')`;
  const tool = await inWorkspace(sql, workspace.id, (tx) =>
    queue.enqueueTool(tx, workspace.id, {
      installationId: installation,
      connectionId: connection,
      functionId: toolId,
      input: {},
      dedupeKey: 'calendar-tool-fixture',
      cause: [],
      depth: 0,
      expiresAt: new Date(Date.now() + 60_000),
      callerUserId: author.userId,
    }),
  );
  const leases = await Promise.all([
    queue.claim(workspace.id, sync, 'sync-worker'),
    queue.claim(workspace.id, tool, 'tool-worker'),
  ]);
  expect(leases.filter(Boolean)).toHaveLength(1);
  const first = leases[0] ?? leases[1];
  if (!first) throw new Error('missing Calendar job lease');
  await queue.complete(first, { status: 'succeeded', output: {} });
  const second = await queue.claim(workspace.id, leases[0] ? tool : sync, 'next-worker');
  expect(second).not.toBeNull();
  if (second) await queue.complete(second, { status: 'succeeded', output: {} });

  const routines = new Routines(sql, config);
  const checked = await routines.validate(creator, {
    manifest: {
      when: { kind: 'schedule', cron: '0 9 * * *' },
      uses: { tools: ['google_calendar_create_event'], model: false },
    },
    code: 'export async function main({ retainer }: RoutineContext) { await retainer.tools.google_calendar_create_event({}); }',
  });
  if (!('sourceId' in checked) || !checked.sourceId || !checked.jobId)
    throw new Error(JSON.stringify(checked));
  await db.owner`update routine_runs set status='succeeded',finished_at=clock_timestamp(),
    output=jsonb_build_object('valid',true,'typesFingerprint',input->>'typesFingerprint') where id=${checked.jobId}`;
  const input = {
    sourceId: checked.sourceId,
    name: 'Daily invite',
    description: 'Send a daily invitation.',
    summary: 'Send a calendar invite.',
    report: { verdict: 'full' as const, gaps: [] },
  };
  await expect(
    routines.propose(admin, { ...input, accountOwner: author.userId }),
  ).rejects.toMatchObject({ code: 'account_owner_consent' });
  const { tokens } = await testRunTokens();
  const chatApp = startAccountsApp(db, {
    extensionCatalog: catalog,
    runTokens: tokens,
    routines: { available: true, modelAvailable: false },
    agent: {
      runtimeSecret: RUNTIME_SECRET,
      readStoreUrl: db.url,
      upstream: 'http://agent.invalid',
    },
  });
  const browser = { cookie: author.cookie, workspace: workspace.id };
  const chat = await chatApp.v1('/v1/agent/chats', {
    ...browser,
    method: 'POST',
    body: { client: 'web' },
  });
  expect(chat.status, await chat.clone().text()).toBe(201);
  const { id: chatId } = (await chat.json()) as { id: string };
  const token = await chatApp.v1(`/v1/agent/chats/${chatId}/token`, {
    ...browser,
    method: 'POST',
  });
  expect(token.status, await token.clone().text()).toBe(200);
  const { token: streamToken } = (await token.json()) as { token: string };
  const request = (path: string, key: string, body: object) =>
    chatApp.api.request(`${ORIGIN}/v1/agent/runtime/sessions/${chatId}/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const claimed = await request('claim', RUNTIME_SECRET, { streamToken });
  expect(claimed.status, await claimed.clone().text()).toBe(200);
  const { turnToken } = (await claimed.json()) as { turnToken: string };
  const draft = await request('tools/prepare_build', turnToken, {
    toolCallId: randomUUID(),
    input: { feature: 'routine', definition: input },
  });
  const draftBody = (await draft.json()) as { output: { draftId: string } };
  expect(draftBody).toMatchObject({ ok: true, output: { draftId: expect.any(String) } });
  const kept = await chatApp.v1(`/v1/builds/${draftBody.output.draftId}/keep`, {
    ...browser,
    method: 'POST',
    body: { action: 'propose' },
  });
  expect(kept.status, await kept.clone().text()).toBe(200);
  const receipt = (await kept.json()) as { savedId: string; revision: string };
  const proposal = { routineId: receipt.savedId, versionId: receipt.revision };
  await routines.approve(admin, proposal.routineId, proposal.versionId);
  expect((await routines.get(admin, proposal.routineId)).versions[0]).toMatchObject({
    accountOwner: { id: author.userId, name: 'Builder' },
    approvedBy: { id: approver.userId },
  });

  const customerAgents = new CustomerAgents(sql, {
    catalog: catalog.runtime,
    accounts: false,
    voice: { secret: RUNTIME_SECRET, origin: ORIGIN, model: { provider: 'fake', model: 'fake' } },
  });
  const eventType = (await customerAgents.capabilities(admin)).objects.find(
    ({ name }) => name === 'conversation',
  );
  if (!eventType) throw new Error('Missing starter conversation event');
  const customerDefinition = customerAgentDefinition.parse({
    name: 'Calendar help',
    language: 'English',
    instructions: 'Offer open times.',
    voice: { greeting: 'Hello' },
    event: eventType.id,
    actions: [
      {
        kind: 'find_times',
        name: 'availability',
        description: 'Offer available times',
        channels: ['voice'],
        accountOwner: author.userId,
        timeZone: 'UTC',
        hours: [{ days: [0, 1, 2, 3, 4, 5, 6], start: 0, end: 1440 }],
        stepMinutes: 30,
        durationMinutes: 30,
        daysAhead: 1,
        noticeMinutes: 0,
      },
      {
        kind: 'tool',
        name: 'book',
        description: 'Book a meeting',
        channels: ['voice'],
        accountOwner: author.userId,
        tool: 'google_calendar_create_event',
        inputs: {},
        example: {},
      },
    ],
  });
  await expect(
    inWorkspace(sql, workspace.id, (tx) => customerAgents.propose(tx, admin, customerDefinition)),
  ).rejects.toMatchObject({ status: 403 });
  const customerProposal = await inWorkspace(sql, workspace.id, (tx) =>
    customerAgents.propose(tx, creator, customerDefinition),
  );
  const { versionId } = await customerAgents.publish(
    admin,
    customerProposal.id,
    customerProposal.updatedAt,
  );
  const target = { id: customerProposal.id, expectedVersionId: versionId };
  const book = customerDefinition.actions.find((action) => action.kind === 'tool');
  if (!book) throw new Error('Missing Calendar booking tool');
  await expect(
    inWorkspace(sql, workspace.id, (tx) =>
      customerAgents.propose(
        tx,
        admin,
        { ...customerDefinition, actions: [{ ...book, name: 'availability' }] },
        target,
      ),
    ),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    inWorkspace(sql, workspace.id, (tx) =>
      customerAgents.propose(
        tx,
        admin,
        { ...customerDefinition, instructions: 'Ask when the caller is available.' },
        target,
      ),
    ),
  ).resolves.toMatchObject({ id: customerProposal.id });
  const customerConversations = new CustomerConversations(customerAgents);
  const customerActions = new CustomerActions(customerConversations, undefined, 25);
  const admitted = await customerConversations.admitPublished(
    workspace.id,
    customerProposal.id,
    'voice',
  );
  await db.owner`update workspaces set settings=settings||'{"timeZone":"Asia/Jerusalem"}' where id=${workspace.id}`;
  const call = await customerConversations.claim(admitted.id, admitted.admission, RUNTIME_SECRET);
  await db.owner`insert into calendars(workspace_id,kind,owner_id,owner_email,name,time_zone,installation_id,
    connection_id,source_account_id,state,sync_interval,synced_at,covered_from,covered_to)
    values (${workspace.id},'member',${author.userId},'builder@example.test','Fixture','UTC',${installation},
      ${connection},${account},'active',3600,now(),now()-interval '1 day',now()+interval '2 days')`;
  const availability = await customerActions.run(
    admitted.id,
    call.token,
    'availability',
    'slot-search',
    {},
  );
  expect(availability).toMatchObject({
    outcome: 'done',
    output: {
      slots: expect.arrayContaining([
        {
          slot: expect.any(String),
          start: expect.stringMatching(/^[A-Z][a-z]+day \d{4}-\d\d-\d\d \d\d:\d\d$/),
          end: expect.any(String),
        },
      ]),
    },
  });

  // The hours are set in UTC; the agent says the workspace's local time.
  const [stored] = await db.owner<{ slots: Record<string, { start: string }> }[]>`
    select slots from customer_conversations where id=${admitted.id}`;
  const [offered] = (availability.output as { slots: { slot: string; start: string }[] }).slots;
  const booked = new Date(stored?.slots[offered?.slot ?? '']?.start ?? 0);
  expect(offered?.start.slice(-5)).toBe(
    booked.toLocaleTimeString('en-GB', {
      timeZone: 'Asia/Jerusalem',
      hour: '2-digit',
      minute: '2-digit',
    }),
  );

  const run = await inWorkspace(sql, workspace.id, (tx) =>
    queueRun(tx, workspace.id, {
      mode: 'run',
      triggerKind: 'schedule',
      routineId: proposal.routineId,
      versionId: proposal.versionId,
      sourceId: checked.sourceId,
    }),
  );
  const duplicate = await Promise.all([
    customerActions.run(admitted.id, call.token, 'book', 'slow', {}),
    customerActions.run(admitted.id, call.token, 'book', 'slow', {}),
  ]);
  expect(duplicate).toEqual([{ outcome: 'unknown' }, { outcome: 'unknown' }]);
  const [queuedCustomerJob] = await db.owner<{ id: string }[]>`
    select id from extension_jobs where dedupe_key=${`customer:${admitted.id}:slow`}`;
  if (!queuedCustomerJob) throw new Error('Customer tool job was not queued');
  const customerJob = await queue.claim(
    workspace.id,
    queuedCustomerJob.id,
    'calendar-customer-fixture',
  );
  if (!customerJob) throw new Error('Could not claim customer tool job');
  await queue.complete(customerJob, { status: 'succeeded', output: {} });
  expect(await customerActions.run(admitted.id, call.token, 'book', 'slow', {})).toEqual({
    outcome: 'unknown',
  });
  await db.owner`update extension_connections set state='disconnected' where id=${connection}`;
  expect(
    await customerActions.run(admitted.id, call.token, 'book', 'disconnected', {}),
  ).toMatchObject({ outcome: 'refused' });
  expect((await customerAgents.read(admin, customerProposal.id)).agent.pause_reason).toBe(
    'account_owner_unavailable',
  );
  await expect(
    customerConversations.admitPublished(workspace.id, customerProposal.id, 'voice'),
  ).rejects.toMatchObject({ code: 'customer_agent_paused' });

  const keys = await generateKeyPair('EdDSA');
  const executor = new RoutineExecutor({
    sql,
    discoverySql: db.connect({ role: 'retainer_executor' }),
    config,
    tokens: new RunTokens({
      issuer: 'https://retainer.test',
      keyId: 'calendar-routine',
      signingKey: keys.privateKey,
      verificationKey: keys.publicKey,
    }),
    driver: {
      invoke: () => {
        throw new Error('paused routine reached the driver');
      },
    },
    executable: {
      registrationId: randomUUID(),
      releaseDigest: 'a'.repeat(64),
      functionId: randomUUID(),
      driverTarget: 'test',
    } as never,
    apiOrigin: 'https://retainer.test',
    owner: 'test',
  });
  expect(await executor.claim(workspace.id, run)).toBeNull();
  expect(await routines.get(admin, proposal.routineId)).toMatchObject({
    status: 'needs_attention',
    pausedReason: 'account_owner_unavailable',
  });
});
