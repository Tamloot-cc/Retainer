import { randomUUID } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/client';
import type {
  AutomationDetail,
  AutomationPrepareInput,
  AutomationPreviewResult,
  AutomationStatus,
  VoicePublicationReview,
} from '@retainer/shared';
import { describe, expect, it, vi } from 'vitest';
import { googleCalendarManifest } from '../../../runner/src/google-calendar-contract.js';
import { previewJobPlan } from '../../../runner/src/job-preview.js';
import { inWorkspace } from '../../src/db/tx.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { plansCallingForOthers } from '../../src/job-runtime/voice-pins.js';
import { processJobPreview } from '../../src/jobs/previews.js';
import { assignCustomerNumber } from '../../src/operator/customer-numbers.js';
import { lockPhoneBudget } from '../../src/voice-agent-runtime/phone-lock.js';
import { CustomerActions } from '../../src/voice-agents/actions.js';
import { CustomerConversations } from '../../src/voice-agents/conversation.js';
import { VoiceAgents } from '../../src/voice-agents/service.js';
import { callTool } from '../helpers/app.js';
import { authoringHelpers, type Fixture } from '../helpers/automation-authoring.js';
import { holdLock, lockWaiters, useTestDatabase } from '../helpers/db.js';

// Building automations and voice agents without an approval (docs/specs/agent-trust.md 7).
// A trusted agent's request goes live by itself, in MCP, the CLI and web chat;
// an untrusted one gets a link; another member's account waits for that member.

const db = useTestDatabase({ perTestPools: true });
const {
  fixture,
  cliAccess,
  oauth,
  chat,
  compileCandidate,
  settle,
  stepDraft,
  version,
  reviewedVersion,
} = authoringHelpers(db);

type Call = <T = AutomationStatus>(name: string, input: Record<string, unknown>) => Promise<T>;

const mcpCall =
  (client: Client): Call =>
  async <T>(name: string, input: Record<string, unknown>) => {
    const result = await callTool<T>(client, name, input);
    expect(result.isError, JSON.stringify(result.body)).toBe(false);
    return result.body;
  };

async function trusted(f: Fixture, cookie = f.admin.cookie, trust = true) {
  const { client } = await oauth(f, cookie, false, 'read write', trust);
  return { client, call: mcpCall(client) };
}

/** The same request from each place a person works with an agent. */
const surfaces = {
  MCP: async (f: Fixture) => (await trusted(f)).call,
  CLI: async (f: Fixture): Promise<Call> => {
    const { client } = await cliAccess(f, true);
    return (async (name: string, input: Record<string, unknown>) =>
      name === 'prepare_automation'
        ? client.prepareAutomation(input.request as AutomationPrepareInput)
        : client.getAutomationStatus(input.requestId as string)) as Call;
  },
  'web chat': (f: Fixture) => chat(f) as Promise<Call>,
};

const create = (candidate: Record<string, unknown>) => ({
  request: { intent: 'create', idempotencyKey: randomUUID(), candidate, note: 'Asked in chat' },
});

async function reception(f: Fixture, name = 'Reception') {
  const [event] = await db.owner<{ id: string }[]>`select universal_id as id from object_types
    where workspace_id=${f.workspace.id} and name_singular='conversation'`;
  return {
    name,
    language: 'English',
    instructions: 'Answer calls for the clinic.',
    event: event?.id,
    voice: { greeting: 'Hello.', outboundGreeting: 'Hello from the clinic.', style: '' },
  };
}

let next = 100;
async function addNumber(f: Fixture, agent?: string) {
  const number = `+12025550${next++}`;
  await assignCustomerNumber(db.owner, {
    number,
    providerId: `PN${randomUUID().replaceAll('-', '')}`,
    workspace: f.workspace.id,
    confirmWorkspace: f.workspace.id,
    ...(agent && { agent }),
  });
  const [row] = await db.owner<
    { id: string }[]
  >`select id from customer_numbers where number=${number}`;
  return row?.id as string;
}

const answering = async (numberId: string) =>
  (
    await db.owner<{ agent_id: string }[]>`select agent_id from voice_agent_lines
      where number_id=${numberId} and detached_at is null`
  ).map(({ agent_id }) => agent_id);
const active = async (table: 'job_plans' | 'voice_agents', id: string) =>
  (
    await db.owner<{ active_version_id: string | null }[]>`
      select active_version_id from ${db.owner(table)} where id=${id}`
  )[0]?.active_version_id;
const paused = async (id: string) =>
  (
    await db.owner<{ pause_reason: string | null }[]>`
      select pause_reason from voice_agents where id=${id}`
  )[0]?.pause_reason;
const ref = (status: AutomationStatus, kind: 'voice_agent' | 'job') => {
  const found = status.steps.find((step) => step.kind === kind)?.ref?.id;
  if (!found) throw new Error(`No ${kind} in ${JSON.stringify(status)}`);
  return found;
};

const callFollowUp = (userId: string) => ({
  kind: 'shared',
  version: {
    ...version,
    name: 'After each call',
    grantCeiling: { ...version.grantCeiling, triggerMember: { userId } },
  },
});

describe.each(Object.entries(surfaces))('from %s', (surface, connectAs) => {
  it('turns on a plan with new power once its check and dry run are done, after the chat ended', async () => {
    const f = await fixture();
    const call = await connectAs(f);
    const prepared = await call(
      'prepare_automation',
      create({ kind: 'shared', version: reviewedVersion }),
    );
    expect(prepared.needsDecision).toBeUndefined();
    expect(prepared.goingLive).toBe(true);
    await settle(f);
    const { planId, versionId } = stepDraft(prepared);
    expect(await active('job_plans', planId)).toBe(versionId);
    const [approved] = await db.owner<{ by: { type: string; id: string; via: string } }[]>`
      select approved_by as by from job_plan_versions where id=${versionId}`;
    expect(approved?.by).toMatchObject({ type: 'user', id: f.admin.userId });
    expect(approved?.by.via).toBe(
      { MCP: 'Claude', CLI: 'Retainer CLI', 'web chat': 'Retainer agent' }[surface],
    );
    const status = await call('get_automation_status', { requestId: prepared.requestId });
    expect(status).toMatchObject({ applied: true, complete: true });
    expect(status.undo).toBeTruthy();
  });

  it('publishes a new voice agent, and an edit to it, at once', async () => {
    const f = await fixture();
    const call = await connectAs(f);
    const definition = await reception(f);
    const first = await call('prepare_automation', create({ kind: 'voice_agent', definition }));
    expect(first, JSON.stringify(first)).toMatchObject({ applied: true, complete: true });
    const id = ref(first, 'voice_agent');
    const before = await active('voice_agents', id);
    const detail = await f.browser(`/v1/automations/voice_agent/${id}`);
    const { revision } = (await detail.json()) as AutomationDetail;
    const edit = await call('prepare_automation', {
      request: {
        intent: 'edit',
        target: { kind: 'voice_agent', id },
        component: { kind: 'voice_agent' },
        expectedRevision: revision,
        candidate: {
          kind: 'voice_agent',
          definition: { ...definition, instructions: 'Answer briefly.' },
        },
        idempotencyKey: randomUUID(),
        note: 'Shorter answers',
      },
    });
    expect(edit, JSON.stringify(edit)).toMatchObject({ applied: true });
    expect(await active('voice_agents', id)).not.toBe(before);
  });

  it('starts a one-off that uses a model', async () => {
    const f = await fixture();
    const call = await connectAs(f);
    const prepared = await call(
      'prepare_automation',
      create({ kind: 'one_off', version: reviewedVersion, focusRecordId: f.record, input: {} }),
    );
    await settle(f);
    const { planId } = stepDraft(prepared);
    expect(await db.owner`select id from jobs where plan_id=${planId}`).toHaveLength(1);
  });

  it('sets up a phone agent, its number and the work after each call in one request', async () => {
    const f = await fixture();
    const numberId = await addNumber(f);
    const call = await connectAs(f);
    const prepared = await call(
      'prepare_automation',
      create({
        kind: 'voice_agent',
        definition: await reception(f),
        followUp: callFollowUp(f.admin.userId),
      }),
    );
    await settle(f);
    const status = await call('get_automation_status', { requestId: prepared.requestId });
    expect(status, JSON.stringify(status)).toMatchObject({ applied: true, complete: true });
    expect(await answering(numberId)).toEqual([ref(status, 'voice_agent')]);
    expect(
      await db.owner`select status from job_triggers where plan_id=${ref(status, 'job')}`,
    ).toEqual([{ status: 'enabled' }]);
  });
});

it('sends an untrusted agent’s new power to its person, and publishes nothing', async () => {
  const f = await fixture();
  const { client, call } = await trusted(f, f.admin.cookie, false);
  const plan = await call(
    'prepare_automation',
    create({ kind: 'shared', version: reviewedVersion }),
  );
  await settle(f);
  const status = await call('get_automation_status', { requestId: plan.requestId });
  expect(status.needsDecision).toMatchObject({ url: expect.stringContaining(plan.requestId) });
  expect(await active('job_plans', stepDraft(plan).planId)).toBeNull();
  const voice = await call(
    'prepare_automation',
    create({ kind: 'voice_agent', definition: await reception(f) }),
  );
  expect(voice.needsDecision).toBeTruthy();
  await client.close();
});

it('waits for another member’s account, and goes live when they allow it', async () => {
  const f = await fixture();
  const { client, call } = await trusted(f);
  const prepared = await call('prepare_automation', create(callFollowUp(f.named.userId)));
  await settle(f);
  const { planId, versionId, draftId } = stepDraft(prepared);
  const status = await call('get_automation_status', { requestId: prepared.requestId });
  expect(status.waitingFor).toMatchObject({ userId: f.named.userId });
  expect(await active('job_plans', planId)).toBeNull();
  const review = (await (
    await f.browser(`/v1/job-drafts/${draftId}/review`, undefined, f.named.cookie)
  ).json()) as { version: { consent?: { bindingDigest: string } } };
  const allowed = await f.browser(
    `/v1/job-plans/${planId}/versions/${versionId}/consent`,
    { bindingDigest: review.version.consent?.bindingDigest },
    f.named.cookie,
  );
  expect(allowed.status, await allowed.text()).toBe(200);
  await settle(f);
  expect(await active('job_plans', planId)).toBe(versionId);
  await client.close();
});

it('puts the voice agent and its number live while the follow-up waits for the other member', async () => {
  const f = await fixture();
  const numberId = await addNumber(f);
  const { client, call } = await trusted(f);
  const prepared = await call(
    'prepare_automation',
    create({
      kind: 'voice_agent',
      definition: await reception(f),
      followUp: callFollowUp(f.named.userId),
    }),
  );
  await settle(f);
  const status = await call('get_automation_status', { requestId: prepared.requestId });
  const agent = ref(status, 'voice_agent');
  expect(await active('voice_agents', agent)).not.toBeNull();
  expect(await answering(numberId)).toEqual([agent]);
  expect(await active('job_plans', ref(status, 'job'))).toBeNull();
  expect(status.waitingFor).toMatchObject({ userId: f.named.userId });
  await client.close();
});

it('leaves a voice agent without a number waiting, and finishes when the operator adds one', async () => {
  const f = await fixture();
  const { client, call } = await trusted(f);
  const prepared = await call(
    'prepare_automation',
    create({ kind: 'voice_agent', definition: await reception(f), phone: {} }),
  );
  const id = ref(prepared, 'voice_agent');
  expect(await active('voice_agents', id)).not.toBeNull();
  expect(prepared.waitingFor).toBe('phone_number');
  const numberId = await addNumber(f);
  await settle(f);
  expect(await answering(numberId)).toEqual([id]);
  const status = await call('get_automation_status', { requestId: prepared.requestId });
  expect(status).toMatchObject({ complete: true });
  await client.close();
});

it('never takes a number that answers elsewhere unless the request names it', async () => {
  const f = await fixture();
  const { client, call } = await trusted(f);
  const first = await call(
    'prepare_automation',
    create({ kind: 'voice_agent', definition: await reception(f) }),
  );
  const owner = ref(first, 'voice_agent');
  const numberId = await addNumber(f, owner);
  const second = await call(
    'prepare_automation',
    create({ kind: 'voice_agent', definition: await reception(f, 'Second'), phone: {} }),
  );
  expect(second.waitingFor).toBe('phone_number');
  expect(await answering(numberId)).toEqual([owner]);
  const third = await call(
    'prepare_automation',
    create({
      kind: 'voice_agent',
      definition: await reception(f, 'Third'),
      phone: { numberId },
    }),
  );
  expect(await answering(numberId)).toEqual([ref(third, 'voice_agent')]);
  await client.close();
});

it('writes and turns on the plan that calls with a new voice agent, and repins it when the voice changes', async () => {
  const f = await fixture();
  await addNumber(f);
  const { client, call } = await trusted(f);
  const definition = await reception(f);
  const prepared = await call(
    'prepare_automation',
    create({
      kind: 'voice_agent',
      definition,
      phone: {},
      outbound: {
        kind: 'shared',
        version: { ...version, name: 'Call', limits: { ...version.limits, maxSends: 1 } },
      },
    }),
  );
  await settle(f);
  const status = await call('get_automation_status', { requestId: prepared.requestId });
  expect(status, JSON.stringify(status)).toMatchObject({ applied: true, complete: true });
  const [voiceId, planId] = [ref(status, 'voice_agent'), ref(status, 'job')];
  const pinned = async () =>
    (
      await db.owner<{ pin: string }[]>`select v.grant_ceiling#>>'{calls,voiceVersionId}' as pin
        from job_plans p join job_plan_versions v on v.id=p.active_version_id where p.id=${planId}`
    )[0]?.pin;
  expect(await pinned()).toBe(await active('voice_agents', voiceId));
  const detail = (await (
    await f.browser(`/v1/automations/voice_agent/${voiceId}`)
  ).json()) as AutomationDetail;
  const edit = await call('prepare_automation', {
    request: {
      intent: 'edit',
      target: { kind: 'voice_agent', id: voiceId },
      component: { kind: 'voice_agent' },
      expectedRevision: detail.revision,
      candidate: {
        kind: 'voice_agent',
        definition: { ...definition, instructions: 'Be brief.' },
      },
      idempotencyKey: randomUUID(),
    },
  });
  expect(edit, JSON.stringify(edit)).toMatchObject({ applied: true });
  expect(await pinned()).toBe(await active('voice_agents', voiceId));
  await client.close();
});

it('undoes the voice agent together with the plan that calls with it', async () => {
  const f = await fixture();
  await addNumber(f);
  const { client, call } = await trusted(f);
  const prepared = await call(
    'prepare_automation',
    create({
      kind: 'voice_agent',
      definition: await reception(f),
      phone: {},
      outbound: {
        kind: 'shared',
        version: { ...version, name: 'Call', limits: { ...version.limits, maxSends: 1 } },
      },
    }),
  );
  const voiceId = ref(prepared, 'voice_agent');
  // The voice agent already answers while its plan is still checked, so it can already be undone.
  expect(prepared.undo, JSON.stringify(prepared)).toBeTruthy();
  await settle(f);
  const status = await call('get_automation_status', { requestId: prepared.requestId });
  await call('undo_change', { id: prepared.requestId });
  expect(await paused(voiceId)).toBe('admin');
  const [plan] = await db.owner<{ status: string }[]>`
    select status from job_plans where id=${ref(status, 'job')}`;
  expect(plan?.status).toBe('paused');
  await client.close();
});

it('gives a moved number back on undo, and says who answered it before', async () => {
  const f = await fixture();
  const { client, call } = await trusted(f);
  const first = await call(
    'prepare_automation',
    create({ kind: 'voice_agent', definition: await reception(f) }),
  );
  const owner = ref(first, 'voice_agent');
  const numberId = await addNumber(f, owner);
  const taken = await call(
    'prepare_automation',
    create({
      kind: 'voice_agent',
      definition: await reception(f, 'Second'),
      phone: { numberId },
    }),
  );
  expect(taken.movedNumber).toMatchObject({ from: { agentId: owner, name: 'Reception' } });
  await call('undo_change', { id: taken.requestId });
  expect(await answering(numberId)).toEqual([owner]);
  expect(await paused(ref(taken, 'voice_agent'))).toBe('admin');
  await client.close();
});

it('undoes a phone agent and the work after its calls together', async () => {
  const f = await fixture();
  await addNumber(f);
  const { client, call } = await trusted(f);
  const prepared = await call(
    'prepare_automation',
    create({
      kind: 'voice_agent',
      definition: await reception(f),
      followUp: callFollowUp(f.admin.userId),
    }),
  );
  await settle(f);
  const status = await call('get_automation_status', { requestId: prepared.requestId });
  expect(status).toMatchObject({ applied: true, complete: true });
  await call('undo_change', { id: prepared.requestId });
  expect(await paused(ref(status, 'voice_agent'))).toBe('admin');
  // A call that had already started would otherwise still start the follow-up.
  expect(await db.owner`select status from job_plans where id=${ref(status, 'job')}`).toEqual([
    { status: 'paused' },
  ]);
  await client.close();
});

it('takes the phone lock before a voice agent on undo, as an incoming call does', async () => {
  const f = await fixture();
  const { client, call } = await trusted(f);
  const first = await call(
    'prepare_automation',
    create({ kind: 'voice_agent', definition: await reception(f) }),
  );
  const numberId = await addNumber(f, ref(first, 'voice_agent'));
  const taken = await call(
    'prepare_automation',
    create({
      kind: 'voice_agent',
      definition: await reception(f, 'Second'),
      phone: { numberId },
    }),
  );
  const incoming = await holdLock(db, lockPhoneBudget, async (tx) => {
    await tx`set local lock_timeout to '1s'`;
    await tx`select id from voice_agents where workspace_id=${f.workspace.id} for update`;
  });
  const undone = call('undo_change', { id: taken.requestId });
  await lockWaiters(db, 1);
  await incoming.release();
  await undone;
  expect(await answering(numberId)).toEqual([ref(first, 'voice_agent')]);
  await client.close();
});

/** Two members with a connected calendar that is up to date and free. */
async function withCalendars() {
  const manifest = googleCalendarManifest({
    packageDigest: 'a'.repeat(64),
    handlerDigest: 'b'.repeat(64),
    runtimeContract: 1,
    version: '1.0.0',
  });
  const extensions = new ExtensionCatalog([
    { manifest, actorCeiling: 'integration', runtimeEnabled: true },
  ]);
  const f = await fixture(extensions);
  const workspace = f.workspace.id;
  const installation = randomUUID();
  await db.owner`insert into extension_installations(id,workspace_id,registration_id,version,
    release_digest,state,connection_health,granted_actor,granted_scopes,granted_uses,created_by)
    values(${installation},${workspace},${manifest.universalId},${manifest.version},
      ${extensions.list()[0]?.digest ?? ''},'active','ok','integration','["read","write"]',
      '["calendar_guests"]','{"type":"user","id":"fixture"}')`;
  for (const [userId, name] of [
    [f.admin.userId, 'Author'],
    [f.named.userId, 'Named'],
  ] as const) {
    const account = randomUUID();
    await db.owner`insert into source_accounts(id,workspace_id,registration_id,provider,namespace,identity)
      values(${account},${workspace},${manifest.universalId},'google-calendar',${name},${name})`;
    await db.owner`insert into extension_connections(workspace_id,installation_id,owner,owner_id,state,health,source_account_id)
      values(${workspace},${installation},${db.owner.json({ type: 'user', id: userId, name })},${userId},'active','ok',${account})`;
  }
  await db.owner`insert into calendars(workspace_id,kind,owner_id,owner_email,name,installation_id,connection_id,source_account_id,sync_interval,state,synced_at,covered_from,covered_to)
    select workspace_id,'member',owner_id,owner_id || '@example.test','Calendar',installation_id,id,source_account_id,300,'active',now(),now()-interval '1 day',now()+interval '8 days'
    from extension_connections where installation_id=${installation}`;
  const secret = 'line-calendar-secret';
  const calls = new CustomerConversations(
    new VoiceAgents(f.sql, {
      accounts: true,
      catalog: extensions.runtime,
      voice: {
        secret,
        origin: 'https://voice.example.test',
        model: { provider: 'fake', model: 'fixture' },
      },
    }),
  );
  /** What the agent finds when a customer calls this number. */
  const availability = async (agentId: string, numberId: string) => {
    const [line] = await db.owner<{ id: string }[]>`select id from voice_agent_lines
      where number_id=${numberId} and agent_id=${agentId} and detached_at is null`;
    const from = `+1202555${1000 + next++}`;
    const open = await calls.admitPublished(workspace, agentId, 'voice', from, line?.id);
    const { token } = await calls.claim(open.id, open.admission, secret);
    return new CustomerActions(calls).run(open.id, token, 'availability', 'times', {});
  };
  const findTimes = (accounts: Record<string, unknown>) => ({
    kind: 'find_times',
    name: 'availability',
    description: 'Read visit availability',
    channels: ['voice'],
    ...accounts,
    timeZone: 'UTC',
    hours: [{ days: [0, 1, 2, 3, 4, 5, 6], start: 0, end: 1440 }],
    durationMinutes: 30,
    stepMinutes: 30,
    noticeMinutes: 60,
    daysAhead: 7,
  });
  return { f, availability, findTimes };
}

it('finds times on a number that was added after the agent went live', async () => {
  const { f, availability, findTimes } = await withCalendars();
  const { client, call } = await trusted(f);
  const prepared = await call(
    'prepare_automation',
    create({
      kind: 'voice_agent',
      definition: {
        ...(await reception(f)),
        actions: [findTimes({ accountOwner: f.admin.userId })],
      },
      phone: {},
    }),
  );
  expect(prepared.waitingFor, JSON.stringify(prepared)).toBe('phone_number');
  const numberId = await addNumber(f);
  await settle(f);
  const agentId = ref(prepared, 'voice_agent');
  expect(await availability(agentId, numberId)).toMatchObject({ outcome: 'done' });
  // Their own trusted agent can move it to another number too.
  const other = await addNumber(f);
  await call('set_voice_line', { line: { kind: 'phone', numberId: other, agentId } });
  expect(await availability(agentId, other)).toMatchObject({ outcome: 'done' });
  await client.close();
});

it('uses another member’s calendar on the agent’s first number, and no later one', async () => {
  const { f, availability, findTimes } = await withCalendars();
  const numberId = await addNumber(f);
  const { client, call } = await trusted(f);
  const prepared = await call(
    'prepare_automation',
    create({
      kind: 'voice_agent',
      definition: {
        ...(await reception(f)),
        actions: [
          findTimes({
            members: [f.admin.userId, f.named.userId].map((member) => ({ member, calendar: true })),
          }),
        ],
      },
      phone: {},
    }),
  );
  await settle(f);
  const waiting = await call('get_automation_status', { requestId: prepared.requestId });
  expect(waiting.waitingFor, JSON.stringify(waiting)).toMatchObject({ userId: f.named.userId });
  expect(await answering(numberId)).toEqual([]);
  const agentId = ref(waiting, 'voice_agent');
  const read = (await (
    await f.browser(`/v1/voice-agents/${agentId}`, undefined, f.named.cookie)
  ).json()) as { proposals: { id: string; review: VoicePublicationReview }[] };
  const allowed = await f.browser(
    `/v1/voice-agents/${agentId}/access`,
    {
      action: 'allow',
      digest: read.proposals[0]?.review.accessDigest,
      proposalId: read.proposals[0]?.id,
    },
    f.named.cookie,
  );
  expect(allowed.ok, await allowed.text()).toBe(true);
  await settle(f);
  expect(await answering(numberId)).toEqual([agentId]);
  expect(await availability(agentId, numberId)).toMatchObject({
    outcome: 'done',
    output: { unavailable: [] },
  });
  const other = await addNumber(f);
  await call('set_voice_line', { line: { kind: 'phone', numberId: other, agentId } });
  const moved = await availability(agentId, other);
  expect(moved).toMatchObject({ outcome: 'done' });
  expect(moved.output?.unavailable).toHaveLength(1);
  await client.close();
});

it.each([
  ['was taken forward', { advance_at: null, revision: null }],
  ['was changed', { advance_at: null, revision: randomUUID() }],
])('leaves a request that %s alone when an older pass fails', async (_name, now) => {
  const f = await fixture();
  const { client, call } = await trusted(f);
  const { requestId } = await call('prepare_automation', create(callFollowUp(f.named.userId)));
  await settle(f);
  await db.owner`update automation_requests set advance_at=now() where id=${requestId}`;
  // Another pass commits between this one's read of the request and its failure.
  const lock = vi.spyOn(f.jobs, 'lockAutomationGrant').mockImplementationOnce(async () => {
    await db.owner`update automation_requests set advance_at=${now.advance_at},
      revision=coalesce(${now.revision}::text::uuid,revision),progress=null where id=${requestId}`;
    throw new Error('connection lost');
  });
  await expect(f.goLive.advance(f.workspace.id)).rejects.toThrow('connection lost');
  lock.mockRestore();
  expect(
    await db.owner`select advance_attempts,advance_at,progress from automation_requests where id=${requestId}`,
  ).toEqual([{ advance_attempts: 0, advance_at: null, progress: null }]);
  await client.close();
});

it('lets a CLI window choose who answers a number, and records what unattended work chose', async () => {
  const f = await fixture(undefined, true);
  const { client, call } = await trusted(f);
  const prepared = await call(
    'prepare_automation',
    create({ kind: 'voice_agent', definition: await reception(f) }),
  );
  const agentId = ref(prepared, 'voice_agent');
  const numberId = await addNumber(f);
  const cli = await cliAccess(f);
  const choose = (to: string | null) =>
    cli.client.setVoiceLine({ kind: 'phone', numberId, agentId: to });
  await expect(choose(agentId)).rejects.toMatchObject({ code: 'elevation_required' });
  expect(await answering(numberId)).toEqual([]);
  await cli.elevate();
  await choose(agentId);
  expect(await answering(numberId)).toEqual([agentId]);
  const window = await cli.elevate(true);
  await choose(null);
  expect(await answering(numberId)).toEqual([]);
  expect(await db.owner`select kind from cli_notices where window_id=${window as string}`).toEqual([
    { kind: 'Workspace decisions' },
  ]);
  await client.close();
});

it('leaves a finished setup alone when its live plan is tried again', async () => {
  const f = await fixture();
  const numberId = await addNumber(f);
  const { client, call } = await trusted(f);
  const { requestId } = await call(
    'prepare_automation',
    create({
      kind: 'voice_agent',
      definition: await reception(f),
      phone: {},
      outbound: {
        kind: 'shared',
        version: { ...version, name: 'Call', limits: { ...version.limits, maxSends: 1 } },
      },
    }),
  );
  await settle(f);
  const done = await call('get_automation_status', { requestId });
  expect(done).toMatchObject({ complete: true });
  await call('set_voice_line', { line: { kind: 'phone', numberId, agentId: null } });
  const planId = ref(done, 'job');
  const tries = () =>
    db.owner<{ status: string }[]>`select status from job_previews where plan_id=${planId}`;
  const before = (await tries()).length;
  await call('preview_automation', {
    requestId,
    component: 'job',
    expectedRevision: done.revision,
    sample: { input: {} },
    idempotencyKey: randomUUID(),
  });
  await settle(f);
  const tried = await tries();
  expect(tried.length).toBeGreaterThan(before);
  expect(tried.every(({ status }) => status !== 'queued' && status !== 'running')).toBe(true);
  // The Admin's later choice stands.
  expect(await answering(numberId)).toEqual([]);
  expect(await call('get_automation_status', { requestId })).toMatchObject({ complete: true });
  await client.close();
});

it('still asks for the number after a person publishes the voice agent', async () => {
  const f = await fixture();
  const numberId = await addNumber(f);
  const { client, call } = await trusted(f, f.admin.cookie, false);
  const prepared = await call(
    'prepare_automation',
    create({ kind: 'voice_agent', definition: await reception(f), phone: {} }),
  );
  expect(prepared.needsDecision).toBeTruthy();
  const draftId = prepared.steps.find(({ kind }) => kind === 'voice_agent')?.draftId;
  const published = await f.browser(`/v1/builds/${draftId}/keep`, { action: 'publish' });
  expect(published.status, await published.clone().text()).toBe(200);
  // Nobody chose the number yet, so nothing is attached and nothing says it is finished.
  const status = () => call('get_automation_status', { requestId: prepared.requestId });
  await settle(f);
  const waiting = await status();
  expect(waiting).toMatchObject({ complete: false, waitingFor: 'admin' });
  expect(await answering(numberId)).toEqual([]);
  const agentId = ref(waiting, 'voice_agent');
  const admin = await trusted(f);
  await admin.call('set_voice_line', { line: { kind: 'phone', numberId, agentId } });
  await settle(f);
  expect(await status()).toMatchObject({ complete: true });
  await Promise.all([client.close(), admin.client.close()]);
});

it('prepares the calling plan for a decision after a person publishes the voice agent', async () => {
  const f = await fixture();
  await addNumber(f);
  const { client, call } = await trusted(f, f.admin.cookie, false);
  const { requestId, steps } = await call(
    'prepare_automation',
    create({
      kind: 'voice_agent',
      definition: await reception(f),
      outbound: {
        kind: 'shared',
        version: { ...version, name: 'Call', limits: { ...version.limits, maxSends: 1 } },
      },
    }),
  );
  const draftId = steps.find(({ kind }) => kind === 'voice_agent')?.draftId;
  const published = await f.browser(`/v1/builds/${draftId}/keep`, { action: 'publish' });
  expect(published.status, await published.clone().text()).toBe(200);
  await settle(f);
  const status = await call('get_automation_status', { requestId });
  expect(status.needsDecision, JSON.stringify(status)).toBeTruthy();
  expect(status.steps.find(({ kind }) => kind === 'job')).toMatchObject({
    state: 'needs_approval',
  });
  await client.close();
});

it('protects a one-off that calls: from another member’s calendar, and from a stale undo', async () => {
  const f = await fixture();
  await addNumber(f);
  const { client, call } = await trusted(f);
  const definition = await reception(f);
  const { requestId } = await call(
    'prepare_automation',
    create({
      kind: 'voice_agent',
      definition,
      phone: {},
      outbound: {
        kind: 'one_off',
        version: { ...version, name: 'Call once', limits: { ...version.limits, maxSends: 1 } },
        focusRecordId: f.record,
        input: {},
      },
    }),
  );
  await settle(f);
  const status = await call('get_automation_status', { requestId });
  const [agentId, jobId] = [ref(status, 'voice_agent'), ref(status, 'job')];
  const job = async () =>
    (await db.owner<{ state: string }[]>`select state from jobs where id=${jobId}`)[0]?.state;
  expect(await job(), JSON.stringify(status)).toBe('running');
  const stopped = (owner: string) =>
    inWorkspace(f.sql, f.workspace.id, (tx) =>
      plansCallingForOthers(tx, f.workspace.id, agentId, [owner]),
    );
  expect(await stopped(f.named.userId)).toMatchObject([{ name: 'Call once' }]);
  expect(await stopped(f.admin.userId)).toEqual([]);

  const { revision } = await call<AutomationDetail>('get_automation', {
    target: { kind: 'voice_agent', id: agentId },
  });
  await call('prepare_automation', {
    request: {
      intent: 'edit',
      target: { kind: 'voice_agent', id: agentId },
      component: { kind: 'voice_agent' },
      expectedRevision: revision,
      candidate: { kind: 'voice_agent', definition: { ...definition, instructions: 'Be brief.' } },
      idempotencyKey: randomUUID(),
    },
  });
  const edited = await active('voice_agents', agentId);
  const undo = await callTool<{ error: { code: string } }>(client, 'undo_change', {
    id: requestId,
  });
  expect(undo.isError, JSON.stringify(undo.body)).toBe(true);
  expect(await active('voice_agents', agentId)).toBe(edited);
  expect(await paused(agentId)).toBeNull();
  expect(await job()).toBe('running');
  await client.close();
});

it('finishes when a number is freed', async () => {
  const f = await fixture();
  const { client, call } = await trusted(f);
  const first = await call(
    'prepare_automation',
    create({ kind: 'voice_agent', definition: await reception(f) }),
  );
  const numberId = await addNumber(f, ref(first, 'voice_agent'));
  const second = await call(
    'prepare_automation',
    create({ kind: 'voice_agent', definition: await reception(f, 'Second'), phone: {} }),
  );
  expect(second.waitingFor).toBe('phone_number');
  await call('set_voice_line', { line: { kind: 'phone', numberId, agentId: null } });
  await settle(f);
  expect(await answering(numberId)).toEqual([ref(second, 'voice_agent')]);
  await client.close();
});

it('waits for an Admin to choose an Editor’s number, and can still be undone after', async () => {
  const f = await fixture();
  const numberId = await addNumber(f);
  const { client, call } = await trusted(f, f.named.cookie);
  const prepared = await call(
    'prepare_automation',
    create({ kind: 'voice_agent', definition: await reception(f), phone: {} }),
  );
  const id = ref(prepared, 'voice_agent');
  expect(prepared.waitingFor, JSON.stringify(prepared)).toBe('admin');
  const admin = await trusted(f);
  await admin.call('set_voice_line', { line: { kind: 'phone', numberId, agentId: id } });
  await settle(f);
  const status = await call('get_automation_status', { requestId: prepared.requestId });
  expect(status).toMatchObject({ applied: true, complete: true });
  await call('undo_change', { id: prepared.requestId });
  expect(await paused(id)).toBe('admin');
  await Promise.all([client.close(), admin.client.close()]);
});

it('reports it when the other member declines', async () => {
  const f = await fixture();
  const { client, call } = await trusted(f);
  const prepared = await call('prepare_automation', create(callFollowUp(f.named.userId)));
  await settle(f);
  const { draftId } = stepDraft(prepared);
  const declined = await f.browser(
    `/v1/job-drafts/${draftId}/access`,
    { action: 'decline' },
    f.named.cookie,
  );
  expect(declined.status, await declined.text()).toBe(200);
  await settle(f);
  const status = await call('get_automation_status', { requestId: prepared.requestId });
  expect(status.problem, JSON.stringify(status)).toMatchObject({ code: 'job_access_declined' });
  expect(status.waitingFor).toBeUndefined();
  await client.close();
});

it('goes on when the dry run ends while the checker still sees it running', async () => {
  const f = await fixture();
  const { client, call } = await trusted(f);
  const prepared = await call(
    'prepare_automation',
    create({ kind: 'shared', version: reviewedVersion }),
  );
  const { planId, versionId } = stepDraft(prepared);
  const candidate = await f.jobs.claimValidation(f.workspace.id);
  if (!candidate) throw new Error('Expected a plan to check');
  await f.jobs.recordValidation(
    f.workspace.id,
    planId,
    versionId,
    await compileCandidate(f, candidate),
    candidate.validation.attempt,
  );
  await f.goLive.advance(f.workspace.id);
  // One sample runs. Before it ends, the checker is woken and reads it as running.
  let end!: () => void;
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  let started!: () => void;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const sample = processJobPreview(f.sql, f.workspace.id, async ({ version: exact, preview }) => {
    started();
    await ended;
    if (exact.validation.status !== 'valid') throw new Error('Expected a compiled candidate');
    return {
      evidence: await previewJobPlan(
        exact.validation.artifact,
        preview,
        AbortSignal.timeout(10_000),
      ),
    };
  });
  await running;
  await db.owner`update automation_requests set advance_at=now() where id=${prepared.requestId}`;
  const checker = f.goLive as unknown as { save: (...args: unknown[]) => Promise<void> };
  const save = checker.save.bind(checker);
  const spy = vi.spyOn(checker, 'save').mockImplementationOnce(async (...args) => {
    end();
    await Promise.race([sample, lockWaiters(db, 1)]);
    await save(...args);
  });
  await f.goLive.advance(f.workspace.id);
  await sample;
  spy.mockRestore();
  await settle(f);
  expect(await active('job_plans', planId)).toBe(versionId);
  await client.close();
});

it('gives a failed dry run back to the agent and turns nothing on', async () => {
  const f = await fixture();
  const { client, call } = await trusted(f);
  const prepared = await call(
    'prepare_automation',
    create({
      kind: 'shared',
      version: {
        ...reviewedVersion,
        source: `export async function main(): Promise<JobReport> { throw new Error('Bad step'); }`,
      },
    }),
  );
  await settle(f);
  const status = await call('get_automation_status', { requestId: prepared.requestId });
  expect(status.problem, JSON.stringify(status)).toMatchObject({ code: 'dry_run_failed' });
  expect(status.needsDecision).toBeUndefined();
  expect(await active('job_plans', stepDraft(prepared).planId)).toBeNull();
  await client.close();
});

it('does not turn on what was still being checked when trust ended', async () => {
  const f = await fixture();
  const { client, call } = await trusted(f);
  const prepared = await call(
    'prepare_automation',
    create({ kind: 'shared', version: reviewedVersion }),
  );
  const { planId } = stepDraft(prepared);
  // The person turns it off while the checker is about to publish: the checker waits, then stops.
  const held = await holdLock(
    db,
    (tx) => tx`select 1 from agent_trust where workspace_id=${f.workspace.id} for update`,
    (tx) => tx`delete from agent_trust where workspace_id=${f.workspace.id}`,
  );
  const checking = settle(f);
  await lockWaiters(db, 1);
  await held.release();
  await checking;
  expect(await active('job_plans', planId)).toBeNull();
  const status = await call('get_automation_status', { requestId: prepared.requestId });
  expect(status.needsDecision).toBeTruthy();
  await client.close();
});

it('tries a voice agent draft with typed messages before it is prepared', async () => {
  const f = await fixture();
  const { client, call } = await trusted(f);
  const result = await call<AutomationPreviewResult>('preview_automation', {
    definition: await reception(f),
    messages: ['I want to book', 'Never mind'],
  });
  expect(result).toMatchObject({
    component: 'voice_agent',
    turns: [
      { message: 'I want to book', reply: 'You said: I want to book' },
      { message: 'Never mind', actions: [{ name: 'book', summary: 'done' }] },
    ],
  });
  expect(new Set(f.typed.asked.map(({ conversationId }) => conversationId)).size).toBe(1);
  await client.close();
});
