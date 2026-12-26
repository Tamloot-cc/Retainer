import { randomUUID } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/client';
import type {
  AutomationConversations,
  AutomationDetail,
  AutomationOverview,
  AutomationPage,
  AutomationPrepareInput,
  AutomationPreviewResult,
  AutomationStatus,
  VoicePublicationReview,
} from '@retainer/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { googleCalendarManifest } from '../../../runner/src/google-calendar-contract.js';
import { previewJobPlan } from '../../../runner/src/job-preview.js';
import type { SetupProgress } from '../../src/db/automation-parts.js';
import { inWorkspace } from '../../src/db/tx.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { lockJobConfiguration } from '../../src/job-runtime/delivery.js';
import { JobEngine } from '../../src/job-runtime/engine.js';
import { stopRetiredJobs } from '../../src/job-runtime/state.js';
import { plansCallingForOthers } from '../../src/job-runtime/voice-pins.js';
import { processJobPreview } from '../../src/jobs/previews.js';
import { assignCustomerNumber } from '../../src/operator/customer-numbers.js';
import { createPage, publishPage } from '../../src/pages/service.js';
import { lockPhoneBudget } from '../../src/voice-agent-runtime/phone-lock.js';
import { CustomerActions } from '../../src/voice-agents/actions.js';
import { CustomerConversations } from '../../src/voice-agents/conversation.js';
import { VoiceAgents } from '../../src/voice-agents/service.js';
import { callTool } from '../helpers/app.js';
import { authoringHelpers, type Fixture } from '../helpers/automation-authoring.js';
import { liveSetupParts } from '../helpers/automation-parts.js';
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

const progress = async (requestId: string) =>
  (
    await db.owner<{ progress: SetupProgress }[]>`
      select progress from automation_requests where id=${requestId}`
  )[0]?.progress;
const outbound = (grantCeiling: Record<string, unknown> = {}) => ({
  kind: 'shared',
  version: {
    ...version,
    name: 'Call',
    limits: { ...version.limits, maxSends: 1 },
    grantCeiling: { ...version.grantCeiling, ...grantCeiling },
  },
});

/** A plan that belongs to an agent always says whom its assignments may reach. */
async function ownWork(f: Fixture) {
  const [task] = await db.owner<{ id: string }[]>`
    select object_type_id as id from records where id=${f.record}`;
  const { version: base, ...work } = outbound({ fence: { family: [] } });
  return {
    ...work,
    version: { ...base, recordAction: { objectTypeId: task?.id as string, label: 'Accompany' } },
  };
}

// Whatever path published a voice agent or a plan, its request must say so, and only then.
afterEach(async () => {
  for (const { id, recorded, published } of await liveSetupParts(db.owner))
    expect(recorded, `request ${id}`).toEqual(published);
});

/** The other member lets the plan use their account. */
async function allow(f: Fixture, { planId, versionId, draftId }: ReturnType<typeof stepDraft>) {
  const review = (await (
    await f.browser(`/v1/job-drafts/${draftId}/review`, undefined, f.named.cookie)
  ).json()) as { version: { consent?: { bindingDigest: string } } };
  const allowed = await f.browser(
    `/v1/job-plans/${planId}/versions/${versionId}/consent`,
    { bindingDigest: review.version.consent?.bindingDigest },
    f.named.cookie,
  );
  expect(allowed.status, await allowed.text()).toBe(200);
}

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

it('moves a running job that reaches people to a trusted agent’s edit, and not to an untrusted one', async () => {
  const f = await fixture();
  const { client, call } = await trusted(f);
  const person = {
    workspaceId: f.workspace.id,
    userId: f.admin.userId,
    actor: { type: 'user' as const, id: f.admin.userId },
    scopes: ['read', 'write', 'admin'] as const,
  };
  const host = { sql: f.sql, origin: 'https://pages.invalid' };
  const page = await createPage(host, person, { title: 'Quote', html: '<p></p>', parameters: [] });
  await publishPage(host, person, page.id, 1);
  const definition = (outcome: string) => ({
    ...version,
    source: version.source.replace("'Done'", `'${outcome}'`),
    grantCeiling: { ...version.grantCeiling, pages: [page.id] },
    limits: { ...version.limits, maxRuns: 9 },
  });
  const prepared = await call(
    'prepare_automation',
    create({ kind: 'shared', version: definition('First') }),
  );
  await settle(f);
  const { planId, versionId } = stepDraft(prepared);
  expect(await active('job_plans', planId)).toBe(versionId);
  const target = { kind: 'plan' as const, id: planId };
  const edit = async (using: Call, outcome: string) => {
    const { revision } = await using<AutomationDetail>('get_automation', { target });
    const edited = await using('prepare_automation', {
      request: {
        intent: 'edit',
        target,
        component: { kind: 'plan' },
        expectedRevision: revision,
        candidate: { kind: 'shared', version: definition(outcome) },
        idempotencyKey: randomUUID(),
      },
    });
    await settle(f);
    const next = stepDraft(edited).versionId;
    expect(await active('job_plans', planId)).toBe(next);
    return next;
  };
  const started = await f.browser(
    `/v1/job-plans/${planId}/jobs`,
    { expectedVersionId: versionId, input: {} },
    undefined,
    randomUUID(),
  );
  expect(started.status, await started.clone().text()).toBeLessThan(300);
  const { jobId } = (await started.json()) as { jobId: string };
  const engine = new JobEngine(f.sql, 'trusted-edit-test-ending-secret');
  const job = async () =>
    (
      await db.owner`select version_id as version,state_reason as error,
        next_run_at<=clock_timestamp() as due from jobs where id=${jobId}`
    )[0];

  const byTrusted = await edit(call, 'Second');
  const [approved] = await db.owner<{ by: { type: string; id: string; via: string } }[]>`
    select approved_by as by from job_plan_versions where id=${byTrusted}`;
  expect(approved?.by).toMatchObject({ type: 'user', id: f.admin.userId, via: 'Claude' });
  const run = await engine.claim(f.workspace.id, jobId);
  expect(await job()).toMatchObject({ version: byTrusted, error: null });
  if (!run) throw new Error('The job did not run');
  await engine.settle(run.lease, {
    ending: { kind: 'wait', next: { delayMs: 3_600_000, reason: 'later' } },
    notes: {},
    log: '',
    changed: false,
  });

  // The same person's other app, which they never let act for them.
  const other = await oauth(f, f.admin.cookie, true);
  await edit(mcpCall(other.client), 'Third');
  await db.owner`update jobs set next_run_at=clock_timestamp() where id=${jobId}`;
  expect(await engine.claim(f.workspace.id, jobId)).toBeNull();
  expect(await job()).toMatchObject({ version: byTrusted, error: 'job_version_refused' });

  // Publishing wakes it. It takes the version its person approved, and waits for its timer again.
  const repaired = await edit(call, 'Fourth');
  expect(await job()).toMatchObject({ due: true });
  await engine.claim(f.workspace.id, jobId);
  expect(await job()).toMatchObject({ version: repaired, error: null, due: null });
  await other.client.close();
  await client.close();
});

it('waits for another member’s account, and goes live when they allow it', async () => {
  const f = await fixture();
  const { client, call } = await trusted(f);
  const prepared = await call('prepare_automation', create(callFollowUp(f.named.userId)));
  await settle(f);
  const { planId, versionId } = stepDraft(prepared);
  const status = await call('get_automation_status', { requestId: prepared.requestId });
  expect(status.waitingFor).toMatchObject({ userId: f.named.userId });
  expect(await active('job_plans', planId)).toBeNull();
  await allow(f, stepDraft(prepared));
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
      outbound: outbound(),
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
      outbound: outbound(),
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
      revision=coalesce(${now.revision}::text::uuid,revision),progress='{}' where id=${requestId}`;
    throw new Error('connection lost');
  });
  await expect(f.goLive.advance(f.workspace.id)).rejects.toThrow('connection lost');
  lock.mockRestore();
  expect(
    await db.owner`select advance_attempts,advance_at,progress from automation_requests where id=${requestId}`,
  ).toEqual([{ advance_attempts: 0, advance_at: null, progress: {} }]);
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
      outbound: outbound(),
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
      outbound: outbound(),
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
    messages: ['I want to book', 'Thanks', 'Never mind'],
  });
  expect(result).toMatchObject({
    component: 'voice_agent',
    turns: [
      { message: 'I want to book', reply: 'You said: I want to book' },
      // Staying silent is a result, so the test goes on.
      { message: 'Thanks', reply: '', noAnswer: 'Only a thank you' },
      { message: 'Never mind', actions: [{ name: 'book', summary: 'done' }] },
    ],
  });
  expect(new Set(f.typed.asked.map(({ conversationId }) => conversationId)).size).toBe(1);
  await client.close();
});

describe('what is left to do for each part', () => {
  const live = { state: 'live' };

  it('refuses to undo a moved number that someone moved on while the plan was checked', async () => {
    const f = await fixture();
    const { client, call } = await trusted(f);
    const agent = async (name: string) =>
      ref(
        await call(
          'prepare_automation',
          create({ kind: 'voice_agent', definition: await reception(f, name) }),
        ),
        'voice_agent',
      );
    const first = await agent('First');
    const third = await agent('Third');
    const numberId = await addNumber(f, first);
    const { requestId } = await call(
      'prepare_automation',
      create({
        kind: 'voice_agent',
        definition: await reception(f, 'Second'),
        phone: { numberId },
        outbound: outbound(),
      }),
    );
    await call('set_voice_line', { line: { kind: 'phone', numberId, agentId: third } });
    await settle(f);
    expect(await call('get_automation_status', { requestId })).toMatchObject({ complete: true });
    const undo = await callTool(client, 'undo_change', { id: requestId });
    expect(undo.isError).toBe(true);
    expect(await answering(numberId)).toEqual([third]);
    await client.close();
  });

  it('keeps a number given and taken back before the next pass off the voice agent', async () => {
    const f = await fixture();
    const { client, call } = await trusted(f);
    const prepared = await call(
      'prepare_automation',
      create({ kind: 'voice_agent', definition: await reception(f), phone: {} }),
    );
    const { requestId } = prepared;
    const numberId = await addNumber(f, ref(prepared, 'voice_agent'));
    expect(await progress(requestId)).toEqual({ voice: live, phone: live });
    await call('set_voice_line', { line: { kind: 'phone', numberId, agentId: null } });
    await settle(f);
    expect(await answering(numberId)).toEqual([]);
    expect(await call('get_automation_status', { requestId })).toMatchObject({ complete: true });
    await client.close();
  });

  it('still undoes a setup whose missing number an operator attached', async () => {
    const f = await fixture();
    const { client, call } = await trusted(f);
    const prepared = await call(
      'prepare_automation',
      create({ kind: 'voice_agent', definition: await reception(f), phone: {} }),
    );
    const id = ref(prepared, 'voice_agent');
    await addNumber(f, id);
    await settle(f);
    await call('undo_change', { id: prepared.requestId });
    expect(await paused(id)).toBe('admin');
    await client.close();
  });

  it('lists a setup that only waits for its number, until it has one', async () => {
    const f = await fixture();
    const { client, call } = await trusted(f);
    const { requestId, ...prepared } = await call(
      'prepare_automation',
      create({ kind: 'voice_agent', definition: await reception(f), phone: {} }),
    );
    const setups = async () =>
      (
        await call<{ setups: { requestId: string; next: string }[] }>('list_automations', {
          filter: 'setups',
        })
      ).setups;
    expect(await setups()).toMatchObject([{ requestId, next: 'Choose its phone number' }]);
    await addNumber(f, ref({ requestId, ...prepared }, 'voice_agent'));
    expect(await setups()).toEqual([]);
    await client.close();
  });

  it('asks its person about the work after calls when trust ends with the voice agent live', async () => {
    const f = await fixture();
    await addNumber(f);
    const { client, call } = await trusted(f);
    const { requestId } = await call(
      'prepare_automation',
      create({
        kind: 'voice_agent',
        definition: await reception(f),
        followUp: callFollowUp(f.named.userId),
      }),
    );
    await settle(f);
    const draft = stepDraft(await call('get_automation_status', { requestId }));
    await db.owner`delete from agent_trust where workspace_id=${f.workspace.id}`;
    await allow(f, draft);
    await settle(f);
    expect(await active('job_plans', draft.planId)).toBeNull();
    const status = await call('get_automation_status', { requestId });
    expect(status, JSON.stringify(status)).toMatchObject({ complete: false });
    expect(status.applied).toBeUndefined();
    expect(status.needsDecision).toBeTruthy();
    const published = await f.browser(`/v1/job-drafts/${draft.draftId}/publish`, {});
    expect(published.status, await published.clone().text()).toBe(200);
    expect(await progress(requestId)).toEqual({ voice: live, phone: live, plan: live });
    expect(await call('get_automation_status', { requestId })).toMatchObject({ complete: true });
    await client.close();
  });

  it('gives the voice agent its number while its calling plan waits for another member', async () => {
    const f = await fixture();
    const { client, call } = await trusted(f);
    const first = await call(
      'prepare_automation',
      create({ kind: 'voice_agent', definition: await reception(f) }),
    );
    const numberId = await addNumber(f, ref(first, 'voice_agent'));
    const { requestId } = await call(
      'prepare_automation',
      create({
        kind: 'voice_agent',
        definition: await reception(f, 'Second'),
        phone: {},
        outbound: outbound({ triggerMember: { userId: f.named.userId } }),
      }),
    );
    await settle(f);
    expect(await progress(requestId)).toEqual({
      voice: live,
      phone: { state: 'waiting', waitingFor: 'phone_number', message: expect.any(String) },
      plan: { state: 'waiting', waitingFor: 'owner' },
    });
    await call('set_voice_line', { line: { kind: 'phone', numberId, agentId: null } });
    await settle(f);
    const status = await call('get_automation_status', { requestId });
    expect(await answering(numberId)).toEqual([ref(status, 'voice_agent')]);
    expect(await progress(requestId)).toEqual({
      voice: live,
      phone: live,
      plan: { state: 'waiting', waitingFor: 'owner' },
    });
    expect(status).toMatchObject({ complete: false, waitingFor: { userId: f.named.userId } });
    expect(status.applied).toBeUndefined();
    await client.close();
  });

  it('stops the work after calls when its number was removed before the other member allowed it', async () => {
    const f = await fixture();
    const numberId = await addNumber(f);
    const { client, call } = await trusted(f);
    const { requestId } = await call(
      'prepare_automation',
      create({
        kind: 'voice_agent',
        definition: await reception(f),
        followUp: callFollowUp(f.named.userId),
      }),
    );
    await settle(f);
    expect(await progress(requestId)).toEqual({
      voice: live,
      phone: live,
      plan: { state: 'waiting', waitingFor: 'owner' },
    });
    const draft = stepDraft(await call('get_automation_status', { requestId }));
    await call('set_voice_line', { line: { kind: 'phone', numberId, agentId: null } });
    await allow(f, draft);
    await settle(f);
    expect(await answering(numberId)).toEqual([]);
    expect(await active('job_plans', draft.planId)).toBeNull();
    expect(await call('get_automation_status', { requestId })).toMatchObject({
      complete: false,
      problem: { code: 'line_detached' },
    });
    await client.close();
  });

  it('does not take back a number an Admin removed while the plan was still checked', async () => {
    const f = await fixture();
    const numberId = await addNumber(f);
    const { client, call } = await trusted(f);
    const { requestId } = await call(
      'prepare_automation',
      create({
        kind: 'voice_agent',
        definition: await reception(f),
        phone: {},
        outbound: outbound(),
      }),
    );
    expect(await progress(requestId)).toEqual({
      voice: live,
      phone: live,
      plan: { state: 'working' },
    });
    await call('set_voice_line', { line: { kind: 'phone', numberId, agentId: null } });
    await settle(f);
    expect(await answering(numberId)).toEqual([]);
    expect(await call('get_automation_status', { requestId })).toMatchObject({ complete: true });
    await client.close();
  });

  it('does nothing to a finished setup, whatever wakes it', async () => {
    const f = await fixture();
    const numberId = await addNumber(f);
    const { client, call } = await trusted(f);
    const { requestId } = await call(
      'prepare_automation',
      create({
        kind: 'voice_agent',
        definition: await reception(f),
        phone: {},
        outbound: outbound(),
      }),
    );
    await settle(f);
    await call('set_voice_line', { line: { kind: 'phone', numberId, agentId: null } });
    const saved = () => db.owner`select progress,undo,live_at,job_draft_id
      from automation_requests where id=${requestId}`;
    const before = await saved();
    expect(before[0]?.progress).toEqual({ voice: live, phone: live, plan: live });
    await db.owner`update automation_requests set advance_at=now() where id=${requestId}`;
    expect(await f.goLive.advance(f.workspace.id)).toBe(true);
    expect(await saved()).toEqual(before);
    expect(await answering(numberId)).toEqual([]);
    expect(await f.goLive.advance(f.workspace.id)).toBe(false);
    await client.close();
  });

  it('asks a person about the calling plan while an Admin still has to choose the number', async () => {
    const f = await fixture();
    const numberId = await addNumber(f);
    const { client, call } = await trusted(f, f.admin.cookie, false);
    const { requestId, steps } = await call(
      'prepare_automation',
      create({
        kind: 'voice_agent',
        definition: await reception(f),
        phone: {},
        outbound: outbound(),
      }),
    );
    expect(await progress(requestId)).toEqual({
      voice: { state: 'open' },
      phone: { state: 'open' },
      plan: { state: 'open' },
    });
    const draftId = steps.find(({ kind }) => kind === 'voice_agent')?.draftId;
    const published = await f.browser(`/v1/builds/${draftId}/keep`, { action: 'publish' });
    expect(published.status, await published.clone().text()).toBe(200);
    await settle(f);
    const status = await call('get_automation_status', { requestId });
    expect(status, JSON.stringify(status)).toMatchObject({ complete: false, waitingFor: 'admin' });
    expect(status.needsDecision).toBeTruthy();
    expect(await answering(numberId)).toEqual([]);
    const plan = await f.browser(`/v1/job-drafts/${stepDraft(status).draftId}/publish`, {});
    expect(plan.status, await plan.clone().text()).toBe(200);
    await settle(f);
    const waiting = await call('get_automation_status', { requestId });
    expect(waiting).toMatchObject({ complete: false, waitingFor: 'admin' });
    expect(waiting.needsDecision).toBeUndefined();
    const admin = await trusted(f);
    await admin.call('set_voice_line', {
      line: { kind: 'phone', numberId, agentId: ref(status, 'voice_agent') },
    });
    await settle(f);
    expect(await call('get_automation_status', { requestId })).toMatchObject({ complete: true });
    await Promise.all([client.close(), admin.client.close()]);
  });

  /** Holds the lock every pass and decision takes, queues them in order, then lets them run. */
  async function inOrder(f: Fixture, ...work: (() => Promise<unknown>)[]) {
    const held = await holdLock(db, (tx) => lockJobConfiguration(tx, f.workspace.id, true));
    const running: Promise<unknown>[] = [];
    for (const start of work) {
      running.push(start());
      await lockWaiters(db, running.length);
    }
    await held.release();
    return Promise.all(running);
  }

  /** A trusted plan whose dry run is done, so the next pass turns it on. */
  async function ready(f: Fixture, call: Call) {
    const prepared = await call(
      'prepare_automation',
      create({ kind: 'shared', version: reviewedVersion }),
    );
    const publish = vi
      .spyOn(f.jobs, 'publishForPerson')
      .mockRejectedValueOnce(new Error('connection lost'));
    await expect(settle(f)).rejects.toThrow('connection lost');
    publish.mockRestore();
    await db.owner`update automation_requests set advance_at=now() where id=${prepared.requestId}`;
    return prepared;
  }

  it('turns a plan on once when two workers reach it together', async () => {
    const f = await fixture();
    const { client, call } = await trusted(f);
    const { requestId, ...prepared } = await ready(f, call);
    const publish = vi.spyOn(f.jobs, 'publishForPerson');
    await inOrder(
      f,
      () => f.goLive.advance(f.workspace.id),
      () => f.goLive.advance(f.workspace.id),
    );
    expect(publish).toHaveBeenCalledTimes(1);
    publish.mockRestore();
    const { planId, versionId } = stepDraft({ requestId, ...prepared });
    expect(await active('job_plans', planId)).toBe(versionId);
    expect(await progress(requestId)).toEqual({ plan: live });
    expect(await call('get_automation_status', { requestId })).toMatchObject({
      applied: true,
      complete: true,
    });
    await client.close();
  });

  it.each(['the person first', 'the worker first'])(
    'keeps one publication when a person and a worker decide together, %s',
    async (order) => {
      const f = await fixture();
      const { client, call } = await trusted(f);
      const prepared = await ready(f, call);
      const { draftId, planId, versionId } = stepDraft(prepared);
      const person = async () => f.browser(`/v1/job-drafts/${draftId}/publish`, {});
      const worker = () => f.goLive.advance(f.workspace.id);
      const work = [person, worker];
      await inOrder(f, ...(order === 'the person first' ? work : work.reverse()));
      expect(await progress(prepared.requestId)).toEqual({ plan: live });
      await settle(f);
      expect(await active('job_plans', planId)).toBe(versionId);
      const status = await call('get_automation_status', { requestId: prepared.requestId });
      expect(status).toMatchObject({ applied: true, complete: true });
      expect(status.problem).toBeUndefined();
      await client.close();
    },
  );

  it('leaves a plan live when a person published it before the worker gave up', async () => {
    const f = await fixture();
    const { client, call } = await trusted(f);
    const prepared = await ready(f, call);
    const { requestId } = prepared;
    await db.owner`update automation_requests set advance_attempts=7 where id=${requestId}`;
    const lock = vi.spyOn(f.jobs, 'lockAutomationGrant').mockImplementationOnce(async () => {
      const response = await f.browser(`/v1/job-drafts/${stepDraft(prepared).draftId}/publish`, {});
      expect(response.status, await response.clone().text()).toBe(200);
      throw new Error('connection lost');
    });
    // The pass holds locks the person needs, so it fails before taking the configuration lock.
    await expect(f.goLive.advance(f.workspace.id)).rejects.toThrow('connection lost');
    lock.mockRestore();
    expect(await progress(requestId)).toEqual({ plan: live });
    await client.close();
  });

  it('says which part it gave up on after the last attempt', async () => {
    const f = await fixture();
    const { client, call } = await trusted(f);
    const { requestId } = await ready(f, call);
    await db.owner`update automation_requests set advance_attempts=7 where id=${requestId}`;
    const lock = vi
      .spyOn(f.jobs, 'lockAutomationGrant')
      .mockRejectedValueOnce(new Error('connection lost'));
    await expect(f.goLive.advance(f.workspace.id)).rejects.toThrow('connection lost');
    lock.mockRestore();
    expect(await progress(requestId)).toMatchObject({
      plan: { state: 'stopped', problem: { code: 'go_live_failed' } },
    });
    await client.close();
  });

  it('takes only the new revision live when it arrives during a pass', async () => {
    const f = await fixture();
    const { client, call } = await trusted(f);
    const prepared = await ready(f, call);
    const { requestId, revision } = prepared;
    const first = stepDraft(prepared);
    const revise = () =>
      call('prepare_automation', {
        request: {
          intent: 'continue',
          requestId,
          expectedRevision: revision,
          step: 'job',
          candidate: { kind: 'shared', version: { ...reviewedVersion, goal: 'The second goal' } },
          idempotencyKey: randomUUID(),
        },
      });
    // The pass read the first revision, and waits behind the one that replaces it.
    const [revised] = (await inOrder(f, revise, () => f.goLive.advance(f.workspace.id))) as [
      AutomationStatus,
      boolean,
    ];
    expect(await active('job_plans', first.planId)).toBeNull();
    expect(await progress(requestId)).toEqual({ plan: { state: 'working' } });
    await settle(f);
    const second = stepDraft(revised);
    expect(second.versionId).not.toBe(first.versionId);
    expect(await active('job_plans', second.planId)).toBe(second.versionId);
    expect(await progress(requestId)).toEqual({ plan: live });
    await client.close();
  });
});

it('builds one automation from an agent and its own work, and controls them together', async () => {
  const f = await fixture();
  await addNumber(f);
  const { client, call } = await trusted(f);
  const definition = await reception(f, 'Service agent');
  const work = await ownWork(f);
  const outsideContacts = [{ name: 'Example Imaging', email: '  Scans@Example.com ' }];
  const prepared = await call(
    'prepare_automation',
    create({
      kind: 'voice_agent',
      definition,
      phone: {},
      work: {
        ...work,
        version: {
          ...work.version,
          grantCeiling: { ...work.version.grantCeiling, fence: { family: [], outsideContacts } },
        },
      },
    }),
  );
  await settle(f);
  const status = await call('get_automation_status', { requestId: prepared.requestId });
  expect(status, JSON.stringify(status)).toMatchObject({ applied: true, complete: true });
  const [agentId, planId] = [ref(status, 'voice_agent'), ref(status, 'job')];

  // One row, with its work inside it.
  for (const query of ['', '?view=active']) {
    const list = (await (await f.browser(`/v1/automations${query}`)).json()) as AutomationPage;
    expect(list.items.map(({ ref }) => ref)).toEqual([{ kind: 'voice_agent', id: agentId }]);
    expect(list.items[0]?.followUps).toMatchObject([{ planId, owned: true, state: 'active' }]);
  }
  const detail = async () =>
    (await (await f.browser(`/v1/automations/voice_agent/${agentId}`)).json()) as AutomationDetail;
  expect((await detail()).voice?.work).toMatchObject({ planId, status: 'active', live: 0 });
  const saved = await f.browser(`/v1/job-plans/${planId}`);
  expect(await saved.json()).toMatchObject({
    versions: [
      {
        grantCeiling: {
          fence: { outsideContacts: [{ name: 'Example Imaging', email: 'scans@example.com' }] },
        },
      },
    ],
  });

  const change = async (action: string) =>
    call('request_automation_change', {
      target: { kind: 'voice_agent', id: agentId },
      component: { kind: 'voice_agent' },
      expectedRevision: (await detail()).revision,
      action,
      idempotencyKey: randomUUID(),
    });
  const plan = async () =>
    (await db.owner<{ status: string }[]>`select status from job_plans where id=${planId}`)[0]
      ?.status;
  await change('pause');
  // The plan keeps its own status. The engine holds its work, and nobody can start more.
  expect([await paused(agentId), await plan()]).toEqual(['admin', 'active']);
  const versionId = await active('job_plans', planId);
  const refused = await f.browser(`/v1/job-plans/${planId}/jobs/prepare`, {
    expectedVersionId: versionId,
    input: {},
  });
  expect(refused.status, await refused.clone().text()).toBe(409);
  expect(await refused.json()).toMatchObject({ error: { code: 'agent_paused' } });
  const batch = await f.browser(`/v1/job-plans/${planId}/jobs/bulk-prepare`, {
    expectedVersionId: versionId,
    input: {},
    recordIds: [f.record],
  });
  expect(await batch.json()).toMatchObject({ error: { code: 'agent_paused' } });
  const page = (await (await f.browser(`/v1/job-plans/${planId}`)).json()) as { agent: unknown };
  expect(page.agent).toEqual({ id: agentId, name: 'Service agent', paused: true });
  await change('resume');
  expect([await paused(agentId), await plan()]).toEqual([null, 'active']);
  // The web app's own pause button takes the other route.
  await f.browser(`/v1/voice-agents/${agentId}/pause`, { paused: true });
  expect(await paused(agentId)).toBe('admin');
  await f.browser(`/v1/voice-agents/${agentId}/pause`, { paused: false });
  expect(await paused(agentId)).toBeNull();

  await db.owner`update voice_agent_lines set detached_at=now() where agent_id=${agentId}`;
  const archived = await change('archive');
  expect([await paused(agentId), await plan()]).toEqual(['archived', 'archived']);
  await call('undo_change', { id: archived.requestId });
  expect([await paused(agentId), await plan()]).toEqual([null, 'active']);
  await client.close();
});

it('lets an agent without a voice own work that places no calls, and refuses work beside outbound', async () => {
  const f = await fixture();
  const { client, call } = await trusted(f);
  const { voice, ...definition } = await reception(f, 'Writer');
  const { outboundGreeting: _, ...quiet } = voice;
  const prepared = await call(
    'prepare_automation',
    create({
      kind: 'voice_agent',
      definition: { ...definition, voice: quiet },
      work: await ownWork(f),
    }),
  );
  await settle(f);
  const status = await call('get_automation_status', { requestId: prepared.requestId });
  expect(status, JSON.stringify(status)).toMatchObject({ applied: true, complete: true });
  const [plan] = await db.owner<{ agent_id: string; calls: unknown }[]>`
    select p.agent_id,v.grant_ceiling->'calls' as calls from job_plans p
    join job_plan_versions v on v.id=p.active_version_id where p.id=${ref(status, 'job')}`;
  expect(plan).toEqual({ agent_id: ref(status, 'voice_agent'), calls: null });
  // It has no line and needs none: its own work keeps it active.
  const list = (await (await f.browser('/v1/automations?view=active')).json()) as AutomationPage;
  expect(list.items).toMatchObject([
    { ref: { id: ref(status, 'voice_agent') }, state: 'active', attention: [] },
  ]);
  // A step that calls people needs an agent that can speak first, and any other step its grant.
  const work = await ownWork(f);
  for (const [operation, needs] of [
    ['calls.place', 'voice.outboundGreeting'],
    ['whatsapp.send', 'grantCeiling.messages'],
  ] as const) {
    const refused = await callTool(
      client,
      'prepare_automation',
      create({
        kind: 'voice_agent',
        definition: { ...(await reception(f, 'Mute')), voice: quiet },
        work: {
          ...work,
          version: { ...work.version, intentSteps: { act: { scope: 'job', operation } } },
        },
      }),
    );
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused)).toContain(needs);
  }
  const both = await callTool(
    client,
    'prepare_automation',
    create({
      kind: 'voice_agent',
      definition: await reception(f, 'Both'),
      work: await ownWork(f),
      outbound: outbound(),
    }),
  );
  expect(both.isError).toBe(true);
  await client.close();
});

it('stops every assignment of an archived agent, after trust, and undoes only once they stopped', async () => {
  const f = await fixture();
  await addNumber(f);
  const { client, call } = await trusted(f);
  const prepared = await call(
    'prepare_automation',
    create({
      kind: 'voice_agent',
      definition: await reception(f, 'Service agent'),
      work: await ownWork(f),
    }),
  );
  await settle(f);
  const status = await call('get_automation_status', { requestId: prepared.requestId });
  expect(status, JSON.stringify(status)).toMatchObject({ complete: true });
  const [agentId, planId] = [ref(status, 'voice_agent'), ref(status, 'job')];
  const version = await active('job_plans', planId);
  // One more assignment than archiving closes at once.
  const assign = (count: number) =>
    db.owner`insert into jobs(workspace_id,plan_id,plan_kind,version_id,key_mode,input,state,authority,
        started_by,expires_at,limits)
      select ${f.workspace.id},${planId},'shared',${version ?? null},'occurrence','{}','waiting',
        ${db.owner.json({ records: [], tools: [], model: false, principalUserId: f.admin.userId })},
        '{"type":"user","id":"fixture"}',now()+interval '1 day','{"maxRuns":2,"maxDays":2,"maxSends":0,"runSeconds":60}'
      from generate_series(1,${count}::integer)`;
  await assign(51);
  const live = async () =>
    (
      await db.owner<{ n: number }[]>`select count(*)::int as n from jobs
        where plan_id=${planId} and ended_at is null`
    )[0]?.n;
  const detail = async (cookie = f.admin.cookie) =>
    (await (
      await f.browser(`/v1/automations/voice_agent/${agentId}`, undefined, cookie)
    ).json()) as AutomationDetail;
  // A colleague sees the plan, and counts only the assignments they may read.
  expect((await detail()).voice?.work?.live).toBe(51);
  expect((await detail(f.named.cookie)).voice?.work).toMatchObject({ planId, live: 0 });

  const archive = async (by: Call) =>
    by('request_automation_change', {
      target: { kind: 'voice_agent', id: agentId },
      component: { kind: 'voice_agent' },
      expectedRevision: (await detail()).revision,
      action: 'archive',
      idempotencyKey: randomUUID(),
    });
  const stranger = await oauth(f, f.admin.cookie, true, 'read write', false);
  const asked = await archive(mcpCall(stranger.client));
  expect(asked.needsDecision, JSON.stringify(asked)).toBeTruthy();
  expect(await live()).toBe(51);
  await stranger.client.close();

  // Its person approves that same request, and can undo it like any archive.
  const decided = await f.browser(`/v1/automations/requests/${asked.requestId}/decision`, {
    decision: 'approve',
    expectedRevision: asked.revision,
    impact: asked.change?.digest,
    idempotencyKey: randomUUID(),
  });
  expect(decided.status, await decided.clone().text()).toBe(200);
  expect([await paused(agentId), await live()]).toEqual(['archived', 1]);
  const stop = () =>
    inWorkspace(f.sql, f.workspace.id, (tx) => stopRetiredJobs(tx, f.workspace.id, 50));
  await stop();
  await call('undo_change', { id: asked.requestId });
  expect([await paused(agentId), await active('job_plans', planId)]).toEqual([null, version]);

  await assign(51);
  const archived = await archive(call);
  expect(await paused(agentId)).toBe('archived');
  expect(await live()).toBe(1);
  const early = await callTool<{ error: { code: string } }>(client, 'undo_change', {
    id: archived.requestId,
  });
  expect(early.body.error.code).toBe('jobs_still_stopping');
  expect(await paused(agentId)).toBe('archived');
  await stop();
  await call('undo_change', { id: archived.requestId });
  expect([await paused(agentId), await live()]).toEqual([null, 0]);

  // A plan archived by itself may leave its assignments to finish. The agent still ends them.
  await assign(51);
  await db.owner`update job_plans set status='archived' where id=${planId}`;
  const last = await archive(call);
  expect(await live()).toBe(1);
  const soon = await callTool<{ error: { code: string } }>(client, 'undo_change', {
    id: last.requestId,
  });
  expect(soon.body.error.code).toBe('jobs_still_stopping');
  await stop();
  await call('undo_change', { id: last.requestId });
  // The plan was archived before the agent, so it stays archived.
  expect([await paused(agentId), await live()]).toEqual([null, 0]);
  expect(await db.owner`select status from job_plans where id=${planId}`).toEqual([
    { status: 'archived' },
  ]);
  await client.close();
});

it('refuses work that does not say whom it may reach or what it is about', async () => {
  const f = await fixture();
  const { client } = await trusted(f);
  const definition = await reception(f, 'Loose');
  const attempt = async (work: unknown) =>
    JSON.stringify(
      (
        await callTool(
          client,
          'prepare_automation',
          create({ kind: 'voice_agent', definition, work }),
        )
      ).body,
    );
  expect(await attempt(outbound())).toContain('grantCeiling.fence');
  expect(await attempt(outbound({ fence: { family: [] } }))).toContain('recordAction');
  await client.close();
});

/** An agent on a phone line with its own work, live. */
async function serviceAgent(f: Fixture, call: Call) {
  await addNumber(f);
  const prepared = await call(
    'prepare_automation',
    create({
      kind: 'voice_agent',
      definition: await reception(f, 'Service agent'),
      phone: {},
      work: await ownWork(f),
    }),
  );
  await settle(f);
  const status = await call('get_automation_status', { requestId: prepared.requestId });
  expect(status, JSON.stringify(status)).toMatchObject({ applied: true, complete: true });
  return { agentId: ref(status, 'voice_agent'), planId: ref(status, 'job') };
}
const read = async <T>(f: Fixture, path: string, cookie = f.admin.cookie) => {
  const response = await f.browser(path, undefined, cookie);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as T;
};

it('turns one channel off and on for the whole automation, with undo and one history', async () => {
  const f = await fixture();
  const { client, call } = await trusted(f);
  const { agentId, planId } = await serviceAgent(f, call);
  const overview = (id: string) => read<AutomationOverview>(f, `/v1/automations/${id}`);
  const whole = await overview(agentId);
  expect(whole).toMatchObject({
    id: agentId,
    agentId,
    planId,
    name: 'Service agent',
    state: 'on',
    follows: { one: 'Task', many: 'Tasks' },
    jobs: { active: 0, ended: 0, needsYou: 0 },
    channels: [{ kind: 'phone', on: true, starts: true, answers: true }],
  });
  // Either ID names the same automation.
  expect(await overview(planId)).toEqual(whole);

  const detail = () => read<AutomationDetail>(f, `/v1/automations/voice_agent/${agentId}`);
  const channel = async (action: string, kind = 'phone', target = 'voice_agent') =>
    callTool<AutomationStatus>(client, 'request_automation_change', {
      target: { kind: target, id: target === 'plan' ? planId : agentId },
      component: { kind: 'channel', channel: kind },
      expectedRevision:
        target === 'plan'
          ? (await read<AutomationDetail>(f, `/v1/automations/plan/${planId}`)).revision
          : (await detail()).revision,
      action,
      idempotencyKey: randomUUID(),
    });
  const on = async () => (await overview(agentId)).channels[0]?.on;
  // Work in flight on other channels goes on through the switch and its undo.
  const version = await active('job_plans', planId);
  const [run] = await db.owner<{ id: string }[]>`with j as (
      insert into jobs(workspace_id,plan_id,plan_kind,version_id,key_mode,focus_record_id,input,state,
        authority,started_by,expires_at,limits,runs_started)
      values(${f.workspace.id},${planId},'shared',${version ?? null},'record',${f.record},'{}','running',
        ${db.owner.json({ records: [], tools: [], model: false, principalUserId: f.named.userId })},
        '{"type":"user","id":"fixture"}',now()+interval '1 day',
        '{"maxRuns":2,"maxDays":2,"maxSends":3,"runSeconds":60}',1) returning id)
    insert into job_runs(workspace_id,job_id,number,version_id,state,retry_until,available_at,claimed_at,
      lease_until,effects_until,notes_at_claim)
    select ${f.workspace.id},id,1,${version ?? null},'leased',now()+interval '1 hour',now(),now(),
      now()+interval '1 hour',now()+interval '1 hour','{}' from j returning id`;
  const inFlight = async () =>
    (await db.owner`select state from job_runs where id=${run?.id ?? null}`)[0]?.state;
  const turned = await channel('turn_off');
  expect(turned.body, JSON.stringify(turned.body)).toMatchObject({ applied: true });
  expect(await on()).toBe(false);
  expect((await detail()).controls).toContainEqual(
    expect.objectContaining({
      action: 'turn_on',
      component: { kind: 'channel', channel: 'phone' },
    }),
  );
  const list = await read<AutomationPage>(f, '/v1/automations?view=active');
  expect(list.items[0]).toMatchObject({ channels: [], following: { many: 'Tasks', active: 1 } });
  // Already off, never used, and a plan that has an agent: each says why nothing changed.
  expect((await channel('turn_off')).body.change?.impact.blockers[0]?.code).toBe('channel_state');
  expect((await channel('turn_off', 'email')).body.change?.impact.blockers[0]?.code).toBe(
    'channel_unused',
  );
  expect(JSON.stringify((await channel('turn_off', 'phone', 'plan')).body)).toContain(agentId);
  await call('undo_change', { id: turned.body.requestId });
  expect(await on()).toBe(true);
  expect(await inFlight()).toBe('leased');

  // A change made to the plan by its own ID is in the same history.
  const plan = await read<AutomationDetail>(f, `/v1/automations/plan/${planId}`);
  await call('request_automation_change', {
    target: { kind: 'plan', id: planId },
    component: { kind: 'plan' },
    expectedRevision: plan.revision,
    action: 'pause',
    idempotencyKey: randomUUID(),
  });
  expect((await detail()).history?.items.map(({ action }) => action)).toEqual([
    'pause',
    'turn_off',
  ]);
  await client.close();
});

it('changes a channel once when two people turn it off at the same time', async () => {
  const f = await fixture();
  const { client, call } = await trusted(f);
  const { agentId } = await serviceAgent(f, call);
  const { revision } = await read<AutomationDetail>(f, `/v1/automations/voice_agent/${agentId}`);
  const results = await Promise.all(
    [1, 2].map(() =>
      callTool<{ applied?: boolean; error?: { code: string } }>(
        client,
        'request_automation_change',
        {
          target: { kind: 'voice_agent', id: agentId },
          component: { kind: 'channel', channel: 'phone' },
          expectedRevision: revision,
          action: 'turn_off',
          idempotencyKey: randomUUID(),
        },
      ),
    ),
  );
  expect(results.map(({ body }) => body.error?.code ?? body.applied).toSorted()).toEqual(
    [true, 'automation_impact_changed'].toSorted(),
  );
  expect(await db.owner`select channels_off from voice_agents where id=${agentId}`).toEqual([
    { channels_off: ['phone'] },
  ]);
  await client.close();
});

it('resumes everything at once after failures paused its work, and undo pauses it again', async () => {
  const f = await fixture();
  const { client, call } = await trusted(f);
  const { agentId, planId } = await serviceAgent(f, call);
  await db.owner`update job_plans set status='paused',paused_reason='failures',failed_streak=5
    where id=${planId}`;
  const state = async () => {
    const { state, pausedBy } = await read<AutomationOverview>(f, `/v1/automations/${agentId}`);
    return [state, pausedBy];
  };
  expect(await state()).toEqual(['paused', 'failures']);
  // Its work stopped, but whoever gets in touch is still answered, and the page says so.
  expect(await read(f, `/v1/automations/${agentId}`)).toMatchObject({ stillAnswers: true });
  const detail = await read<AutomationDetail>(f, `/v1/automations/voice_agent/${agentId}`);
  const resumed = await call('request_automation_change', {
    target: { kind: 'voice_agent', id: agentId },
    component: { kind: 'voice_agent' },
    expectedRevision: detail.revision,
    action: 'resume',
    idempotencyKey: randomUUID(),
  });
  expect(resumed).toMatchObject({ applied: true });
  expect(await state()).toEqual(['on', null]);
  await call('undo_change', { id: resumed.requestId });
  expect(await state()).toEqual(['paused', 'failures']);

  // Once the plan has changed again, undoing the resume would take that change back too.
  const again = await call('request_automation_change', {
    target: { kind: 'voice_agent', id: agentId },
    component: { kind: 'voice_agent' },
    expectedRevision: (await read<AutomationDetail>(f, `/v1/automations/voice_agent/${agentId}`))
      .revision,
    action: 'resume',
    idempotencyKey: randomUUID(),
  });
  expect(again).toMatchObject({ applied: true });
  await db.owner`update job_plans set updated_at=clock_timestamp() where id=${planId}`;
  const late = await callTool(client, 'undo_change', { id: again.requestId });
  expect(late.isError, JSON.stringify(late.body)).toBe(true);
  expect(await state()).toEqual(['on', null]);
  await client.close();
});

it('lists emails, messages and calls together, and an email only for those who may see its job', async () => {
  const f = await fixture();
  const { client, call } = await trusted(f);
  const { agentId, planId } = await serviceAgent(f, call);
  const version = await active('job_plans', planId);
  const ws = f.workspace.id;
  const authority = { records: [], tools: [], model: false, principalUserId: f.admin.userId };
  const [job] = await db.owner<{ id: string }[]>`insert into jobs(workspace_id,plan_id,plan_kind,
      version_id,key_mode,focus_record_id,input,state,authority,started_by,expires_at,limits,runs_started)
    values(${ws},${planId},'shared',${version ?? null},'record',${f.record},'{}','waiting',
      ${db.owner.json(authority)},'{"type":"user","id":"fixture"}',now()+interval '1 day',
      '{"maxRuns":2,"maxDays":2,"maxSends":3,"runSeconds":60}',1) returning id`;
  const jobId = job?.id as string;
  const [run] = await db.owner<{ id: string }[]>`insert into job_runs(workspace_id,job_id,number,
      version_id,state,retry_until,available_at,claimed_at,finished_at,notes_at_claim,log_line)
    values(${ws},${jobId},1,${version ?? null},'settled',now(),now(),now(),now(),'{}','Sent the summary')
    returning id`;
  const inbox = '0ced3312-0fca-40da-aad8-3c0e43e764a7';
  const send = (operation: string, input: object, status: string, minutes: number) =>
    db.owner`insert into job_actions(workspace_id,job_id,first_run_id,intent_key,kind,operation,
        request_hash,request,account_binding,status,effect_class,created_by,dispatch_at,error_code)
      values(${ws},${jobId},${run?.id ?? null},${randomUUID()},'tool',${operation},'hash',
        ${db.owner.json({ input } as never)},${db.owner.json({ registrationId: inbox, provider: 'resend_inbox' })},
        ${status},'send','{"type":"agent","id":"fixture"}',now()-${minutes}*interval '1 minute',
        ${status === 'failed' ? 'send_gap' : null})`;
  await send('inbox_send_email', { to: 'dana@example.com', subject: 'Your summary' }, 'done', 60);
  await send('inbox_send_email', { to: 'dana@example.com', subject: 'Refused' }, 'failed', 50);
  const conversation = (direction: string, channel: string, minutes: number, preview = false) =>
    db.owner`insert into customer_conversations(workspace_id,agent_id,version_id,channel,direction,
        caller_number,status,admission_expires_at,deadline,model,started_at,ended_at,outcome,finish,preview_by,preview_definition,text_history)
      select ${ws},id,${preview ? null : db.owner`active_version_id`},${channel},${direction},'+12025550123','ended',now(),now(),'{}',
        now()-${minutes}*interval '1 minute',now()-${minutes - 2}*interval '1 minute','answered',
        '{"summary":"Asked about parking.","outcome":"answered","transcript":[]}',
        ${preview ? db.owner.json({ type: 'user', id: 'x' }) : null},${preview ? db.owner.json({}) : null},'[{"role":"user","text":"Hi","at":"2026-01-01T00:00:00Z"}]'
      from voice_agents where id=${agentId}`;
  await conversation('inbound', 'voice', 30);
  await conversation('inbound', 'text', 20);
  await conversation('inbound', 'voice', 10, true);
  // The person wrote, and the reply never went out.
  await db.owner`insert into customer_messages(workspace_id,conversation_id,provider,provider_message_id,text,status)
    select workspace_id,id,'twilio',${randomUUID()},'Hi','failed' from customer_conversations
    where workspace_id=${ws} and channel='text'`;

  const path = (id: string, query = '') => `/v1/automations/${id}/conversations${query}`;
  const all = await read<AutomationConversations>(f, path(agentId));
  expect(all.items).toMatchObject([
    {
      channel: 'whatsapp',
      source: 'conversation',
      messages: 1,
      handle: '+12025550123',
      trouble: 'unanswered',
    },
    {
      channel: 'phone',
      direction: 'inbound',
      seconds: 120,
      summary: 'Asked about parking.',
      trouble: null,
    },
    { channel: 'email', direction: 'outbound', summary: 'Your summary', jobId },
  ]);
  expect(all.items).toHaveLength(3);
  expect(all.counts).toEqual({ email: 1, whatsapp: 1, phone: 1 });
  expect(await read<AutomationConversations>(f, path(planId))).toEqual(all);
  const calls = await read<AutomationConversations>(f, path(agentId, '?channel=phone'));
  expect([calls.items.length, calls.counts]).toEqual([1, all.counts]);
  // Pages meet without a gap or a repeat.
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const page: AutomationConversations = await read(
      f,
      path(agentId, `?limit=1${cursor ? `&cursor=${cursor}` : ''}`),
    );
    seen.push(...page.items.map(({ id }) => id));
    cursor = page.nextCursor;
  } while (cursor);
  expect(seen).toEqual(all.items.map(({ id }) => id));

  // The job is the admin's, so a colleague reads the calls but not its emails.
  const colleague = await read<AutomationConversations>(f, path(agentId), f.named.cookie);
  expect(colleague.counts).toEqual({ email: 0, whatsapp: 1, phone: 1 });
  expect(await call('list_automation_conversations', { id: agentId })).toMatchObject({
    counts: all.counts,
  });
  const jobs = await read<{ items: object[] }>(f, `/v1/jobs?planId=${planId}`);
  expect(jobs.items).toMatchObject([
    { standing: 'Sent the summary', lastContact: { channel: 'email', direction: 'outbound' } },
  ]);
  const { cli } = { cli: (await cliAccess(f, true)).client };
  expect((await cli.automationConversations(agentId)).counts).toEqual(all.counts);
  expect((await cli.automationOverview(planId)).id).toBe(agentId);
  await client.close();
});
