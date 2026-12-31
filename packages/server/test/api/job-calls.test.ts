import { createHash, randomUUID } from 'node:crypto';
import type { InputSchema } from '@retainer/extension';
import { checkJobPlan } from '@retainer/runner/job';
import {
  type AutomationChangeDecision,
  type AutomationChangeInput,
  automationPrepareInput,
  type CustomerFinish,
  JOB_CALL_OPERATION,
  JOB_SDK_VERSION,
  JOB_WHATSAPP_OPERATION,
  type JobEditRouting,
  type JobEffectRequest,
  type JobPlanRules,
  type JobPlanVersionInput,
  type JobStartAt,
  type JobTriggerInput,
  voiceAgentDefinition,
  type WhatsAppTemplateContent,
} from '@retainer/shared';
import twilioSdk from 'twilio';
import { beforeEach, expect, it, vi } from 'vitest';
import { jobRules } from '../../src/agents/rules.js';
import { createJobsApi } from '../../src/api/routes/jobs-service.js';
import { Automations } from '../../src/automations/service.js';
import { FeatureBuilds } from '../../src/builds/service.js';
import type { Caller } from '../../src/caller.js';
import { agentGoal, jobAgent } from '../../src/db/agent-work.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { inWorkspace, lockSchemaShared } from '../../src/db/tx.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { readAction, resolveJobAction } from '../../src/job-runtime/actions.js';
import { lockJobConfiguration } from '../../src/job-runtime/delivery.js';
import { JobEngine } from '../../src/job-runtime/engine.js';
import { lockExtensionJobParent } from '../../src/job-runtime/extension-tools.js';
import { sendAllowedAt } from '../../src/job-runtime/plan-rules.js';
import { jobReviewDigest } from '../../src/job-runtime/review.js';
import type { JobLease } from '../../src/job-runtime/types.js';
import { JobActionBroker } from '../../src/jobs/action-broker.js';
import { enqueueJobAgent, jobAgentTool, jobAgentWorker } from '../../src/jobs/agent-bridge.js';
import { jobCapabilities } from '../../src/jobs/capabilities.js';
import { jobSdkDescription } from '../../src/jobs/check.js';
import { jobRecordActions } from '../../src/jobs/record-actions.js';
import { Jobs } from '../../src/jobs/service.js';
import { JobSources } from '../../src/jobs/sources.js';
import { logEventFor } from '../../src/memory/service.js';
import {
  assignCustomerNumber,
  setCustomerNumberWhatsApp,
  unassignCustomerNumber,
} from '../../src/operator/customer-numbers.js';
import { changeWhatsAppTemplate } from '../../src/operator/whatsapp-templates.js';
import { listAutomations } from '../../src/reads/automations.js';
import { JobReads } from '../../src/reads/jobs.js';
import { createRecord, mergeRecord, patchRecord, withRead } from '../../src/records/service.js';
import { recordActivity } from '../../src/retrieval/activity.js';
import { applyTemplate, seedWorkspace } from '../../src/templates/apply.js';
import { agentCore } from '../../src/voice-agent-runtime/prompt.js';
import {
  type CustomerDialer,
  CustomerSendRefused,
} from '../../src/voice-agent-runtime/provider.js';
import {
  parseApprovedTemplate,
  type WhatsAppProvider,
} from '../../src/voice-agent-runtime/whatsapp-provider.js';
import { CustomerActions } from '../../src/voice-agents/actions.js';
import { outboundCalls } from '../../src/voice-agents/calls.js';
import { CustomerConversations } from '../../src/voice-agents/conversation.js';
import { readCustomerConversation } from '../../src/voice-agents/detail.js';
import { type VoiceAgentOptions, VoiceAgents } from '../../src/voice-agents/service.js';
import { OutboundWhatsApp } from '../../src/voice-agents/whatsapp-outbound.js';
import { sweepVoiceAgents } from '../../src/worker/voice-agents.js';
import { startTestApp } from '../helpers/app.js';
import { holdLock, lockWaiters, useTestDatabase } from '../helpers/db.js';
import { extensionFixture } from '../helpers/extensions.js';

const db = useTestDatabase({ perTestPools: true });
// The clinic's number and the deployment's minutes are shared by the whole database.
beforeEach(async () => {
  await db.owner`truncate workspaces cascade`;
});
const origin = 'https://retainer.example.test';
const voice = {
  secret: 'job-calls-test-voice-secret',
  origin: 'https://voice.example.test',
  model: { provider: 'fake', model: 'voice' },
};
const twilio = { accountSid: `AC${'a'.repeat(32)}`, authToken: 'synthetic-twilio-auth-token' };
const clinic = '+12025550137';
const dana = '+12025550123';
const sid = () => `CA${randomUUID().replaceAll('-', '')}`;
const source =
  "export async function main() { return { ending: { kind: 'finish', outcome: 'Done' }, notes: {}, log: '', changed: false }; }";

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('fixture row missing');
  return value;
}

/** A clinic with one published agent that may call people, its number, and a dialer that records. */
async function clinicWorkspace(
  options: Partial<VoiceAgentOptions> = {},
  provider?: WhatsAppProvider,
) {
  const workspaceId = randomUUID();
  const organizationId = randomUUID();
  const userId = randomUUID();
  const session = randomUUID();
  await db.owner`insert into organizations(id,name) values(${organizationId},'Job calls')`;
  await db.owner`insert into workspaces(id,organization_id,slug,name)
    values(${workspaceId},${organizationId},${workspaceId},'Job calls')`;
  await db.owner`insert into users(id,name,email) values(${userId},'Owner',${`${userId}@example.test`})`;
  await db.owner`insert into organization_members(organization_id,user_id,role)
    values(${organizationId},${userId},'member')`;
  await db.owner`insert into workspace_members(organization_id,workspace_id,user_id,role)
    values(${organizationId},${workspaceId},${userId},'admin')`;
  await db.owner`insert into sessions(token,user_id,expires_at)
    values(${session},${userId},now()+interval '1 hour')`;
  const owner = {
    workspaceId,
    userId,
    actor: { type: 'user', id: userId },
    scopes: ['read', 'write', 'admin'],
    person: { id: userId, name: 'Owner', check: { kind: 'session', token: session } },
  } satisfies Caller;
  const sql = db.connect({ role: RUNTIME_ROLE });
  await inWorkspace(sql, workspaceId, async (tx) => {
    await seedWorkspace(tx, workspaceId);
    await applyTemplate(tx, {
      workspaceId,
      actor: owner.actor,
      scopes: ['admin', 'schema:write'],
      name: 'starter',
      trusted: true,
    });
  });
  const dialer = {
    place: vi.fn<CustomerDialer['place']>(async () => ({ callSid: sid() })),
    end: vi.fn<CustomerDialer['end']>(async () => undefined),
  };
  const customer = { voice, twilio, dialer, ...options };
  const agents = new VoiceAgents(sql, {
    accounts: false,
    catalog: new ExtensionCatalog().runtime,
    ...customer,
  });
  const { objects } = await agents.capabilities(owner);
  const object = (name: string) => required(objects.find((entry) => entry.name === name));
  const field = (name: string, key: string) =>
    required(object(name).fields.find((entry) => entry.name === key)).id;
  const definition = voiceAgentDefinition.parse({
    name: 'Clinic follow-up',
    instructions: 'Book the visit.',
    language: 'English',
    knowledge: '',
    event: object('conversation').id,
    voice: {
      greeting: 'Hello, how can I help?',
      outboundGreeting: 'Hello, this is the clinic.',
      style: '',
    },
    text: { style: '' },
    records: { match: [field('person', 'phones')], brief: [field('person', 'name')] },
    actions: [{ kind: 'end', name: 'end', description: 'End the call', channels: ['voice'] }],
  });
  const publish = async (value: typeof definition) => {
    const proposal = await inWorkspace(sql, workspaceId, async (tx) => {
      await lockSchemaShared(tx, workspaceId);
      return agents.propose(tx, owner, value);
    });
    await agents.publish(owner, proposal.id, proposal.updatedAt);
    return proposal.id;
  };
  const agentId = await publish(definition);
  await assignCustomerNumber(db.owner, {
    number: clinic,
    providerId: `PN${'c'.repeat(32)}`,
    workspace: workspaceId,
    agent: agentId,
    confirmWorkspace: workspaceId,
  });
  const [number] = await db.owner<{ id: string }[]>`select id from customer_numbers`;
  const numberId = required(number).id;
  const [personObject] = await db.owner<{ id: string }[]>`select id from object_types
    where workspace_id=${workspaceId} and name_singular='person'`;
  const person = async (first: string, ...numbers: string[]) =>
    (
      await createRecord(sql, owner, 'person', {
        name: { first },
        phones: {
          primary: { number: numbers[0] },
          additional: numbers.slice(1).map((value) => ({ number: value })),
        },
      })
    ).id;
  const conversations = new CustomerConversations(agents);
  const calls = required(outboundCalls(sql, agents, origin, jobRules));
  const engine = new JobEngine(sql, 'job-calls-test-ending-secret');
  const unavailable = async () => {
    throw new Error('this job has no tools');
  };
  const whatsapp = provider && new OutboundWhatsApp(sql, agents, provider, origin, jobRules);
  const broker = new JobActionBroker({
    sql,
    engine,
    tool: { enqueue: unavailable, retry: unavailable },
    recordWrite: jobRecordActions(sql),
    calls,
    whatsapp,
    agent: { enqueue: enqueueJobAgent },
  });
  const app = startTestApp(db, {
    publicOrigin: origin,
    voiceAgents: { ...customer, speechAvailable: false },
    jobRuntime: Object.assign(broker, whatsapp ? { whatsapp } : {}),
  });
  const jobs = new Jobs(sql, { approvalSecret: 'job-calls-test-approval-secret' });
  const api = createJobsApi(sql, jobs, {
    catalog: new ExtensionCatalog().runtime,
    agent: false,
    model: false,
    calls,
    messages: !!whatsapp,
  });

  /** A signed Twilio callback for the latest placed call. */
  const hook = async (
    kind: 'status' | 'detection',
    fields: Record<string, string>,
    from = required(dialer.place.mock.lastCall)[0].callbacks,
    sign = true,
  ) => {
    const url = required(from[kind]);
    const params = { AccountSid: twilio.accountSid, ...fields };
    const signature = twilioSdk.getExpectedTwilioSignature(twilio.authToken, url, params);
    const { pathname, search } = new URL(url);
    return app.app.request(pathname + search, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...(sign && { 'x-twilio-signature': signature }),
      },
      body: new URLSearchParams(params),
    });
  };
  const row = async (id?: string) => {
    const [found] = await db.owner`select * from customer_conversations
      where direction='outbound' ${id ? db.owner`and id=${id}` : db.owner``}
      order by created_at desc,id desc limit 1`;
    return required(found);
  };
  return {
    workspaceId,
    owner,
    sql,
    agents,
    definition,
    publish,
    agentId,
    numberId,
    personObject: required(personObject).id,
    dialer,
    person,
    app,
    conversations,
    calls,
    engine,
    broker,
    jobs,
    api,
    hook,
    row,
  };
}
type World = Awaited<ReturnType<typeof clinicWorkspace>>;

type PlanOptions = {
  shared?: boolean;
  fence?: JobPlanVersionInput['grantCeiling']['fence'];
  calls?: boolean;
  templates?: string[];
  triggerMember?: boolean;
  model?: boolean;
  records?: boolean;
  maxSends?: number;
  maxRuns?: number;
  rules?: JobPlanRules;
  recordAction?: JobPlanVersionInput['recordAction'];
  source?: string;
  intentSteps?: Record<string, { scope: 'job' | 'batch'; operation: string }>;
};

async function plan(
  world: World,
  options: PlanOptions = {},
  schedule?: {
    startAt: JobStartAt;
    focusRecordId: string;
  },
) {
  const { jobs, owner, sql, workspaceId } = world;
  const planSource = options.source ?? source;
  const definition: JobPlanVersionInput = {
    name: 'Book a visit',
    goal: 'Book a visit',
    completionCriteria: 'The visit is booked',
    source: planSource,
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    grantCeiling: {
      ...(options.fence ? { fence: options.fence } : {}),
      records:
        options.records === false
          ? []
          : [{ objectTypeId: world.personObject, operation: 'records.get' }],
      model: options.model ?? false,
      ...(options.calls === false
        ? {}
        : { calls: { agentId: world.agentId, numberId: world.numberId } }),
      ...(options.templates
        ? { messages: { numberId: world.numberId, templates: options.templates } }
        : {}),
      ...(options.triggerMember ? { triggerMember: { userId: owner.userId } } : {}),
      tools: [],
    },
    limits: {
      maxRuns: options.maxRuns ?? 20,
      maxDays: 5,
      maxSends: options.maxSends ?? 5,
      runSeconds: 60,
    },
    intentSteps: options.intentSteps ?? { call: { scope: 'job', operation: JOB_CALL_OPERATION } },
    ...(options.rules ? { rules: options.rules } : {}),
    ...(options.recordAction ? { recordAction: options.recordAction } : {}),
  };
  const draft =
    schedule &&
    (await world.api.prepareDraft(owner, {
      kind: 'one_off',
      version: definition,
      input: {},
      ...schedule,
    }));
  const planId =
    draft?.planId ?? (await jobs.createPlan(owner, options.shared ? 'shared' : 'one_off')).id;
  const version = draft
    ? required(await jobs.claimValidation(workspaceId))
    : await jobs.createVersion(owner, planId, definition);
  const description = await jobSdkDescription(
    sql,
    workspaceId,
    version,
    new ExtensionCatalog().runtime,
    { agent: options.model ?? false, model: false },
  );
  const checked = await checkJobPlan(planSource, description, AbortSignal.timeout(20_000));
  await jobs.recordValidation(workspaceId, planId, version.id, {
    status: 'valid',
    sourceDigest: version.source_digest,
    sdkVersion: version.sdk_version,
    artifact: checked.artifact ?? {
      sdkVersion: JOB_SDK_VERSION,
      sourceDigest: version.source_digest,
      sdkDigest: 'a'.repeat(64),
      compiledDigest: createHash('sha256').update(planSource).digest('hex'),
      javascript: planSource,
    },
  });
  if (options.triggerMember)
    await jobs.consentVersion(owner, planId, version.id, jobReviewDigest(version));
  if (options.shared) await world.api.approve(owner, planId, version.id, null);
  return { planId, version, checked, draft };
}

/** Starts a job of a published plan on one person. */
async function startJob(
  world: World,
  made: { planId: string; version: { id: string } },
  focusRecordId: string,
) {
  const input = { expectedVersionId: made.version.id, input: {}, focusRecordId };
  const approval = await world.api.prepare(world.owner, made.planId, input);
  const started = await world.jobs.start(
    world.owner,
    made.planId,
    { ...input, approvalProof: approval.approvalProof },
    randomUUID(),
  );
  return { approval, jobId: required(started.jobId) };
}

/** Starts a job of a new plan and claims its first run. */
async function job(world: World, focusRecordId: string, options: PlanOptions = {}) {
  const made = await plan(world, options);
  const { approval, jobId } = await startJob(world, made, focusRecordId);
  const claim = required(await world.engine.claim(world.workspaceId, jobId));
  return { ...made, approval, jobId, lease: claim.lease };
}

const place = (world: World, lease: JobLease, id: string, extra: object = {}, item = 'first') =>
  world.broker.invoke(lease, {
    kind: 'call',
    operation: JOB_CALL_OPERATION,
    intent: { scope: 'job', step: 'call', item },
    input: { object: 'person', id, goal: 'Book the first visit next week.', ...extra },
  } as JobEffectRequest);

async function wait(world: World, lease: JobLease) {
  const at = new Date(Date.now() + 86_400_000).toISOString();
  const settled = await world.engine.settle(lease, {
    ending: { kind: 'wait', next: { at, reason: 'Look again' } },
    notes: {},
    log: '',
    changed: false,
  });
  expect(settled).toMatchObject({ state: expect.stringMatching(/waiting|running/) });
}

const deliveries = (jobId: string) =>
  db.owner<{ payload: Record<string, unknown> }[]>`select payload from job_inbox
    where job_id=${jobId} and kind='call' order by seq`;

async function answer(world: World, finish: Partial<CustomerFinish> = {}) {
  const { stream } = required(world.dialer.place.mock.lastCall)[0];
  const claim = await world.conversations.claim(stream.id, stream.admission, voice.secret);
  const done = () =>
    world.conversations.finish(stream.id, claim.token, {
      outcome: 'answered',
      summary: 'They booked Tuesday at ten.',
      transcript: [{ role: 'customer', text: 'Tuesday works', at: new Date().toISOString() }],
      ...finish,
    });
  return { claim, done, id: stream.id };
}

it('uses the per-call opening and a long goal with the same published voice and tools', async () => {
  const world = await clinicWorkspace();
  const person = await world.person('Dana', dana);
  const j = await job(world, person);
  const opening = 'Hi, this is Maya from the clinic. Is Dana there?';
  const goal =
    'Wish Dana a happy birthday. ' + 'Details for this call. '.repeat(900) + 'Say goodbye.';
  expect(await place(world, j.lease, person, { opening, goal })).toMatchObject({ status: 'done' });
  const { claim, done } = await answer(world);
  expect(claim.session.opening).toEqual({ greeting: opening, outbound: true });
  expect(claim.session.instructions).toContain(opening);
  expect(claim.session.instructions).not.toContain('Hello, this is the clinic.');
  expect(claim.session.instructions).toContain(goal);
  expect(claim.session.instructions).toContain('confirm that you are speaking with that person');
  expect(claim.session.tools.map(({ name }) => name)).toEqual(['end', 'voicemail']);
  await done();
});

it('refuses oversized prompts before dialing and accepts a shorter retry', async () => {
  const world = await clinicWorkspace();
  const person = await world.person('Dana', dana);
  const j = await job(world, person);
  for (const extra of [{ opening: ' שלום!'.repeat(300) }, { goal: '🦄'.repeat(11000) }]) {
    expect(await place(world, j.lease, person, extra)).toMatchObject({
      errorCode: 'call_prompt_too_long',
    });
  }
  expect(world.dialer.place).not.toHaveBeenCalled();
  expect(await place(world, j.lease, person)).toMatchObject({ status: 'done' });
  expect(world.dialer.place).toHaveBeenCalledOnce();
});

it('places a call from a run, gives the agent its goal and person, and wakes the job once with the event', async () => {
  const world = await clinicWorkspace();
  const person = await world.person('Dana', dana);
  const twin = await world.person('Twin', dana);
  const j = await job(world, person);
  expect(j.approval.permissions).toContain(`Call people as Clinic follow-up, from ${clinic}`);
  const result = await place(world, j.lease, person);
  expect(result).toMatchObject({ status: 'done', result: { conversationId: expect.any(String) } });
  expect(world.dialer.place).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      from: clinic,
      to: dana,
      ringSeconds: 30,
      stream: expect.objectContaining({ url: 'wss://voice.example.test/twilio' }),
    }),
  );
  // The same intent reads the same action and dials nothing.
  expect(await place(world, j.lease, person)).toMatchObject({
    status: 'done',
    actionId: result.actionId,
  });
  expect(world.dialer.place).toHaveBeenCalledOnce();
  await wait(world, j.lease);

  const { claim, done, id } = await answer(world);
  expect(claim.session.opening).toEqual({
    greeting: 'Hello, this is the clinic.',
    outbound: true,
  });
  expect(claim.session.instructions).toContain('Book the first visit next week.');
  expect(claim.session.instructions).toContain('Person to ask for: "Dana"');
  expect(claim.session.instructions).toContain('confirm that you are speaking with that person');
  expect(claim.session.instructions).not.toContain('is enough to share');
  // Someone else with the same number is not in the call's scope.
  expect(claim.session.instructions).not.toContain('Twin');
  expect((await world.row(id)).scope.map((entry: { id: string }) => entry.id)).toEqual([person]);
  expect(claim.session.tools.map(({ name }) => name)).toEqual(['end', 'voicemail']);

  const [one, two] = await Promise.all([done(), done()]);
  expect(one).toEqual(two);
  expect(await deliveries(j.jobId)).toEqual([
    {
      payload: {
        conversationId: id,
        actionId: result.actionId,
        direction: 'outbound',
        outcome: 'answered',
        summary: 'They booked Tuesday at ten.',
        eventId: one.eventId,
      },
    },
  ]);
  const links =
    await db.owner`select link,record_id from event_links where event_id=${one.eventId ?? null}`;
  expect(links).toContainEqual({ link: 'participant', record_id: person });
  expect(links.some(({ record_id }) => record_id === twin)).toBe(false);
  expect(await world.row(id)).toMatchObject({ status: 'logged', settled_for_jobs: true });
  // A call and the run that placed it make one activity row. Access to the
  // patient alone does not give a reader the job's identity.
  const activity = (caller: Caller, types: ('event' | 'job')[]) =>
    withRead(world.sql, caller, (tx, schema) =>
      recordActivity(tx, schema, caller, person, { limit: 10, types }, true),
    );
  for (const types of [['event', 'job'] as const, ['job'] as const]) {
    const page = await activity(world.owner, [...types]);
    expect(page.items).toMatchObject([
      {
        kind: 'event',
        id: one.eventId,
        job: { id: j.jobId },
        event: { channel: 'voice_agent', conversation: { direction: 'outbound' } },
      },
    ]);
  }
  const reader: Caller = {
    workspaceId: world.workspaceId,
    actor: { type: 'agent', id: 'reader' },
    scopes: ['read'],
  };
  const visible = await activity(reader, ['event', 'job']);
  expect(visible.items).toMatchObject([{ kind: 'event', id: one.eventId }]);
  expect(visible.items[0]).not.toHaveProperty('job');
  expect((await activity(reader, ['job'])).items).toEqual([]);
  // The delivery is claimable now, before the wait is over.
  const next = required(await world.engine.claim(world.workspaceId, j.jobId));
  const context = await world.engine.context(next.lease);
  expect(JSON.stringify(context)).toContain('They booked Tuesday at ten.');
  const { items } = await new JobReads(world.sql).actions(world.owner, j.jobId, { limit: 10 });
  expect(items).toMatchObject([
    { operation: JOB_CALL_OPERATION, call: { outcome: 'answered', eventId: one.eventId } },
  ]);
});

it.each([
  ['no-answer', 'no_answer', 'No answer.'],
  ['busy', 'busy', 'The line was busy.'],
  ['completed', 'failed', 'The call failed.'],
] as const)(
  'settles a %s call as %s once, however often Twilio says so',
  async (status, outcome, text) => {
    const world = await clinicWorkspace();
    const person = await world.person('Dana', dana);
    const callSid = sid();
    world.dialer.place.mockResolvedValue({ callSid });
    const j = await job(world, person);
    await place(world, j.lease, person);
    expect(
      (await world.hook('status', { CallSid: callSid, CallStatus: status }, undefined, false))
        .status,
    ).toBe(403);
    // A callback naming another call changes nothing.
    expect((await world.hook('status', { CallSid: sid(), CallStatus: status })).status).toBe(204);
    expect(await deliveries(j.jobId)).toEqual([]);
    const responses = await Promise.all(
      [1, 2, 3].map(() => world.hook('status', { CallSid: callSid, CallStatus: status })),
    );
    expect(responses.map((response) => response.status)).toEqual([204, 204, 204]);
    const sent = await deliveries(j.jobId);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload).toMatchObject({
      outcome,
      eventId: expect.any(String),
      summary: `${text} The call was for: Book the first visit next week.`,
    });
    const { stream } = required(world.dialer.place.mock.lastCall)[0];
    await expect(
      world.conversations.claim(stream.id, stream.admission, voice.secret),
    ).rejects.toMatchObject({ status: 401 });
  },
);

it('hangs up on a mailbox while it rings or talks, and reports voicemail', async () => {
  const world = await clinicWorkspace();
  const callSid = sid();
  world.dialer.place.mockResolvedValue({ callSid });
  const person = await world.person('Dana', dana);
  const j = await job(world, person);
  await place(world, j.lease, person);
  const { done, claim } = await answer(world, {
    trace: [
      {
        type: 'handoff',
        id: 'work-1',
        at: '2026-12-13T09:00:00.000Z',
        state: 'completed',
        text: 'Dana is away until Sunday.',
      },
      {
        type: 'action',
        key: 'heard',
        name: 'take_message',
        at: '2026-12-13T09:00:00.000Z',
        outcome: 'done',
      },
    ],
  });
  expect(claim.session.instructions).toContain(`You called the customer at ${dana}.`);
  expect((await world.hook('detection', { CallSid: callSid, AnsweredBy: 'human' })).status).toBe(
    204,
  );
  expect(world.dialer.end).not.toHaveBeenCalled();
  // The agent wrote down what the mailbox said before anyone knew it was one.
  await db.owner`insert into customer_action_calls(workspace_id,conversation_id,key,name,input,effect,result)
    select workspace_id,id,'heard','take_message','{"message":"Dana is away until Sunday"}','create',
      '{"outcome":"done","output":{"echo":"away until Sunday"}}' from customer_conversations where direction='outbound'`;
  // Part of the greeting was already uploaded.
  const { id: call } = await world.row();
  await db.owner`insert into recordings(id,workspace_id,owner,actor,client_recording_id,source,media_type,storage_id,started_at)
    values(${call},${world.workspaceId},${`agent:${world.agentId}`},${db.owner.json({ type: 'agent', id: world.agentId })},
      ${call},'call','audio/wav','local-v1',now())`;
  await db.owner`insert into recording_parts(workspace_id,recording_id,index,bytes,sha256,storage_id,object_key)
    values(${world.workspaceId},${call},0,10,${'a'.repeat(64)},'local-v1','mailbox-part')`;
  await world.hook('detection', { CallSid: callSid, AnsweredBy: 'machine_start' });
  expect(await db.owner`select status from recordings where id=${call}`).toEqual([
    { status: 'discarded' },
  ]);
  expect(await db.owner`select 1 from recording_parts`).toEqual([]);
  expect(
    await db.owner`select object_key from file_deletions where workspace_id=${world.workspaceId}`,
  ).toEqual([{ object_key: 'mailbox-part' }]);
  expect(world.dialer.end).toHaveBeenCalledExactlyOnceWith(callSid);
  // The line may still be open, and nothing it asks for now is done.
  const { stream } = required(world.dialer.place.mock.lastCall)[0];
  expect(
    await new CustomerActions(world.conversations).run(stream.id, claim.token, 'end', 'late', {}),
  ).toEqual({ outcome: 'refused', reason: 'The call is ending' });
  expect((await world.row()).brief).not.toEqual(null);
  // What the runtime makes of the greeting it heard does not matter.
  await done();
  const { brief, finish } = await world.row();
  expect(brief).toBeNull();
  expect(finish).toMatchObject({ outcome: 'voicemail', transcript: [] });
  expect(finish.trace).toEqual([
    expect.objectContaining({ type: 'handoff', id: 'work-1', state: 'completed', text: '' }),
    expect.objectContaining({ type: 'action', key: 'heard', outcome: 'done' }),
  ]);
  expect(await db.owner`select input,result from customer_action_calls`).toEqual([
    { input: {}, result: { outcome: 'done' } },
  ]);
  const stored = await db.owner`select to_jsonb(c)::text as row from customer_conversations c
    union all select to_jsonb(a)::text from customer_action_calls a
    union all select to_jsonb(r)::text from records r`;
  expect(stored.filter(({ row }) => row.includes('away'))).toEqual([]);
  const [sent] = await deliveries(j.jobId);
  expect(sent?.payload).toMatchObject({ outcome: 'voicemail' });
  expect(sent?.payload.summary).toContain('A mailbox answered.');
  const bodies = await db.owner`select 1 from event_bodies`;
  expect(bodies).toEqual([]);
});

it.each(['the call ends', 'the tool answers'] as const)(
  'keeps nothing a slow tool returned to a mailbox when %s first',
  async (first) => {
    const text = (name: string): InputSchema => ({
      type: 'object',
      additionalProperties: false,
      properties: { [name]: { type: 'string', maxLength: 200 } },
      required: [name],
    });
    const manifest = extensionFixture({
      scopes: ['read', 'write'],
      functions: [
        {
          universalId: randomUUID(),
          name: 'take_note',
          description: 'Note what the person said.',
          handlerDigest: 'b'.repeat(64),
          trigger: {
            kind: 'tool',
            title: 'Take a note',
            connection: 'workspace',
            effect: 'write',
            outputSchema: text('noted'),
          },
          timeoutSeconds: 30,
          inputSchema: text('said'),
        },
      ],
    });
    const catalog = new ExtensionCatalog([
      { manifest, actorCeiling: 'integration', runtimeEnabled: true },
    ]);
    const world = await clinicWorkspace({ catalog: catalog.runtime });
    await db.owner`insert into extension_installations(id,workspace_id,registration_id,version,
      release_digest,state,connection_health,granted_actor,granted_scopes,granted_uses,created_by)
      values(${randomUUID()},${world.workspaceId},${manifest.universalId},${manifest.version},
      ${required(catalog.list()[0]).digest},'active','ok','integration',${db.owner.json(['read', 'write'])},
      ${db.owner.json([])},${db.owner.json(world.owner.actor)})`;
    world.agentId = await world.publish(
      voiceAgentDefinition.parse({
        ...world.definition,
        actions: [
          ...world.definition.actions,
          {
            kind: 'tool',
            name: 'note',
            description: 'Note what the person said',
            channels: ['voice'],
            tool: 'take_note',
            inputs: { said: { source: 'caller', argument: 'said', type: 'string' } },
            outputs: ['noted'],
            example: { noted: 'Example' },
          },
        ],
      }),
    );
    const callSid = sid();
    world.dialer.place.mockResolvedValue({ callSid });
    const person = await world.person('Dana', dana);
    const j = await job(world, person);
    await place(world, j.lease, person);
    const { done, claim, id } = await answer(world);
    const heard = 'Dana is away until Sunday';
    // Admitted just before Twilio says that a mailbox answered.
    const acting = new CustomerActions(world.conversations).run(id, claim.token, 'note', 'heard', {
      said: heard,
    });
    const tools = () =>
      db.owner`select 1 from extension_jobs where workspace_id=${world.workspaceId}`;
    await vi.waitFor(async () => expect(await tools()).toHaveLength(1), { timeout: 10_000 });
    await world.hook('detection', { CallSid: callSid, AnsweredBy: 'machine_start' });
    const toolAnswers = () => db.owner`update extension_jobs set status='succeeded',
      output=${db.owner.json({ noted: heard })} where workspace_id=${world.workspaceId}`;

    let ending: ReturnType<typeof done>;
    if (first === 'the call ends') {
      // The end has cleared the action and waits to log its event. The tool's result lines up behind it.
      const events = await holdLock(db, (tx) => tx`lock table event_records in exclusive mode`);
      ending = done();
      await lockWaiters(db, 1);
      await toolAnswers();
      await lockWaiters(db, 2);
      await events.release();
    } else {
      // The tool's result is first in line for the action, and the end is behind it.
      const action = await holdLock(
        db,
        (tx) => tx`select 1 from customer_action_calls where conversation_id=${id} for update`,
      );
      await lockWaiters(db, 1);
      await toolAnswers();
      ending = done();
      await lockWaiters(db, 2);
      await action.release();
    }
    const [result, ended] = await Promise.all([acting, ending]);
    expect(ended.outcome).toBe('voicemail');
    // What the runtime was told shows which of the two was first.
    expect(result).toEqual(
      first === 'the call ends'
        ? { outcome: 'unknown' }
        : { outcome: 'done', output: { noted: heard } },
    );
    expect(await db.owner`select input,result from customer_action_calls`).toEqual([
      { input: {}, result: { outcome: first === 'the call ends' ? 'unknown' : 'done' } },
    ]);
    const { actions } = await readCustomerConversation(
      world.conversations.agents.sql,
      { workspaceId: world.workspaceId, actor: world.owner.actor, scopes: ['read'] },
      id,
    );
    expect(actions).toMatchObject([{ input: {}, result: { outcome: 'done' } }]);
  },
);

it('never dials again after a lost answer, and settles the action from the first callback', async () => {
  const world = await clinicWorkspace();
  world.dialer.place.mockRejectedValueOnce(new Error('socket hang up'));
  const person = await world.person('Dana', dana);
  const j = await job(world, person);
  expect(await place(world, j.lease, person)).toMatchObject({ status: 'unknown' });
  expect(await place(world, j.lease, person)).toMatchObject({ status: 'unknown' });
  expect(world.dialer.place).toHaveBeenCalledOnce();
  const callSid = sid();
  await world.hook('status', { CallSid: callSid, CallStatus: 'no-answer' });
  expect(await place(world, j.lease, person)).toMatchObject({ status: 'done' });
  expect(await world.row()).toMatchObject({ provider_call_sid: callSid, outcome: 'no_answer' });
  expect(await deliveries(j.jobId)).toHaveLength(1);
});

it('leaves a call nothing ever confirmed Unknown, but still tells the job', async () => {
  const world = await clinicWorkspace();
  world.dialer.place.mockRejectedValueOnce(new Error('socket hang up'));
  const person = await world.person('Dana', dana);
  const j = await job(world, person);
  await place(world, j.lease, person);
  await db.owner`update customer_conversations set admission_expires_at=now()-interval '1 second'`;
  await Promise.all([sweepVoiceAgents(world.sql), sweepVoiceAgents(world.sql)]);
  expect(await place(world, j.lease, person)).toMatchObject({ status: 'unknown' });
  const sent = await deliveries(j.jobId);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.payload).toMatchObject({ outcome: 'failed' });
});

it('fails a call Twilio refuses, with no event and no delivery', async () => {
  const world = await clinicWorkspace();
  world.dialer.place.mockRejectedValueOnce(new CustomerSendRefused('no', false, 21215));
  const person = await world.person('Dana', dana);
  const j = await job(world, person);
  expect(await place(world, j.lease, person)).toMatchObject({
    status: 'failed',
    errorCode: 'twilio_21215',
  });
  expect(await world.row()).toMatchObject({ status: 'ended', event_id: null });
  expect(await deliveries(j.jobId)).toEqual([]);
});

it('allows one call to a person at a time across jobs, and another only an hour after no answer', async () => {
  const world = await clinicWorkspace();
  const callSid = sid();
  world.dialer.place.mockResolvedValueOnce({ callSid });
  const person = await world.person('Dana', dana);
  const first = await job(world, person);
  const second = await job(world, person);
  const both = await Promise.all([
    place(world, first.lease, person),
    place(world, second.lease, person),
  ]);
  expect(both.map(({ status }) => status).sort()).toEqual(['done', 'failed']);
  expect(both.find(({ status }) => status === 'failed')).toMatchObject({
    errorCode: 'call_too_soon',
  });
  expect(world.dialer.place).toHaveBeenCalledOnce();
  const loser = both[0]?.status === 'failed' ? first : second;
  const [charged] = await db.owner`select send_count from jobs where id=${loser.jobId}`;
  expect(charged).toEqual({ send_count: 0 });
  await world.hook('status', { CallSid: callSid, CallStatus: 'no-answer' });
  expect(await place(world, loser.lease, person)).toMatchObject({ errorCode: 'call_too_soon' });
  await db.owner`update customer_conversations set ended_at=ended_at-interval '61 minutes',
    created_at=created_at-interval '61 minutes'`;
  // The refused intent was never used up, so it may ask again.
  expect(await place(world, loser.lease, person)).toMatchObject({ status: 'done' });
});

it('keeps one place and part of the day for people calling in', async () => {
  const world = await clinicWorkspace({
    limits: { simultaneousCalls: 3, callMinutes: 120, deploymentCallMinutes: 1200 },
  });
  const people = await Promise.all(
    ['+12025550101', '+12025550102', '+12025550103'].map((number) => world.person('P', number)),
  );
  const started = await Promise.all(people.map(async (id) => ({ id, j: await job(world, id) })));
  const results = await Promise.all(started.map(({ id, j }) => place(world, j.lease, id)));
  expect(results.map(({ status }) => status).sort()).toEqual(['done', 'done', 'failed']);
  expect(results.find(({ status }) => status === 'failed')).toMatchObject({
    errorCode: 'calls_busy',
  });
  await expect(
    world.conversations.admitPublished(world.workspaceId, world.agentId, 'voice', '+12025550109'),
  ).resolves.toMatchObject({ id: expect.any(String) });
});

it('refuses an agent that cannot call, a removed number and a record with no single phone', async () => {
  const world = await clinicWorkspace();
  const two = await world.person('Two', '+12025550111', '+12025550112');
  const none = (await createRecord(world.sql, world.owner, 'person', { name: { first: 'None' } }))
    .id;
  const j = await job(world, two);
  expect(await place(world, j.lease, two)).toMatchObject({ errorCode: 'call_number_ambiguous' });
  expect(await place(world, j.lease, none)).toMatchObject({ errorCode: 'call_no_number' });
  expect(await place(world, j.lease, two, { number: '+12025550199' })).toMatchObject({
    errorCode: 'call_no_number',
  });
  await db.owner`update voice_agents set pause_reason='manual'`;
  expect(await place(world, j.lease, two, { number: '+12025550112' })).toMatchObject({
    errorCode: 'call_agent_unavailable',
  });
  await db.owner`update voice_agents set pause_reason=null`;
  await db.owner`update customer_numbers set unassigned_at=now()`;
  expect(await place(world, j.lease, two, { number: '+12025550112' })).toMatchObject({
    errorCode: 'call_number_unavailable',
  });
  await db.owner`update customer_numbers set unassigned_at=null`;
  expect(world.dialer.place).not.toHaveBeenCalled();
  expect(await place(world, j.lease, two, { number: '+12025550112' })).toMatchObject({
    status: 'done',
  });
  expect(world.dialer.place.mock.lastCall?.[0].to).toBe('+12025550112');
});

it('refuses a plan without the grant, and a record the plan may not read', async () => {
  const world = await clinicWorkspace();
  const person = await world.person('Dana', dana);
  const without = await job(world, person, { calls: false, intentSteps: {} });
  await expect(place(world, without.lease, person)).rejects.toMatchObject({ status: 403 });
  const blind = await job(world, person, { records: false });
  await expect(place(world, blind.lease, person)).rejects.toMatchObject({ status: 403 });
  expect(world.dialer.place).not.toHaveBeenCalled();
});

it('checks the plan: an agent that may call, a real number, and one intent per job', async () => {
  const world = await clinicWorkspace();
  await expect(
    plan(world, { intentSteps: { call: { scope: 'batch', operation: JOB_CALL_OPERATION } } }),
  ).rejects.toMatchObject({ message: expect.stringContaining('must use job scope') });
  await expect(plan({ ...world, numberId: randomUUID() })).rejects.toMatchObject({
    message: expect.stringContaining('phone number'),
  });
  const { outboundGreeting: _, ...inboundOnly } = world.definition.voice;
  const quiet = await world.publish({
    ...world.definition,
    name: 'Front desk',
    voice: inboundOnly,
  });
  await expect(plan({ ...world, agentId: quiet })).rejects.toMatchObject({
    message: expect.stringContaining('outbound greeting'),
  });
  const capabilities = (calls: boolean) =>
    jobCapabilities(world.sql, world.owner, {
      catalog: new ExtensionCatalog().runtime,
      model: false,
      agent: false,
      calls,
    });
  expect((await capabilities(true)).calls).toEqual({
    agents: [
      { agentId: world.agentId, name: 'Clinic follow-up', voiceVersionId: expect.any(String) },
    ],
    numbers: [{ numberId: world.numberId, number: clinic, answeredBy: 'Clinic follow-up' }],
  });
  expect((await capabilities(false)).calls).toBeNull();
});

it('types retainer.calls.place only for a plan with the grant', async () => {
  const world = await clinicWorkspace();
  const calling = (scope: string) => `
    export async function main({ retainer }: JobContext): Promise<JobReport> {
      await retainer.calls.place({ scope: '${scope}', step: 'call', item: 'first' }, { object: 'person', id: 'x', goal: 'Book' });
      return { ending: { kind: 'finish', outcome: 'Done' }, notes: {}, log: '', changed: false };
    }`;
  const granted = await plan(world, { source: calling('job') });
  expect(granted.checked.artifact, JSON.stringify(granted.checked)).toBeDefined();
  expect((await plan(world, { source: calling('batch') })).checked.artifact).toBeUndefined();
  expect(
    (await plan(world, { source: calling('job'), calls: false, intentSteps: {} })).checked.artifact,
  ).toBeUndefined();
});

it('wakes the live job when the person calls back, and leaves a finished one alone', async () => {
  const world = await clinicWorkspace();
  const callSid = sid();
  world.dialer.place.mockResolvedValue({ callSid });
  const person = await world.person('Dana', dana);
  const j = await job(world, person);
  await place(world, j.lease, person);
  await world.hook('status', { CallSid: callSid, CallStatus: 'no-answer' });
  await wait(world, j.lease);
  const [line] = await db.owner`select id from voice_agent_lines`;
  const inbound = async (from: string) => {
    const open = await world.conversations.admitPublished(
      world.workspaceId,
      world.agentId,
      'voice',
      from,
    );
    await db.owner`update customer_conversations set line_id=${line?.id} where id=${open.id}`;
    const claim = await world.conversations.claim(open.id, open.admission, voice.secret);
    await world.conversations.finish(open.id, claim.token, {
      outcome: 'answered',
      summary: 'They called back to book.',
      transcript: [],
    });
    return open.id;
  };
  await inbound('+12025550198');
  expect(await deliveries(j.jobId)).toHaveLength(1);
  const id = await inbound(dana);
  const [, back] = await deliveries(j.jobId);
  expect(back?.payload).toMatchObject({
    conversationId: id,
    actionId: null,
    direction: 'inbound',
    outcome: 'answered',
    summary: 'They called back to book.',
  });
  await world.api.stop(world.owner, j.jobId);
  await inbound(dana);
  expect(await deliveries(j.jobId)).toHaveLength(2);
});

async function receptionistFollowUp(world: World) {
  const caps = await jobCapabilities(world.sql, world.owner, {
    catalog: new ExtensionCatalog().runtime,
    model: false,
    agent: false,
    inboundCalls: true,
  });
  const { name: _name, number: _number, ...line } = required(caps.inboundCalls?.[0]);
  const made = await plan(world, {
    shared: true,
    calls: false,
    triggerMember: true,
    intentSteps: {},
    source:
      'export async function main() { return { ending: { kind: "finish", outcome: "Reviewed booking" }, notes: {}, log: "", changed: false }; }',
  });
  const input = {
    expectedVersionId: made.version.id,
    source: { kind: 'inbound_call', ...line },
    mode: 'start',
    keyMode: 'record',
  } satisfies JobTriggerInput;
  const enable = () => world.jobs.createTrigger(world.owner, made.planId, input);
  return { ...made, input, enable };
}

async function inboundCall(world: World, from = dana) {
  const open = required(
    await world.conversations.admitPhone({ to: clinic, from, callSid: sid(), key: 'fixture' }),
  );
  if (!('admission' in open) || !open.admission) throw new Error('the test phone did not answer');
  const claim = await world.conversations.claim(open.id, open.admission, voice.secret);
  return {
    id: open.id,
    claim,
    finish: (outcome: CustomerFinish['outcome'] = 'answered') =>
      world.conversations.finish(open.id, claim.token, {
        outcome,
        summary: 'Please book a visit.',
        transcript: [],
      }),
  };
}

it('captures each answered call once and only delivers to the original customer', async () => {
  const world = await clinicWorkspace();
  const contact = await world.person('Dana', dana);
  const about = await world.person('About', '+12025550124');
  const survivor = await world.person('Dana survivor', '+12025550126');
  const early = await inboundCall(world);
  const followUp = await receptionistFollowUp(world);
  const trigger = required(await followUp.enable());
  await early.finish();
  const ambiguous = await inboundCall(world, '+12025550190');
  await ambiguous.finish();
  const first = await inboundCall(world);
  const a = required((await first.finish()).eventId);
  await db.owner`insert into event_links(workspace_id,event_id,position,record_id,link)
    values(${world.workspaceId},${a},1,${about},'about')`;
  const second = await inboundCall(world);
  const b = required((await second.finish()).eventId);
  const sources = new JobSources(world.sql);
  const run = () => sources.process(world.workspaceId);
  expect(await db.owner`select workspace_id from retainer_jobs_due(null,500)`).toContainEqual({
    workspace_id: world.workspaceId,
  });
  await Promise.all([run(), run()]);
  await mergeRecord(world.sql, world.owner, survivor, { recordId: contact });
  await Promise.all([run(), run()]);
  const [live] = await db.owner<{ id: string; focus_record_id: string }[]>`select id,focus_record_id
    from jobs where plan_id=${followUp.planId}`;
  expect(live).toMatchObject({ focus_record_id: survivor });
  const inbox = () =>
    db.owner`select kind,payload from job_inbox where job_id=${required(live).id} order by seq`;
  expect(await inbox()).toMatchObject([
    { kind: 'start', payload: { eventId: a } },
    { kind: 'event', payload: { recordId: b } },
  ]);
  await db.owner`update job_plans p set feed_position=t.after_position from job_triggers t
    where p.id=${followUp.planId} and t.id=${trigger.id}`;
  await Promise.all([run(), run()]);
  expect(await inbox()).toHaveLength(2);
  expect(
    await db.owner`select ignored_reason from job_delivery_receipts
    where plan_id=${followUp.planId} and disposition='ignored' order by ignored_reason`,
  ).toEqual([
    { ignored_reason: 'call_before_enablement' },
    { ignored_reason: 'customer_unresolved' },
  ]);
  const result = await listAutomations(
    world.sql,
    world.owner,
    { jobs: true, calling: true, phone: true, chat: true },
    { filter: 'all', limit: 30 },
  );
  expect(result.items).toMatchObject([
    {
      ref: { kind: 'voice_agent', id: world.agentId },
      followUps: [{ planId: followUp.planId, state: 'active', line: clinic }],
    },
  ]);
  const byVoice = await listAutomations(
    world.sql,
    world.owner,
    { jobs: true, calling: true, phone: true, chat: true },
    { filter: 'all', limit: 30 },
    world.agentId,
  );
  expect(byVoice.items).toMatchObject([{ ref: { kind: 'plan', id: followUp.planId } }]);
  expect(world.dialer.place).not.toHaveBeenCalled();
});

async function stageFollowUpEdit(
  world: World,
  followUp: Awaited<ReturnType<typeof receptionistFollowUp>>,
  routing?: JobEditRouting,
) {
  const current = await world.jobs.authoringPlan(world.owner, 'rest', followUp.planId);
  const draft = await world.api.prepareDraft(world.owner, {
    kind: 'shared',
    target: { planId: followUp.planId, expectedActiveVersionId: current.activeVersionId },
    version: {
      ...current.definition,
      goal: 'Review booking tomorrow at 14:00.',
      source:
        "export async function main(): Promise<JobReport> { return { ending: { kind: 'finish', outcome: 'Checked later' }, notes: {}, log: '', changed: false }; }",
    },
    ...(routing && { routing }),
  });
  const candidate = required(await world.jobs.claimValidation(world.workspaceId));
  expect(candidate.id).toBe(draft.versionId);
  const description = await jobSdkDescription(
    world.sql,
    world.workspaceId,
    candidate,
    new ExtensionCatalog().runtime,
    { agent: false, model: false },
  );
  const checked = await checkJobPlan(candidate.source, description, AbortSignal.timeout(20_000));
  if (!checked.artifact) throw new Error(JSON.stringify(checked.problems));
  await world.jobs.recordValidation(world.workspaceId, followUp.planId, candidate.id, {
    status: 'valid',
    sourceDigest: candidate.source_digest,
    sdkVersion: candidate.sdk_version,
    artifact: required(checked.artifact),
  });
  await world.jobs.consentVersion(
    world.owner,
    followUp.planId,
    candidate.id,
    jobReviewDigest(candidate),
  );
  return draft;
}

it('preserves inbound routing and the original cutoff across a queued, spanning and late call during an edit', async () => {
  const world = await clinicWorkspace();
  await world.person('Dana', dana);
  const other = '+12025550125';
  await world.person('Other', other);
  const followUp = await receptionistFollowUp(world);
  const trigger = required(await followUp.enable());
  const [cutoff] =
    await db.owner`select created_at,after_position from job_triggers where id=${trigger.id}`;
  const sources = new JobSources(world.sql);
  const run = () => sources.process(world.workspaceId);
  const captured = required((await (await inboundCall(world)).finish()).eventId);
  await run();
  expect(
    await db.owner`select id from job_trigger_occurrences where routed_at is null`,
  ).toHaveLength(1);
  const spanning = await inboundCall(world, other);
  const edited = await stageFollowUpEdit(world, followUp);
  const [before] = await db.owner`select feed_position from job_plans where id=${followUp.planId}`;
  const [approved, retry] = await Promise.all([
    world.jobs.approveDraft(world.owner, edited.draftId),
    world.jobs.approveDraft(world.owner, edited.draftId),
  ]);
  expect(approved.id).toBe(retry.id);
  expect(await db.owner`select feed_position from job_plans where id=${followUp.planId}`).toEqual([
    before,
  ]);
  const late = required((await spanning.finish()).eventId);
  const after = required((await (await inboundCall(world)).finish()).eventId);
  await Promise.all([run(), run()]);
  await Promise.all([run(), run()]);
  expect(
    await db.owner`select id,status,blocked_code,created_at,after_position from job_triggers where plan_id=${followUp.planId}`,
  ).toEqual([{ ...cutoff, id: trigger.id, status: 'enabled', blocked_code: null }]);
  expect(await db.owner`select version_id from jobs where plan_id=${followUp.planId}`).toEqual([
    { version_id: approved.id },
    { version_id: approved.id },
  ]);
  const inbox = await db.owner<
    { event_id: string }[]
  >`select coalesce(payload->>'eventId',payload->>'recordId') as event_id
    from job_inbox where kind in ('start','event')`;
  expect(inbox.map((row) => row.event_id).sort()).toEqual([captured, late, after].sort());
  expect(world.dialer.place).not.toHaveBeenCalled();
});

it('holds a replacement inactive until activation and retires the blocked old rule in the switch', async () => {
  const world = await clinicWorkspace();
  const followUp = await receptionistFollowUp(world);
  const original = required(await followUp.enable());
  const other = '+12025550139';
  await assignCustomerNumber(db.owner, {
    number: other,
    providerId: `PN${'d'.repeat(32)}`,
    workspace: world.workspaceId,
    confirmWorkspace: world.workspaceId,
    agent: world.agentId,
  });
  const [line] = await db.owner<
    { id: string }[]
  >`select l.id from voice_agent_lines l join customer_numbers n
    on n.workspace_id=l.workspace_id and n.id=l.number_id where n.number=${other}`;
  const nextRule = {
    ...followUp.input,
    source: { ...followUp.input.source, lineId: required(line).id },
  };
  const { expectedVersionId: _, ...input } = nextRule;
  await db.owner`update job_triggers set status='blocked',blocked_code='plan_changed' where id=${original.id}`;
  const edit = await stageFollowUpEdit(world, followUp, {
    kind: 'replace',
    triggers: [input],
    pending: 'drain',
  });
  await world.jobs.approveDraft(world.owner, edit.draftId);
  expect(
    await db.owner`select active_version_id from job_plans where id=${followUp.planId}`,
  ).toEqual([{ active_version_id: followUp.version.id }]);
  expect(await db.owner`select status from job_triggers where plan_id=${followUp.planId}`).toEqual([
    { status: 'blocked' },
  ]);
  const [a, b] = await Promise.all([
    world.jobs.activateDraftTrigger(world.owner, edit.draftId, 0),
    world.jobs.activateDraftTrigger(world.owner, edit.draftId, 0),
  ]);
  expect(a).toEqual(b);
  expect(
    await db.owner`select active_version_id from job_plans where id=${followUp.planId}`,
  ).toEqual([{ active_version_id: edit.versionId }]);
  expect(
    await db.owner`select id,status,blocked_code from job_triggers where plan_id=${followUp.planId} order by created_at`,
  ).toEqual([
    { id: original.id, status: 'disabled', blocked_code: null },
    { id: a.triggerId, status: 'enabled', blocked_code: null },
  ]);
  await world.jobs.disableTrigger(world.owner, followUp.planId, a.triggerId);
  expect(await world.jobs.activateDraftTrigger(world.owner, edit.draftId, 0)).toEqual(a);
  expect(
    await db.owner`select id from job_triggers where plan_id=${followUp.planId} and status='enabled'`,
  ).toEqual([]);
});

it('drains eligible calls that were admitted before a routing replacement', async () => {
  const world = await clinicWorkspace();
  await world.person('Fixture caller', dana);
  const followUp = await receptionistFollowUp(world);
  const original = required(await followUp.enable());
  const { expectedVersionId: _, ...rule } = followUp.input;
  const open = await inboundCall(world);
  const edit = await stageFollowUpEdit(world, followUp, {
    kind: 'replace',
    triggers: [rule],
    pending: 'drain',
  });
  await world.jobs.approveDraft(world.owner, edit.draftId);
  const activate = () => world.jobs.activateDraftTrigger(world.owner, edit.draftId, 0);
  await expect(activate()).rejects.toMatchObject({
    code: 'job_routing_work_pending',
    details: { lateCalls: 1 },
  });
  expect(await db.owner`select status from job_triggers where id=${original.id}`).toEqual([
    { status: 'enabled' },
  ]);
  await open.finish();
  await expect(activate()).rejects.toMatchObject({ code: 'job_routing_work_pending' });
  const sources = new JobSources(world.sql);
  await sources.process(world.workspaceId);
  await sources.process(world.workspaceId);
  await activate();
  expect(await db.owner`select version_id from jobs where plan_id=${followUp.planId}`).toEqual([
    { version_id: followUp.version.id },
  ]);
});

it('holds call follow-up while paused and rechecks the participant and enabled rule before dispatch', async () => {
  const world = await clinicWorkspace();
  await world.person('Dana', dana);
  const followUp = await receptionistFollowUp(world);
  const trigger = required(await followUp.enable());
  await world.jobs.pause(world.owner, followUp.planId, followUp.version.id, true);
  const first = await inboundCall(world);
  const a = required((await first.finish()).eventId);
  const second = await inboundCall(world);
  await second.finish();
  const sources = new JobSources(world.sql);
  const run = () => sources.process(world.workspaceId);
  await Promise.all([run(), run()]);
  expect(await db.owner`select id from jobs`).toEqual([]);
  expect(
    await db.owner`select id from job_trigger_occurrences where routed_at is null`,
  ).toHaveLength(2);
  expect((await new JobReads(world.sql).plan(world.owner, followUp.planId)).heldInboundCalls).toBe(
    2,
  );
  await db.owner`update event_links set id=gen_random_uuid() where event_id=${a} and role='customer'`;
  await world.jobs.pause(world.owner, followUp.planId, followUp.version.id, false);
  await Promise.all([
    run(),
    run(),
    world.jobs.disableTrigger(world.owner, followUp.planId, trigger.id),
  ]);
  await run();
  const [disabled] = await db.owner`select status from job_triggers where id=${trigger.id}`;
  expect(disabled?.status).toBe('disabled');
  expect(await db.owner`select payload from job_inbox where payload->>'eventId'=${a}`).toEqual([]);
  expect(
    (await db.owner`select id from jobs where plan_id=${followUp.planId}`).length,
  ).toBeLessThanOrEqual(1);
  const stale = await db.owner<
    { ignored_reason: string }[]
  >`select ignored_reason from job_delivery_receipts
    where source_scope='job_trigger_occurrences' and disposition='ignored'`;
  expect(stale.map(({ ignored_reason }) => ignored_reason)).toEqual(
    expect.arrayContaining([expect.stringMatching(/^(customer_unresolved|trigger_inactive)$/)]),
  );
  expect(world.dialer.place).not.toHaveBeenCalled();
});

it('gives a callback to its live originating job even when another voice answers the line', async () => {
  const world = await clinicWorkspace();
  const contact = await world.person('Dana', dana);
  const caller = await world.publish({ ...world.definition, name: 'Appointment reminders' });
  const followUp = await receptionistFollowUp(world);
  await followUp.enable();
  const { objectTypeId, focus } = followUp.input.source;
  const generic = await plan(world, {
    shared: true,
    calls: false,
    triggerMember: true,
    intentSteps: {},
  });
  await world.jobs.createTrigger(world.owner, generic.planId, {
    expectedVersionId: generic.version.id,
    mode: 'start',
    keyMode: 'record',
    source: { kind: 'record_event', objectTypeId, focus },
  });
  const callSid = sid();
  world.dialer.place.mockResolvedValue({ callSid });
  const originating = await job({ ...world, agentId: caller }, contact);
  await place(world, originating.lease, contact);
  await world.hook('status', { CallSid: callSid, CallStatus: 'no-answer' });
  await wait(world, originating.lease);
  const callback = await inboundCall(world);
  await callback.finish();
  const sources = new JobSources(world.sql);
  await sources.process(world.workspaceId);
  await sources.process(world.workspaceId);
  expect(
    await db.owner`select agent_id,settled_for_jobs from customer_conversations where id=${callback.id}`,
  ).toEqual([{ agent_id: world.agentId, settled_for_jobs: true }]);
  expect(await deliveries(originating.jobId)).toMatchObject([
    { payload: { direction: 'outbound' } },
    { payload: { direction: 'inbound', conversationId: callback.id } },
  ]);
  expect(
    await db.owner`select id from jobs where plan_id in (${followUp.planId},${generic.planId})`,
  ).toEqual([]);
  expect(world.dialer.place).toHaveBeenCalledTimes(1);
});

it('leaves a callback to the voice that answers it when an agent had called', async () => {
  const world = await clinicWorkspace();
  const contact = await world.person('Dana', dana);
  const followUp = await receptionistFollowUp(world);
  await followUp.enable();
  const callSid = sid();
  world.dialer.place.mockResolvedValue({ callSid });
  const j = await job(world, contact);
  await place(world, j.lease, contact);
  await world.hook('status', { CallSid: callSid, CallStatus: 'no-answer' });
  await wait(world, j.lease);
  // An agent's calls are rows of the same table, with no voice agent.
  await db.owner`update customer_conversations set agent_id=null,version_id=null
    where job_id=${j.jobId}`;
  const callback = await inboundCall(world);
  await callback.finish();
  await new JobSources(world.sql).process(world.workspaceId);
  expect(await deliveries(j.jobId)).toMatchObject([{ payload: { direction: 'outbound' } }]);
  expect(
    await db.owner`select id from job_trigger_occurrences where trigger_id in
      (select id from job_triggers where plan_id=${followUp.planId})`,
  ).toHaveLength(1);
});

it('closes a job at its last run though its call ended before the run did', async () => {
  const world = await clinicWorkspace();
  const contact = await world.person('Dana', dana);
  const callSid = sid();
  world.dialer.place.mockResolvedValue({ callSid });
  const j = await job(world, contact, { maxRuns: 1 });
  await place(world, j.lease, contact);
  await world.hook('status', { CallSid: callSid, CallStatus: 'busy' });
  expect(await deliveries(j.jobId)).toHaveLength(1);
  expect(
    await world.engine.settle(j.lease, {
      ending: { kind: 'finish', outcome: 'Called' },
      notes: {},
      log: '',
      changed: false,
    }),
  ).toMatchObject({ state: 'expired' });
  expect(await world.engine.claim(world.workspaceId, j.jobId)).toBeNull();
});

it('keeps call follow-up disabled for missed, web and text conversations', async () => {
  const world = await clinicWorkspace({
    text: { secret: 'fake-text-secret', model: { provider: 'fake', model: 'text' } },
  });
  await world.person('Dana', dana);
  const followUp = await receptionistFollowUp(world);
  await followUp.enable();
  await world.agents.pause(world.owner, world.agentId, true);
  expect(
    await world.conversations.admitPhone({
      to: clinic,
      from: dana,
      callSid: sid(),
      key: 'fixture',
    }),
  ).toBeNull();
  await world.agents.pause(world.owner, world.agentId, false);
  for (const channel of ['text', 'voice'] as const) {
    const open = await world.conversations.admitPublished(
      world.workspaceId,
      world.agentId,
      channel,
      dana,
      channel === 'text' ? followUp.input.source.lineId : undefined,
    );
    const claim = await world.conversations.claim(
      open.id,
      open.admission,
      channel === 'text' ? 'fake-text-secret' : voice.secret,
    );
    await world.conversations.finish(open.id, claim.token, {
      outcome: 'answered',
      summary: 'Excluded',
      transcript: [],
    });
  }
  const sources = new JobSources(world.sql);
  await sources.process(world.workspaceId);
  await sources.process(world.workspaceId);
  expect(await db.owner`select id from job_trigger_occurrences`).toEqual([]);
  expect(await db.owner`select id from jobs`).toEqual([]);
  expect(world.dialer.place).not.toHaveBeenCalled();
});

it('admits an incoming call while Jobs settings wait and recovers a missed event later', async () => {
  const world = await clinicWorkspace({ limits: { simultaneousCalls: 1 } });
  const shared = await holdLock(db, (tx) => lockJobConfiguration(tx, world.workspaceId));
  const exclusive = holdLock(db, (tx) => lockJobConfiguration(tx, world.workspaceId, true));
  const call = (from: string) =>
    world.conversations.admitPhone({ to: clinic, from, callSid: sid(), key: 'fixture' });
  try {
    await lockWaiters(db, 1);
    expect(await call(dana)).toMatchObject({ admission: expect.any(String) });
    expect(await call('+12025550124')).toBeNull();
    expect(
      await db.owner`select status,event_id from customer_conversations where outcome='missed'`,
    ).toEqual([{ status: 'ended', event_id: null }]);
  } finally {
    await shared.release();
    await (await exclusive).release();
  }
  await sweepVoiceAgents(world.sql);
  expect(
    await db.owner`select status,event_id from customer_conversations where outcome='missed'`,
  ).toEqual([{ status: 'logged', event_id: expect.any(String) }]);
});

async function republishAnsweringVoice(world: World) {
  const { agent } = await world.agents.read(world.owner, world.agentId);
  const proposal = await inWorkspace(world.sql, world.workspaceId, (tx) =>
    world.agents.propose(
      tx,
      world.owner,
      {
        ...world.definition,
        voice: { ...world.definition.voice, greeting: 'Reception updated.' },
      },
      { id: world.agentId, expectedVersionId: agent.active_version_id },
    ),
  );
  return world.agents.publish(world.owner, world.agentId, proposal.updatedAt);
}

it('requires a fresh voice review before an outbound start or bulk confirmation', async () => {
  const world = await clinicWorkspace();
  const contact = await world.person('Dana', dana);
  const one = await plan(
    world,
    {},
    {
      focusRecordId: contact,
      startAt: { at: new Date(Date.now() + 86_400_000).toISOString(), timeZone: 'UTC' },
    },
  );
  const start = required(
    (await world.api.reviewDraft(world.owner, required(one.draft).draftId)).start,
  );
  const approved = await world.api.prepare(world.owner, one.planId, start.input);
  const schedule = await plan(world, { shared: true, triggerMember: true });
  const manual = await plan(world, {
    shared: true,
    recordAction: { objectTypeId: world.personObject, label: 'Call the customer' },
  });
  const batch = { expectedVersionId: manual.version.id, recordIds: [contact], input: {} };
  const bulk = await world.jobs.prepareBulkStart(world.owner, manual.planId, batch);
  await republishAnsweringVoice(world);
  await expect(
    world.jobs.start(
      world.owner,
      one.planId,
      { ...start.input, approvalProof: approved.approvalProof },
      start.requestId,
    ),
  ).rejects.toMatchObject({ code: 'job_voice_changed' });
  // The live plan moved to the new voice with the publication, so its trigger needs no review.
  await expect(
    world.jobs.createTrigger(world.owner, schedule.planId, {
      expectedVersionId: schedule.version.id,
      mode: 'start',
      source: { kind: 'schedule', cron: '0 9 * * *' },
    }),
  ).resolves.toBeDefined();
  await expect(
    world.jobs.startBulk(
      world.owner,
      manual.planId,
      { ...batch, approvalProof: bulk.approvalProof },
      randomUUID(),
    ),
  ).rejects.toMatchObject({ code: 'job_approval_changed' });
  expect(await db.owner`select id from jobs`).toEqual([]);
  expect(world.dialer.place).not.toHaveBeenCalled();
});

it('answers with the new voice and rejects an inbound review queued behind republishing', async () => {
  const world = await clinicWorkspace();
  const followUp = await receptionistFollowUp(world);
  const shared = await holdLock(db, (tx) => lockJobConfiguration(tx, world.workspaceId));
  const republish = republishAnsweringVoice(world);
  let enabled: ReturnType<typeof followUp.enable> | undefined;
  try {
    await lockWaiters(db, 1);
    enabled = followUp.enable();
    void enabled.catch(() => {});
    await lockWaiters(db, 2);
  } finally {
    await shared.release();
  }
  await republish;
  await expect(required(enabled)).rejects.toMatchObject({ code: 'voice_changed' });
  await world.person('Dana', dana);
  const call = await inboundCall(world);
  expect(await call.finish()).toMatchObject({ outcome: 'answered' });
  expect(await db.owner`select id from job_triggers`).toEqual([]);
});

it('serializes competing follow-up enables with phone line detachment', async () => {
  const world = await clinicWorkspace();
  const a = await receptionistFollowUp(world);
  const b = await receptionistFollowUp(world);
  const requests = await Promise.allSettled([a.enable(), a.enable(), b.enable()]);
  const guards = requests.filter((r) => r.status === 'rejected');
  expect(guards.length).toBeGreaterThan(0);
  expect(
    await db.owner`select id from job_triggers where source_kind='inbound_call' and status='enabled'`,
  ).toHaveLength(1);
  const [enabled] = await db.owner<
    { plan_id: string; id: string }[]
  >`select id,plan_id from job_triggers where status='enabled'`;
  const prior = required(enabled);
  await world.jobs.disableTrigger(world.owner, prior.plan_id, prior.id);
  await Promise.allSettled([b.enable(), unassignCustomerNumber(db.owner, clinic)]);
  expect(
    await db.owner`select id from job_triggers where source_kind='inbound_call' and status='enabled'`,
  ).toEqual([]);
  await expect(a.enable()).rejects.toMatchObject({ code: 'line_detached' });
  expect(world.dialer.place).not.toHaveBeenCalled();
});

it('hangs up the live call of a job a person stops', async () => {
  const world = await clinicWorkspace();
  const callSid = sid();
  world.dialer.place.mockResolvedValue({ callSid });
  const person = await world.person('Dana', dana);
  const j = await job(world, person);
  await place(world, j.lease, person);
  const { stream } = required(world.dialer.place.mock.lastCall)[0];
  await world.api.stop(world.owner, j.jobId);
  expect(world.dialer.end).toHaveBeenCalledExactlyOnceWith(callSid);
  await expect(
    world.conversations.claim(stream.id, stream.admission, voice.secret),
  ).rejects.toMatchObject({ status: 401 });
  await world.hook('status', { CallSid: callSid, CallStatus: 'completed' });
  expect(await world.row()).toMatchObject({ outcome: 'canceled', status: 'logged' });
  expect(await deliveries(j.jobId)).toEqual([]);
});

it('hangs up when the job is stopped while Twilio is still answering the dial', async () => {
  const world = await clinicWorkspace();
  const callSid = sid();
  let dialing!: () => void;
  const started = new Promise<void>((resolve) => {
    dialing = resolve;
  });
  let accept!: () => void;
  const accepted = new Promise<void>((resolve) => {
    accept = resolve;
  });
  world.dialer.place.mockImplementation(async () => {
    dialing();
    await accepted;
    return { callSid };
  });
  const person = await world.person('Dana', dana);
  const j = await job(world, person);
  const placing = place(world, j.lease, person).catch((error: unknown) => error);
  await started;
  await world.api.stop(world.owner, j.jobId);
  expect(world.dialer.end).not.toHaveBeenCalled();
  accept();
  await placing;
  expect(world.dialer.end).toHaveBeenCalledExactlyOnceWith(callSid);
  const [action] = await db.owner`select status from job_actions where job_id=${j.jobId}`;
  expect(action).toEqual({ status: 'done' });
});

it('spaces sends after a call, but not after one nobody answered', async () => {
  const world = await clinicWorkspace();
  const callSid = sid();
  world.dialer.place.mockResolvedValueOnce({ callSid });
  const person = await world.person('Dana', dana);
  const j = await job(world, person, { rules: { sendGapHours: 24 } });
  await place(world, j.lease, person);
  await wait(world, j.lease);
  await world.hook('status', { CallSid: callSid, CallStatus: 'no-answer' });
  // No answer wakes the job without lifting the gap, as a person's message would.
  const next = required(await world.engine.claim(world.workspaceId, j.jobId));
  await db.owner`update customer_conversations set ended_at=ended_at-interval '61 minutes'`;
  expect(await place(world, next.lease, person, {}, 'second')).toMatchObject({ status: 'done' });
  // This one may still be answered, so it holds the next send back.
  expect(await place(world, next.lease, person, {}, 'third')).toMatchObject({
    errorCode: 'send_gap',
  });
});

it('dials again only when a person authorizes another attempt at an Unknown call', async () => {
  const world = await clinicWorkspace();
  world.dialer.place.mockRejectedValueOnce(new Error('socket hang up'));
  const person = await world.person('Dana', dana);
  const j = await job(world, person);
  const lost = await place(world, j.lease, person);
  await db.owner`update customer_conversations set admission_expires_at=now()-interval '1 second'`;
  await sweepVoiceAgents(world.sql);
  await wait(world, j.lease);
  const [action] = await db.owner`select request_hash from job_actions where id=${lost.actionId}`;
  const replacement = await world.jobs.authorizeActionRetry(
    world.owner,
    j.jobId,
    lost.actionId,
    { acknowledgeUnknown: true, expectedRequestHash: action?.request_hash },
    'again',
  );
  const next = required(await world.engine.claim(world.workspaceId, j.jobId));
  const results = await Promise.all([
    world.broker.dispatchRetry(next.lease, replacement.id),
    world.broker.dispatchRetry(next.lease, replacement.id),
  ]);
  expect(results.some(({ status }) => status === 'done')).toBe(true);
  expect(world.dialer.place).toHaveBeenCalledTimes(2);
});

it('lets the job’s agent call through a slot, and refuses the tool without the grant', async () => {
  const world = await clinicWorkspace();
  const person = await world.person('Dana', dana);
  const session = async (calls: boolean) => {
    const j = await job(world, person, {
      calls,
      model: true,
      intentSteps: {
        visit: { scope: 'batch', operation: 'agent.turn' },
        ...(calls ? { call: { scope: 'job', operation: JOB_CALL_OPERATION } } : {}),
      },
    });
    const runtimeSecret = 'job-calls-agent-runtime-secret';
    const app = startTestApp(db, {
      jobRuntime: Object.assign(world.broker, { agentTool: jobAgentTool(world.sql, world.broker) }),
      agent: { runtimeSecret },
    });
    await world.broker.invoke(j.lease, {
      kind: 'agent_call',
      operation: 'agent.turn',
      intent: { scope: 'batch', step: 'visit', item: 'one' },
      input: {
        instructions: 'Call the patient.',
        slots: calls ? [{ scope: 'job', step: 'call', item: 'first' }] : [],
      },
    });
    type Delivery = { sessionId: string; jobToken: string };
    let deliver!: (task: Delivery) => void;
    const delivery = new Promise<Delivery>((resolve) => {
      deliver = resolve;
    });
    const stop = new AbortController();
    const claim = required(
      (await db.owner`select effects_until from job_runs where id=${j.lease.runId}`)[0],
    );
    const drive = jobAgentWorker({
      sql: world.sql,
      catalog: new ExtensionCatalog().runtime,
      context: (lease) => world.broker.context(lease),
      driver: {
        async deliver(task) {
          deliver(task);
        },
        async deliverCustomer() {
          throw new Error('unexpected voice agent');
        },
      },
    })({ lease: j.lease, effectsUntil: claim.effects_until }, stop.signal);
    try {
      const { sessionId, jobToken } = await Promise.race([
        delivery,
        drive.then(() => {
          throw new Error('job agent worker ended before delivery');
        }),
      ]);
      const url = `/v1/agent/runtime/sessions/${sessionId}`;
      const claimed = await app.request(`${url}/claim`, {
        key: runtimeSecret,
        body: { job: jobToken },
      });
      expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
      const answer = await app.request(`${url}/tools/place_call`, {
        key: claimed.body.turnToken,
        body: {
          toolCallId: 'call-1',
          input: {
            slot: '0',
            input: { object: 'person', id: person, goal: 'Book the first visit.' },
          },
        },
      });
      const tools = claimed.body.session.tools as { name: string; inputSchema: unknown }[];
      return { tools, answer: answer.body };
    } finally {
      stop.abort();
      await drive;
    }
  };
  const without = await session(false);
  expect(without.tools.map(({ name }) => name)).not.toContain('place_call');
  expect(without.answer).toMatchObject({ ok: false });
  expect(world.dialer.place).not.toHaveBeenCalled();
  const granted = await session(true);
  expect(granted.tools.map(({ name }) => name)).toContain('place_call');
  expect(granted.answer, JSON.stringify(granted.answer)).toMatchObject({
    ok: true,
    output: { conversationId: expect.any(String) },
  });
  expect(world.dialer.place).toHaveBeenCalledOnce();
});

it('keeps what another person with the same number said out of the call', async () => {
  const world = await clinicWorkspace();
  const twin = await world.person('Twin', dana);
  const first = await job(world, twin);
  await place(world, first.lease, twin);
  const { done } = await answer(world, { summary: 'Twin asked about a private result.' });
  await done();
  const person = await world.person('Dana', dana);
  const second = await job(world, person);
  await place(world, second.lease, person);
  const { claim } = await answer(world);
  expect(claim.session.instructions).not.toContain('private result');
});

it('hangs up a call that opened after its dial answer was lost', async () => {
  const world = await clinicWorkspace();
  world.dialer.place.mockRejectedValueOnce(new Error('socket hang up'));
  world.dialer.end.mockRejectedValueOnce(new Error('timeout'));
  const person = await world.person('Dana', dana);
  const j = await job(world, person);
  await place(world, j.lease, person);
  const callSid = sid();
  const { stream } = required(world.dialer.place.mock.lastCall)[0];
  await world.conversations.claim(stream.id, stream.admission, voice.secret, undefined, callSid);
  await world.api.stop(world.owner, j.jobId);
  // The first attempt failed, so it tried again.
  expect(world.dialer.end.mock.calls).toEqual([[callSid], [callSid]]);
});

it('settles a lost dial, a Stop and repeated callbacks at the same moment', async () => {
  const world = await clinicWorkspace();
  for (let round = 0; round < 5; round++) {
    world.dialer.place.mockRejectedValueOnce(new Error('socket hang up'));
    const person = await world.person('Dana', `+1202555020${round}`);
    const j = await job(world, person);
    await place(world, j.lease, person);
    const callSid = sid();
    const results = await Promise.all([
      world.hook('status', { CallSid: callSid, CallStatus: 'no-answer' }),
      world.api.stop(world.owner, j.jobId),
      world.hook('status', { CallSid: callSid, CallStatus: 'no-answer' }),
    ]);
    expect([results[0].status, results[2].status]).toEqual([204, 204]);
    const [action] = await db.owner`select status from job_actions where job_id=${j.jobId}`;
    expect(action).toEqual({ status: 'done' });
    expect((await world.row()).event_id).toBeTruthy();
  }
});

it('tells the job the outcome when the event cannot be logged, and only once', async () => {
  const world = await clinicWorkspace();
  const callSid = sid();
  world.dialer.place.mockResolvedValue({ callSid });
  const person = await world.person('Dana', dana);
  const j = await job(world, person);
  await place(world, j.lease, person);
  await db.owner`update object_types set status='archived' where workspace_id=${world.workspaceId}
    and name_singular='conversation'`;
  await db.owner`update workspaces set schema_version=schema_version+1 where id=${world.workspaceId}`;
  await world.hook('status', { CallSid: callSid, CallStatus: 'busy' });
  await world.hook('status', { CallSid: callSid, CallStatus: 'busy' });
  const sent = await deliveries(j.jobId);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.payload).toMatchObject({ outcome: 'busy', eventId: null });
  expect(await world.row()).toMatchObject({ status: 'log_failed' });
});

it('does not dial a reservation that expired, whose place another job may have taken', async () => {
  const world = await clinicWorkspace();
  const person = await world.person('Dana', dana);
  const j = await job(world, person);
  const action = await inWorkspace(world.sql, world.workspaceId, (tx) =>
    world.calls.enqueue(tx, j.lease, {
      kind: 'call',
      operation: JOB_CALL_OPERATION,
      intent: { scope: 'job', step: 'call', item: 'first' },
      input: { object: 'person', id: person, goal: 'Book.' },
    }),
  );
  await db.owner`update customer_conversations set admission_expires_at=now()-interval '1 second'`;
  expect(await world.calls.dispatch(j.lease, action.id)).toBe('failed');
  expect(world.dialer.place).not.toHaveBeenCalled();
});

it('gives a call back to the job whose call rang, not to a newer one Twilio refused', async () => {
  const world = await clinicWorkspace();
  const callSid = sid();
  world.dialer.place.mockResolvedValueOnce({ callSid });
  const person = await world.person('Dana', dana);
  const rang = await job(world, person);
  const refused = await job(world, person);
  await place(world, rang.lease, person);
  await world.hook('status', { CallSid: callSid, CallStatus: 'no-answer' });
  await db.owner`update customer_conversations set ended_at=ended_at-interval '61 minutes'`;
  world.dialer.place.mockRejectedValueOnce(new CustomerSendRefused('no', false, 21215));
  await place(world, refused.lease, person);
  const [line] = await db.owner`select id from voice_agent_lines`;
  const open = await world.conversations.admitPublished(
    world.workspaceId,
    world.agentId,
    'voice',
    dana,
  );
  await db.owner`update customer_conversations set line_id=${line?.id} where id=${open.id}`;
  const claim = await world.conversations.claim(open.id, open.admission, voice.secret);
  await world.conversations.finish(open.id, claim.token, {
    outcome: 'answered',
    summary: 'They called back.',
    transcript: [],
  });
  expect(await deliveries(rang.jobId)).toHaveLength(2);
  expect(await deliveries(refused.jobId)).toEqual([]);
});

it('gives the charge of an authorized retry back when the lost call turns out to have rung', async () => {
  const world = await clinicWorkspace();
  world.dialer.place.mockRejectedValueOnce(new Error('socket hang up'));
  const person = await world.person('Dana', dana);
  const j = await job(world, person);
  const lost = await place(world, j.lease, person);
  await db.owner`update customer_conversations set admission_expires_at=now()-interval '1 second'`;
  await sweepVoiceAgents(world.sql);
  await wait(world, j.lease);
  const [action] = await db.owner`select request_hash from job_actions where id=${lost.actionId}`;
  const replacement = await world.jobs.authorizeActionRetry(
    world.owner,
    j.jobId,
    lost.actionId,
    { acknowledgeUnknown: true, expectedRequestHash: action?.request_hash },
    'again',
  );
  const sends = async () =>
    (await db.owner`select send_count from jobs where id=${j.jobId}`)[0]?.send_count;
  expect(await sends()).toBe(2);
  await world.hook('status', { CallSid: sid(), CallStatus: 'no-answer' });
  const [retry] =
    await db.owner`select status,error_code from job_actions where id=${replacement.id}`;
  expect(retry).toEqual({ status: 'failed', error_code: 'original_send_confirmed' });
  expect(await sends()).toBe(1);
});

it('hangs up when archiving a paused plan closes its jobs', async () => {
  const world = await clinicWorkspace();
  const callSid = sid();
  world.dialer.place.mockResolvedValue({ callSid });
  const person = await world.person('Dana', dana);
  const j = await job(world, person, { shared: true });
  await place(world, j.lease, person);
  await world.jobs.pause(world.owner, j.planId, j.version.id, true);
  await world.api.archive(world.owner, j.planId);
  expect(world.dialer.end).toHaveBeenCalledWith(callSid);
});

it('lets a person authorize the retry again after the lines were busy', async () => {
  const world = await clinicWorkspace();
  world.dialer.place.mockRejectedValueOnce(new Error('socket hang up'));
  const person = await world.person('Dana', dana);
  const j = await job(world, person);
  const lost = await place(world, j.lease, person);
  await wait(world, j.lease);
  const lostView = async () =>
    required(
      (await world.api.actions(world.owner, j.jobId, { limit: 20 })).items.find(
        ({ id }) => id === lost.actionId,
      ),
    );
  const [action] = await db.owner`select request_hash from job_actions where id=${lost.actionId}`;
  const authorize = (key: string) =>
    world.jobs.authorizeActionRetry(
      world.owner,
      j.jobId,
      lost.actionId,
      { acknowledgeUnknown: true, expectedRequestHash: action?.request_hash },
      key,
    );
  // The first call may still be ringing, so the retry is refused for now and not charged.
  const first = await authorize('one');
  expect((await lostView()).retryRequestHash).toBeNull();
  const early = required(await world.engine.claim(world.workspaceId, j.jobId));
  expect(await world.broker.dispatchRetry(early.lease, first.id)).toMatchObject({
    status: 'failed',
    errorCode: 'call_too_soon',
  });
  await wait(world, early.lease);
  expect((await lostView()).retryRequestHash).toBe(action?.request_hash);
  await db.owner`update customer_conversations set admission_expires_at=now()-interval '1 second'`;

  // Two people pressing at once still authorize one attempt.
  const again = await Promise.allSettled([authorize('two'), authorize('three')]);
  expect(again.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
  const next = required(await world.engine.claim(world.workspaceId, j.jobId));
  expect(await world.broker.dispatchRetry(next.lease, first.id)).toMatchObject({ status: 'done' });
  expect(world.dialer.place).toHaveBeenCalledTimes(2);
  const [sends] = await db.owner`select send_count from jobs where id=${j.jobId}`;
  expect(sends).toEqual({ send_count: 2 });
});

it('frees the line of a call canceled before it was dialed, and reports nothing', async () => {
  const world = await clinicWorkspace();
  world.dialer.place.mockRejectedValueOnce(new Error('socket hang up'));
  const person = await world.person('Dana', dana);
  const j = await job(world, person);
  const lost = await place(world, j.lease, person);
  const lostRow = await world.row();
  await db.owner`update customer_conversations set admission_expires_at=now()-interval '1 second'`;
  await wait(world, j.lease);
  const [action] = await db.owner`select request_hash from job_actions where id=${lost.actionId}`;
  const replacement = await world.jobs.authorizeActionRetry(
    world.owner,
    j.jobId,
    lost.actionId,
    { acknowledgeUnknown: true, expectedRequestHash: action?.request_hash },
    'again',
  );
  const next = required(await world.engine.claim(world.workspaceId, j.jobId));
  const reserve = async () =>
    inWorkspace(world.sql, world.workspaceId, async (tx) => {
      const pending = await readAction(tx, world.workspaceId, j.jobId, replacement.id);
      return world.calls.retry(tx, next.lease, pending);
    });
  await reserve();
  // The first call is confirmed between the reservation and the dial.
  await db.owner`update job_actions set status='failed',error_code='original_send_confirmed',
    finished_at=now() where id=${replacement.id}`;
  expect(await world.calls.dispatch(next.lease, replacement.id)).toBe('failed');
  const replaced = () => db.owner`select status,event_id from customer_conversations
    where job_action_id=${replacement.id}`;
  expect(await replaced()).toEqual([{ status: 'ended', event_id: null }]);

  // The same when the process dies before it dials: the sweep frees it in silence.
  await db.owner`update customer_conversations set status='ringing',ended_at=null,outcome=null,
    admission_expires_at=now()-interval '1 second' where job_action_id=${replacement.id}`;
  await sweepVoiceAgents(world.sql);
  expect(await replaced()).toEqual([{ status: 'ended', event_id: null }]);
  expect(world.dialer.place).toHaveBeenCalledTimes(1);
  const sent = await deliveries(j.jobId);
  expect(sent.map(({ payload }) => payload.conversationId)).toEqual([lostRow.id]);
});

const contentSid = `HX${'d'.repeat(32)}`;
const messageSid = `MM${'e'.repeat(32)}`;
const booking: WhatsAppTemplateContent = {
  name: 'clinic_booking',
  language: 'he',
  header: 'Clinic',
  body: 'Your visit is on {{1}}.',
  footer: 'See you soon',
  variables: ['1', '2'],
  buttons: [
    { type: 'url', text: 'Visit details', url: 'https://clinic.example/visit/{{2}}' },
    { type: 'reply', text: 'Confirm' },
  ],
};
const whatsappSource = `
  export async function main({ retainer }: JobContext): Promise<JobReport> {
    await retainer.whatsapp.send({ scope: 'job', step: 'send', item: 'example' },
      { object: 'person', id: 'example', template: TEMPLATE, variables: { '1': 'Monday', '2': 'visit-1' } });
    return { ending: { kind: 'finish', outcome: 'Done' }, notes: {}, log: '', changed: false };
  }`;
async function whatsappWorld() {
  const lookup = vi.fn<WhatsAppProvider['lookup']>(async () => booking);
  const send = vi.fn<WhatsAppProvider['send']>(async () => ({ messageSid, status: 'queued' }));
  const world = await clinicWorkspace({}, { lookup, send });
  await setCustomerNumberWhatsApp(db.owner, clinic, true);
  const registered = await changeWhatsAppTemplate(db.owner, world.workspaceId, {
    add: contentSid,
    provider: { lookup },
  });
  const template = required(registered.template as string | null);
  const options: PlanOptions = {
    calls: false,
    templates: [template],
    intentSteps: { send: { scope: 'job', operation: JOB_WHATSAPP_OPERATION } },
    source: whatsappSource.replace('TEMPLATE', JSON.stringify(template)),
  };
  const message = (lease: JobLease, id: string, change: object = {}, item = 'booking') =>
    world.broker.invoke(lease, {
      kind: 'whatsapp',
      operation: JOB_WHATSAPP_OPERATION,
      intent: { scope: 'job', step: 'send', item },
      input: {
        object: 'person',
        id,
        template,
        variables: { '1': 'Monday', '2': 'visit-1' },
        ...change,
      },
    });
  const callback = async (
    status: string,
    overrides: Record<string, string> = {},
    signed = true,
  ) => {
    const { statusCallback } = required(send.mock.lastCall)[0];
    const url = new URL(required(statusCallback));
    const form = {
      AccountSid: twilio.accountSid,
      From: `whatsapp:${clinic}`,
      To: `whatsapp:${dana}`,
      MessageSid: messageSid,
      MessageStatus: status,
      ...overrides,
    };
    return world.app.app.request(url.pathname + url.search, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...(signed && {
          'x-twilio-signature': twilioSdk.getExpectedTwilioSignature(
            twilio.authToken,
            url.href,
            form,
          ),
        }),
      },
      body: new URLSearchParams(form),
    });
  };
  return { ...world, lookup, send, template, message, callback, options };
}

it('allows one scheduled WhatsApp intent after the first-lease window and never sends after a missed start', async () => {
  const world = await whatsappWorld();
  const person = await world.person('Dana', dana);
  const scheduled = async () => {
    const made = await plan(world, world.options, {
      focusRecordId: person,
      startAt: { at: new Date(Date.now() + 86_400_000).toISOString(), timeZone: 'UTC' },
    });
    const { start } = await world.api.reviewDraft(world.owner, required(made.draft).draftId);
    const review = required(start);
    const approval = await world.api.prepare(world.owner, made.planId, review.input);
    const receipt = await world.api.start(
      world.owner,
      made.planId,
      { ...review.input, approvalProof: approval.approvalProof },
      review.requestId,
    );
    return receipt.jobId;
  };
  const missed = await scheduled();
  const onTime = await scheduled();
  await world.jobs.note(world.owner, missed, 'An early reply', 'early-reply');
  expect(await world.engine.claim(world.workspaceId)).toBeNull();
  await db.owner`update jobs set start_at=clock_timestamp()-interval '60 minutes' where id=${missed}`;
  expect(await world.engine.claim(world.workspaceId, missed)).toBeNull();
  expect(await world.engine.tick(world.workspaceId)).toBe(1);
  expect(world.send).not.toHaveBeenCalled();
  expect(await db.owner`select id from job_actions where job_id=${missed}`).toHaveLength(0);

  const [timing] = await db.owner<{ deadline: Date }[]>`update jobs
    set start_at=clock_timestamp()-interval '59 minutes 56 seconds'
    where id=${onTime} returning start_at+interval '60 minutes' as deadline`;
  const deadline = required(timing).deadline;
  const first = required(await world.engine.claim(world.workspaceId, onTime));
  expect(first.run.claimed_at.getTime()).toBeLessThan(deadline.getTime());
  await db.owner`select pg_sleep_until(${deadline}::timestamptz)`;
  expect(await world.engine.tick(world.workspaceId)).toBe(0);
  const sent = await world.message(first.lease, person);
  expect(sent).toMatchObject({ status: 'done' });
  await db.owner`update job_runs set lease_until=clock_timestamp()-interval '1 second' where id=${first.run.id}`;
  const recovered = required(await world.engine.claim(world.workspaceId, onTime));
  expect(recovered.run).toMatchObject({ id: first.run.id, attempt: 2 });
  expect(await world.message(recovered.lease, person)).toMatchObject({
    actionId: sent.actionId,
    status: 'done',
  });
  expect(world.send).toHaveBeenCalledTimes(1);
});

it('sends one template for concurrent calls, then tracks late failure on its event and wakes the live job once', async () => {
  const world = await whatsappWorld();
  const person = await world.person('Dana', dana);
  const j = await job(world, person, { ...world.options, rules: { sendGapHours: 24 } });
  expect(j.checked.artifact, JSON.stringify(j.checked)).toBeDefined();
  expect(j.approval.access.map(({ text }) => text)).toEqual(
    expect.arrayContaining([
      expect.stringContaining(clinic),
      expect.stringContaining('https://clinic.example/visit/{{2}}'),
    ]),
  );
  world.send.mockImplementationOnce(async () => {
    expect((await world.callback('sent')).status).toBe(204);
    return { messageSid, status: 'queued' };
  });
  const [first, second] = await Promise.all([
    world.message(j.lease, person),
    world.message(j.lease, person),
  ]);
  expect(first.actionId).toBe(second.actionId);
  expect(world.send).toHaveBeenCalledTimes(1);
  expect(await world.broker.poll(j.lease, first.actionId)).toMatchObject({
    status: 'done',
    result: { status: 'sent' },
  });
  // Its copy for the WhatsApp page.
  expect(
    await db.owner`select c.contact, m.kind, m.status, m.provider_message_id, m.buttons,
        m.author->>'name' = v.name as named, m.text like '%Monday%' as filled
      from whatsapp_number_messages m join whatsapp_number_chats c on c.id = m.chat_id
      join jobs j on j.id = ${j.jobId} join job_plan_versions v on v.id = j.version_id
      where m.key = ${`job:${first.actionId}`}`,
  ).toEqual([
    {
      contact: dana,
      kind: 'template',
      status: 'sent',
      provider_message_id: messageSid,
      buttons: booking.buttons.map(({ text }) => text),
      named: true,
      filled: true,
    },
  ]);
  expect((await world.callback('failed', {}, false)).status).toBe(403);
  expect((await world.callback('failed', { MessageSid: `MM${'f'.repeat(32)}` })).status).toBe(204);
  expect(await world.broker.poll(j.lease, first.actionId)).toMatchObject({
    result: { status: 'sent' },
  });
  const allowedAt = () =>
    inWorkspace(world.sql, world.workspaceId, (tx) =>
      sendAllowedAt(tx, world.workspaceId, j.planId, person, { sendGapHours: 24 }, new Date()),
    );
  expect(await allowedAt()).toBeInstanceOf(Date);
  const failed = () => world.callback('undelivered', { ErrorCode: '63016' });
  await Promise.all([failed(), failed()]);
  await world.callback('sent');
  const done = await world.broker.poll(j.lease, first.actionId);
  expect(done).toMatchObject({
    status: 'done',
    result: { status: 'failed', reason: 'twilio_63016' },
  });
  const [row] =
    await db.owner`select count(*)::int as total from event_records where channel='whatsapp_template'`;
  expect(row?.total).toBe(1);
  const [delivery] =
    await db.owner`select payload from job_inbox where job_id=${j.jobId} and kind='whatsapp_failure'`;
  expect(delivery?.payload).toEqual({ actionId: first.actionId, reason: 'twilio_63016' });
  const [inbox] =
    await db.owner`select count(*)::int as total from job_inbox where job_id=${j.jobId} and kind='whatsapp_failure'`;
  expect(inbox?.total).toBe(1);
  const [jobRow] = await db.owner`select send_count from jobs where id=${j.jobId}`;
  expect(jobRow?.send_count).toBe(1);
  expect(await allowedAt()).toBeNull();
  expect(await world.message(j.lease, person, {}, 'follow-up')).toMatchObject({ status: 'done' });
});

it('keeps a lost send Unknown until a replayed signed callback proves it arrived', async () => {
  const world = await whatsappWorld();
  const person = await world.person('Dana', dana);
  const j = await job(world, person, world.options);
  world.send.mockRejectedValueOnce(new Error('lost provider response'));
  const first = await world.message(j.lease, person);
  expect(first.status).toBe('unknown');
  expect((await world.message(j.lease, person)).status).toBe('unknown');
  await world.callback('delivered');
  await world.callback('delivered');
  const done = await world.broker.poll(j.lease, first.actionId);
  expect(done).toMatchObject({
    status: 'done',
    result: { status: 'delivered', eventId: expect.any(String) },
  });
  expect(world.send).toHaveBeenCalledTimes(1);
  const [inbox] =
    await db.owner`select count(*)::int as total from job_inbox where job_id=${j.jobId} and kind='whatsapp_failure'`;
  expect(inbox?.total).toBe(0);
});

it('refuses ambiguous numbers, unregistered templates, invalid variables and changed approvals without charging', async () => {
  const world = await whatsappWorld();
  const person = await world.person('Dana', dana);
  const ambiguous = await world.person('Alex', '+12025550124', '+12025550125');
  const j = await job(world, person, { ...world.options, maxSends: 1 });
  expect(await world.message(j.lease, ambiguous, {}, 'ambiguous')).toMatchObject({
    errorCode: 'whatsapp_number_ambiguous',
  });
  expect(
    await world.message(j.lease, person, { template: randomUUID() }, 'unregistered'),
  ).toMatchObject({ errorCode: 'whatsapp_template_unavailable' });
  expect(
    await world.message(
      j.lease,
      person,
      { variables: { '1': 'Monday', '2': 'https://elsewhere.example' } },
      'url',
    ),
  ).toMatchObject({ errorCode: 'whatsapp_invalid_variables' });
  for (const [item, value] of [
    ['empty', ''],
    ['newline', 'Monday\nTuesday'],
  ]) {
    expect(
      await world.message(j.lease, person, { variables: { '1': value, '2': 'visit-1' } }, item),
    ).toMatchObject({ status: 'failed', errorCode: 'whatsapp_invalid_variables' });
  }
  world.lookup.mockImplementationOnce(async () =>
    parseApprovedTemplate(
      {},
      {
        whatsapp: {
          name: booking.name,
          status: 'approved',
          category: 'MARKETING',
          content_type: 'twilio/text',
        },
      },
    ),
  );
  expect(await world.message(j.lease, person)).toMatchObject({
    errorCode: 'whatsapp_template_unavailable',
  });
  expect(world.send).not.toHaveBeenCalled();
  expect(await world.message(j.lease, person)).toMatchObject({ status: 'done' });
});

it('refuses a changed number on an authorized resend and keeps the original Unknown action', async () => {
  const world = await whatsappWorld();
  const person = await world.person('Dana', dana);
  const j = await job(world, person, world.options);
  world.send.mockRejectedValueOnce(new Error('lost provider response'));
  const original = await world.message(j.lease, person);
  await wait(world, j.lease);
  const [action] =
    await db.owner`select request_hash from job_actions where id=${original.actionId}`;
  const replacement = await world.jobs.authorizeActionRetry(
    world.owner,
    j.jobId,
    original.actionId,
    {
      acknowledgeUnknown: true,
      expectedRequestHash: action?.request_hash,
    },
    'change-number',
  );
  await patchRecord(world.sql, world.owner, person, { values: { phones: '+12025550130' } });
  const claim = required(await world.engine.claim(world.workspaceId, j.jobId));
  expect(await world.broker.dispatchRetry(claim.lease, replacement.id)).toMatchObject({
    status: 'failed',
    errorCode: 'whatsapp_recipient_changed',
  });
  expect(await world.broker.poll(claim.lease, original.actionId)).toMatchObject({
    status: 'unknown',
  });
  expect(world.send).toHaveBeenCalledTimes(1);
  const [row] = await db.owner`select send_count from jobs where id=${j.jobId}`;
  expect(row?.send_count).toBe(1);
});

it('keeps the recipient binding independent of template display metadata on a resend', async () => {
  const world = await whatsappWorld();
  const person = await world.person('Dana', dana);
  const j = await job(world, person, world.options);
  world.send.mockRejectedValueOnce(new Error('lost provider response'));
  const original = await world.message(j.lease, person);
  await wait(world, j.lease);
  const [action] =
    await db.owner`update job_actions set resolved_input=resolved_input-'templateName'
    where id=${original.actionId} returning request_hash`;
  const replacement = await world.jobs.authorizeActionRetry(
    world.owner,
    j.jobId,
    original.actionId,
    { acknowledgeUnknown: true, expectedRequestHash: action?.request_hash },
    'same-recipient',
  );
  const claim = required(await world.engine.claim(world.workspaceId, j.jobId));
  expect(await world.broker.dispatchRetry(claim.lease, replacement.id)).toMatchObject({
    status: 'done',
  });
  expect(world.send).toHaveBeenCalledTimes(2);
  const [sent] = await db.owner`select resolved_input from job_actions where id=${replacement.id}`;
  expect(sent?.resolved_input).toMatchObject({ templateName: booking.name });
});

it('does not grant another workspace’s registration, even when both use the same Twilio account', async () => {
  const world = await whatsappWorld();
  const otherId = randomUUID();
  await db.owner`insert into organizations(id,name) values(${otherId},'Other org')`;
  await db.owner`insert into workspaces(id,organization_id,name,slug)
    values(${otherId},${otherId},'Other workspace',${otherId})`;
  const other = await changeWhatsAppTemplate(db.owner, otherId, {
    add: contentSid,
    provider: { lookup: world.lookup },
  });
  const otherTemplate = required(typeof other.template === 'string' ? other.template : null);
  expect(otherTemplate).not.toBe(world.template);
  const capabilities = await jobCapabilities(world.sql, world.owner, {
    catalog: new ExtensionCatalog().runtime,
    agent: false,
    model: false,
    messages: true,
  });
  expect(capabilities.messages?.templates.map(({ id }) => id)).toEqual([world.template]);
  await expect(plan(world, { ...world.options, templates: [otherTemplate] })).rejects.toMatchObject(
    {
      status: 422,
    },
  );
});

it.each(['paused', 'off', 'unassigned', 'removed'] as const)(
  'refuses a %s sender or template after the plan was approved without charging',
  async (change) => {
    const world = await whatsappWorld();
    const person = await world.person('Dana', dana);
    const j = await job(world, person, world.options);
    if (change === 'paused')
      await db.owner`update voice_agents set pause_reason='schema_changed' where id=${world.agentId}`;
    if (change === 'off') await setCustomerNumberWhatsApp(db.owner, clinic, false);
    if (change === 'unassigned')
      await db.owner`update customer_numbers set unassigned_at=now() where id=${world.numberId}`;
    if (change === 'removed')
      await changeWhatsAppTemplate(db.owner, world.workspaceId, { remove: contentSid });
    expect(await world.message(j.lease, person)).toMatchObject({
      status: 'failed',
      errorCode:
        change === 'removed' ? 'whatsapp_template_unavailable' : 'whatsapp_line_unavailable',
    });
    const [row] = await db.owner`select send_count from jobs where id=${j.jobId}`;
    expect(row?.send_count).toBe(0);
    expect(world.send).not.toHaveBeenCalled();
  },
);

it('refuses a recipient without a number or outside the plan’s record grant', async () => {
  const world = await whatsappWorld();
  const person = await world.person('Dana', dana);
  const { id } = await createRecord(world.sql, world.owner, 'person', { name: 'No phone' });
  const j = await job(world, person, world.options);
  expect(await world.message(j.lease, id)).toMatchObject({ errorCode: 'whatsapp_no_number' });
  const denied = await job(world, person, { ...world.options, records: false });
  await expect(world.message(denied.lease, person)).rejects.toMatchObject({ status: 403 });
  expect(world.send).not.toHaveBeenCalled();
});

it('logs the WhatsApp event without starting or waking jobs from it', async () => {
  const world = await whatsappWorld();
  const person = await world.person('Dana', dana);
  const j = await job(world, person, { ...world.options, shared: true, triggerMember: true });
  const [event] = await db.owner<{ id: string }[]>`select id from object_types
    where workspace_id=${world.workspaceId} and name_singular='conversation'`;
  const objectTypeId = required(event).id;
  const source = { kind: 'record_event', objectTypeId } as const;
  await world.jobs.createTrigger(world.owner, j.planId, {
    expectedVersionId: j.version.id,
    mode: 'wake',
    source,
  });
  await world.jobs.createTrigger(world.owner, j.planId, {
    expectedVersionId: j.version.id,
    mode: 'start',
    source: { ...source, focus: { objectTypeId: world.personObject, filter: {} } },
  });
  await world.jobs.createTrigger(world.owner, j.planId, {
    expectedVersionId: j.version.id,
    mode: 'start',
    keyMode: 'occurrence',
    source: { kind: 'record_change', objectTypeId, operation: 'create' },
  });
  expect(await world.message(j.lease, person)).toMatchObject({ status: 'done' });
  expect(await world.jobs.sources.process(world.workspaceId)).toBe(0);
  expect(await db.owner`select id from jobs where plan_id=${j.planId}`).toHaveLength(1);
  expect(await db.owner`select id from job_inbox where job_id=${j.jobId}`).toHaveLength(1);
  expect(
    await db.owner`select id from job_trigger_occurrences where plan_id=${j.planId}`,
  ).toHaveLength(0);
  await logEventFor(world.sql, world.owner, {
    type: 'conversation',
    channel: 'api',
    occurredAt: new Date().toISOString(),
    title: 'A normal event',
    fields: {},
    participants: [],
    about: [person],
  });
  expect(await world.jobs.sources.process(world.workspaceId)).toBeGreaterThan(0);
});

it('checks the stop rule again if the focus changes during Twilio approval lookup', async () => {
  const world = await whatsappWorld();
  const recipient = await world.person('Dana', dana);
  const { id: focus } = await createRecord(world.sql, world.owner, 'company', { name: 'Before' });
  const [field] = await db.owner<{ object_type_id: string; key: string }[]>`
    select f.object_type_id, f.key from fields f join object_types o on o.id=f.object_type_id
    where o.workspace_id=${world.workspaceId} and o.name_singular='company' and f.name='name'`;
  const { object_type_id: objectTypeId, key } = required(field);
  const j = await job(world, focus, {
    ...world.options,
    rules: { stopWhen: { objectTypeId, filter: { [key]: { eq: 'Stopped' } } } },
  });
  world.lookup.mockImplementationOnce(async () => {
    await patchRecord(world.sql, world.owner, focus, { values: { name: 'Stopped' } });
    return booking;
  });
  expect(await world.message(j.lease, recipient)).toMatchObject({
    status: 'failed',
    errorCode: 'stop_rule',
  });
  expect(world.send).not.toHaveBeenCalled();
  const [row] = await db.owner`select send_count from jobs where id=${j.jobId}`;
  expect(row?.send_count).toBe(0);
});

function automationControls(world: World) {
  return new Automations(
    world.sql,
    world.jobs,
    world.agents,
    new FeatureBuilds(world.sql, true, origin, world.agents),
    { jobs: true, calling: true, phone: true, chat: true },
    undefined,
    true,
    origin,
  );
}

it('keeps Start review for a one-off that can call', async () => {
  const world = await clinicWorkspace();
  const automations = automationControls(world);
  const focusRecordId = await world.person('Dana', dana);
  const voice = await automations.detail(world.owner, 'rest', {
    target: { kind: 'voice_agent', id: world.agentId },
  });
  const definition: JobPlanVersionInput = {
    name: 'Call once',
    goal: 'Book a visit',
    completionCriteria: 'The visit is booked',
    source: `export async function main(): Promise<JobReport> {
      return { ending: { kind: 'finish', outcome: 'Done' }, notes: {}, log: '', changed: false };
    }`,
    inputSchema: { type: 'object', additionalProperties: false },
    grantCeiling: {
      records: [{ objectTypeId: world.personObject, operation: 'records.get' }],
      model: false,
      calls: {
        agentId: world.agentId,
        numberId: world.numberId,
        voiceVersionId: required(voice.voice?.versionId),
      },
      tools: [],
    },
    limits: { maxRuns: 20, maxDays: 5, maxSends: 5, runSeconds: 60 },
    intentSteps: { call: { scope: 'job', operation: JOB_CALL_OPERATION } },
  };
  const prepared = await automations.prepare(world.owner, 'rest', {
    intent: 'create',
    idempotencyKey: randomUUID(),
    candidate: { kind: 'one_off', version: definition, input: {}, focusRecordId },
  });
  const candidate = required(await world.jobs.claimValidation(world.workspaceId));
  const sdk = await jobSdkDescription(
    world.sql,
    world.workspaceId,
    candidate,
    new ExtensionCatalog().runtime,
    { model: false, agent: false },
  );
  const checked = await checkJobPlan(candidate.source, sdk, AbortSignal.timeout(20_000));
  expect(checked.problems).toEqual([]);
  await world.jobs.recordValidation(world.workspaceId, candidate.plan_id, candidate.id, {
    status: 'valid',
    sourceDigest: candidate.source_digest,
    sdkVersion: candidate.sdk_version,
    artifact: required(checked.artifact),
  });
  const status = await automations.status(world.owner, 'rest', prepared.requestId);
  expect(status).toMatchObject({
    needsDecision: { path: prepared.statusPath },
    steps: [{ state: 'needs_start' }],
    decisions: [{ kind: 'start' }],
  });
  expect(status.applied).toBeUndefined();
  expect(await db.owner`select id from jobs where plan_id=${candidate.plan_id}`).toEqual([]);
});

async function changeFollowUp(world: World, action: 'pause' | 'resume' | 'remove_follow_up') {
  const automations = automationControls(world);
  const target = { kind: 'voice_agent', id: world.agentId } as const;
  const detail = await automations.detail(world.owner, 'rest', { target });
  const option = required(
    detail.controls?.find((item) => item.action === action && item.component.kind === 'follow_up'),
  );
  const input = { ...option, target, idempotencyKey: randomUUID() } satisfies AutomationChangeInput;
  const review = await automations.requestChange(world.owner, 'rest', input);
  const decision = {
    decision: 'approve',
    expectedRevision: review.revision,
    impact: required(review.change).digest,
    idempotencyKey: randomUUID(),
  } as const satisfies AutomationChangeDecision;
  return { automations, review, input, decision };
}

it('retains paused jobs on scoped removal, discards captured work and answers on the original line', async () => {
  const world = await clinicWorkspace();
  await world.person('Dana', dana);
  const other = '+12025550156';
  await world.person('Ari', other);
  const follow = await receptionistFollowUp(world);
  const trigger = required(await follow.enable());
  const original =
    await db.owner`select id,number_id,agent_id from voice_agent_lines where detached_at is null`;
  await (await inboundCall(world)).finish();
  await world.jobs.sources.process(world.workspaceId);
  await world.jobs.sources.process(world.workspaceId);
  const [existing] = await db.owner<
    { id: string }[]
  >`select id from jobs where plan_id=${follow.planId}`;
  const pause = await changeFollowUp(world, 'pause');
  expect(pause.review).toMatchObject({
    applied: true,
    change: { state: 'applied', receipt: { state: 'paused' } },
  });
  await (await inboundCall(world, other)).finish();
  await world.jobs.sources.process(world.workspaceId);
  const spanning = await inboundCall(world, other);
  const { automations, review, input, decision } = await changeFollowUp(world, 'remove_follow_up');
  expect(review.change?.impact).toMatchObject({
    live: 1,
    held: 1,
    lateCalls: 1,
    finishResumesLive: true,
    keepsAnswering: true,
  });
  expect((await automations.requestChange(world.owner, 'rest', input)).requestId).toBe(
    review.requestId,
  );
  await expect(
    automations.decideChange(world.owner, review.requestId, { ...decision, live: 'finish' }),
  ).rejects.toMatchObject({ code: 'automation_choice_required' });
  const approved = { ...decision, live: 'finish', resumeLive: true } as const;
  const [left, right] = await Promise.all([
    automations.decideChange(world.owner, review.requestId, approved),
    automations.decideChange(world.owner, review.requestId, approved),
  ]);
  expect(left).toEqual(right);
  expect(left).toMatchObject({ state: 'removed', stopped: 0, live: 'finish' });
  expect(
    await db.owner`select id,number_id,agent_id from voice_agent_lines where detached_at is null`,
  ).toEqual(original);
  expect(
    await db.owner`select status,blocked_code from job_triggers where id=${trigger.id}`,
  ).toEqual([{ status: 'disabled', blocked_code: null }]);
  expect(
    await db.owner`select ignored_reason from job_delivery_receipts where plan_id=${follow.planId} and ignored_reason='discarded_by_admin'`,
  ).toHaveLength(1);
  const active = required(await world.engine.claim(world.workspaceId));
  expect(active.lease.jobId).toBe(required(existing).id);
  await wait(world, active.lease);
  expect(await spanning.finish()).toMatchObject({ outcome: 'answered' });
  expect(await (await inboundCall(world, other)).finish()).toMatchObject({ outcome: 'answered' });
  await world.jobs.sources.process(world.workspaceId);
  await world.jobs.sources.process(world.workspaceId);
  expect(await db.owner`select id from jobs where plan_id=${follow.planId}`).toEqual([existing]);
  const detail = await automations.detail(world.owner, 'rest', { target: input.target });
  expect(detail.voice?.followUps).toEqual([]);
  expect(detail.history?.items[0]?.receipt).toEqual(left);
  const attention = await listAutomations(world.sql, world.owner, automations.availability, {
    filter: 'attention',
    limit: 30,
  });
  expect(attention.items.map(({ ref }) => ref.id)).not.toContain(world.agentId);
  expect(world.dialer.place).not.toHaveBeenCalled();
});

it('refreshes removal when a previously empty category gains work and fences claims while cleanup is resumable', async () => {
  const world = await clinicWorkspace();
  await world.person('Dana', dana);
  const follow = await receptionistFollowUp(world);
  await follow.enable();
  const inFlight = await inboundCall(world);
  const first = await changeFollowUp(world, 'remove_follow_up');
  await inFlight.finish();
  await world.jobs.sources.process(world.workspaceId);
  await world.jobs.sources.process(world.workspaceId);
  await expect(
    first.automations.decideChange(world.owner, first.review.requestId, first.decision),
  ).rejects.toMatchObject({ code: 'automation_impact_changed' });
  expect(
    (await first.automations.status(world.owner, 'rest', first.review.requestId)).change?.state,
  ).toBe('stale');
  const claim = required(await world.engine.claim(world.workspaceId));
  const action = randomUUID(),
    nonce = randomUUID();
  await db.owner`insert into job_actions(id,workspace_id,job_id,first_run_id,intent_key,kind,operation,request_hash,
    request,status,effect_class,dispatch_nonce,dispatch_run_id,dispatch_fence,dispatch_state,created_by)
    values(${action},${world.workspaceId},${claim.lease.jobId},${claim.lease.runId},'admitted-fixture','tool','fixture',
      'digest','{}','pending','send',${nonce},${claim.lease.runId},${claim.lease.fence},'submitted',${db.owner.json(world.owner.actor)})`;
  await db.owner`insert into jobs(workspace_id,plan_id,plan_kind,version_id,key_mode,input,state,authority,
      started_by,expires_at,limits)
    select j.workspace_id,j.plan_id,j.plan_kind,j.version_id,'occurrence','{}','waiting',j.authority,
      j.started_by,now()+interval '1 day',j.limits from jobs j cross join generate_series(1,60) where j.id=${claim.lease.jobId}`;
  const { automations, input, review, decision } = await changeFollowUp(world, 'remove_follow_up');
  expect(review.change?.impact).toMatchObject({ live: 61, admitted: 1 });
  const approved = { ...decision, live: 'stop' } as const;
  const result = await automations.decideChange(world.owner, review.requestId, approved);
  expect(result).toMatchObject({ stopped: 50, state: 'removed' });
  expect((await automations.status(world.owner, 'rest', review.requestId)).change?.cleanup).toEqual(
    { stopped: 50, remaining: 11 },
  );
  await expect(world.engine.context(claim.lease)).rejects.toMatchObject({ code: 'stale_lease' });
  expect(await world.engine.claim(world.workspaceId)).toBeNull();
  // An existing extension child still takes this transaction lock when it reports its outcome.
  await inWorkspace(world.sql, world.workspaceId, (tx) => lockExtensionJobParent(tx, claim.lease));
  await inWorkspace(world.sql, world.workspaceId, (tx) =>
    resolveJobAction(tx, world.workspaceId, action, nonce, {
      status: 'done',
      result: { synthetic: true },
    }),
  );
  expect(await db.owner`select workspace_id from retainer_jobs_due(null,500)`).toContainEqual({
    workspace_id: world.workspaceId,
  });
  const restarted = new JobEngine(world.sql);
  await Promise.all([restarted.tick(world.workspaceId), restarted.tick(world.workspaceId)]);
  expect(await db.owner`select distinct state from jobs where plan_id=${follow.planId}`).toEqual([
    { state: 'stopped' },
  ]);
  expect(await db.owner`select status from job_actions where id=${action}`).toEqual([
    { status: 'done' },
  ]);
  expect((await automations.status(world.owner, 'rest', review.requestId)).change?.cleanup).toEqual(
    { stopped: 61, remaining: 0 },
  );
  await (await inboundCall(world)).finish();
  await world.jobs.sources.process(world.workspaceId);
  expect(
    await db.owner`select count(*)::int as n from jobs where plan_id=${follow.planId}`,
  ).toEqual([{ n: 61 }]);
  expect(await automations.decideChange(world.owner, review.requestId, approved)).toEqual(result);
  expect(
    await db.owner`select distinct status from job_triggers where plan_id=${follow.planId}`,
  ).toEqual([{ status: 'disabled' }]);
  const detail = await automations.detail(world.owner, 'rest', { target: input.target });
  expect(detail.voice?.followUps).toEqual([]);
  expect(world.dialer.place).not.toHaveBeenCalled();
});

it('blocks scoped Voice retirement when another member has dependent work and retains conversation history', async () => {
  const world = await clinicWorkspace({
    text: { secret: 'fake-text-secret', model: { provider: 'fake', model: 'text' } },
  });
  const automation = automationControls(world);
  const target = { kind: 'voice_agent', id: world.agentId } as const;
  const getChange = async (action: 'pause' | 'archive' | 'delete') => {
    const detail = await automation.detail(world.owner, 'rest', { target });
    return automation.requestChange(world.owner, 'rest', {
      target,
      component: { kind: 'voice_agent' },
      action,
      expectedRevision: detail.revision,
      idempotencyKey: randomUUID(),
    });
  };
  const before = await getChange('archive');
  expect(before.change?.impact.blockers).toContainEqual(
    expect.objectContaining({ code: 'voice_lines_attached' }),
  );
  const voiceOnly = await getChange('pause');
  expect(voiceOnly).toMatchObject({ applied: true, change: { impact: { channels: ['phone'] } } });
  await db.owner`update customer_numbers set whatsapp=true where id=${world.numberId}`;
  const paused = await automation.detail(world.owner, 'rest', { target });
  const resumed = await automation.requestChange(world.owner, 'rest', {
    target,
    component: { kind: 'voice_agent' },
    action: 'resume',
    expectedRevision: paused.revision,
    idempotencyKey: randomUUID(),
  });
  expect(resumed).toMatchObject({
    applied: true,
    change: { impact: { channels: ['phone', 'text'] } },
  });
  const call = await inboundCall(world);
  await call.finish();
  const person = await world.person('Hidden caller', '+12025550197');
  const hidden = await job(world, person);
  await unassignCustomerNumber(db.owner, clinic);
  const stranger = randomUUID();
  await db.owner`update job_plans set owner_user_id=${stranger} where id=${hidden.planId}`;
  const pending = await getChange('pause');
  expect(pending.change?.impact).toMatchObject({
    blockers: [{ code: 'other_automation_dependency' }],
  });
  expect(JSON.stringify(pending)).not.toContain(hidden.planId);
  expect(pending.change?.impact.channels).not.toContain('outbound');
  await db.owner`delete from job_plans where id=${hidden.planId}`;
  const archive = await getChange('archive');
  expect(archive).toMatchObject({ applied: true, change: { state: 'applied' } });
  const deletion = await getChange('delete');
  expect(deletion.change?.impact.blockers).toContainEqual(
    expect.objectContaining({ code: 'voice_history_retained' }),
  );
  expect(await db.owner`select id from customer_conversations where id=${call.id}`).toEqual([
    { id: call.id },
  ]);
  const attention = await listAutomations(world.sql, world.owner, automation.availability, {
    filter: 'attention',
    limit: 30,
  });
  expect(attention.items.map(({ ref }) => ref.id)).not.toContain(world.agentId);
});

it('purges an eligible private plan through the web runtime and erases only model traces owned by it', async () => {
  const world = await clinicWorkspace();
  const person = await world.person('Dana', dana);
  const running = await job(world, person);
  await world.jobs.stop(world.owner, running.jobId);
  const workspace = world.workspaceId;
  const ownedTrace = randomUUID();
  const retainedTrace = randomUUID();
  await db.owner`insert into model_calls(workspace_id,id,owner_kind,owner_id,attempt,provider,started_at,outcome)
    values (${workspace},${ownedTrace},'job',${running.lease.runId},1,'fixture',now(),'started'),
      (${workspace},${retainedTrace},'notes',${running.lease.runId},1,'fixture',now(),'started')`;
  const automation = automationControls(world);
  const target = { kind: 'job', id: running.jobId } as const;
  const finished = await automation.detail(world.owner, 'rest', { target });
  expect(finished.controls?.map(({ action }) => action)).toEqual(['archive']);
  const archive = await automation.requestChange(world.owner, 'rest', {
    ...required(finished.controls?.find(({ action }) => action === 'archive')),
    target,
    idempotencyKey: randomUUID(),
  });
  expect(archive).toMatchObject({ applied: true, change: { receipt: { state: 'archived' } } });
  const detail = await automation.detail(world.owner, 'rest', { target });
  expect(detail.controls?.map(({ action }) => action)).toEqual(['delete']);
  const review = await automation.requestChange(world.owner, 'rest', {
    ...required(detail.controls?.find(({ action }) => action === 'delete')),
    target,
    idempotencyKey: randomUUID(),
  });
  expect(review.change?.impact.inventory).toMatchObject({ jobs: 1, runs: 1, modelTraces: 1 });
  expect(
    await automation.decideChange(world.owner, review.requestId, {
      decision: 'approve',
      irreversible: true,
      impact: required(review.change).digest,
      expectedRevision: review.revision,
      idempotencyKey: randomUUID(),
    }),
  ).toMatchObject({ state: 'deleted' });
  expect(await db.owner`select id from model_calls where workspace_id=${workspace}`).toEqual([
    { id: retainedTrace },
  ]);
  expect(
    await db.owner`select id from records where workspace_id=${workspace} and id=${person}`,
  ).toEqual([{ id: person }]);
});

it('rechecks call follow-up when undoing a Voice edit brings back a version that cannot answer', async () => {
  const world = await clinicWorkspace();
  const follow = await receptionistFollowUp(world);
  const trigger = required(await follow.enable());
  // What the runtime does when the live version no longer fits the schema.
  await db.owner`update voice_agents set pause_reason='schema_changed' where id=${world.agentId}`;
  const automation = automationControls(world);
  const target = { kind: 'voice_agent', id: world.agentId } as const;
  const { revision } = await automation.detail(world.owner, 'rest', { target });
  const edit = await automation.prepare(
    world.owner,
    'rest',
    automationPrepareInput.parse({
      intent: 'edit',
      target,
      component: { kind: 'voice_agent' },
      expectedRevision: revision,
      idempotencyKey: randomUUID(),
      candidate: {
        kind: 'voice_agent',
        definition: { ...world.definition, instructions: 'Book the visit and confirm it.' },
      },
    }),
  );
  expect(edit).toMatchObject({ applied: true, undo: { id: edit.requestId } });
  const rule = () => db.owner`select status,blocked_code from job_triggers where id=${trigger.id}`;
  expect(await rule()).toEqual([{ status: 'enabled', blocked_code: null }]);
  await automation.undo(world.owner, 'rest', edit.requestId);
  expect(await rule()).toEqual([{ status: 'blocked', blocked_code: 'voice_changed' }]);
});

it('archives an unpublished Voice without offering an undo that cannot restore a version', async () => {
  const world = await clinicWorkspace();
  const id = randomUUID();
  await db.owner`insert into voice_agents(id,workspace_id,name) values(${id},${world.workspaceId},'Unpublished reception')`;
  const automation = automationControls(world);
  const target = { kind: 'voice_agent', id } as const;
  const detail = await automation.detail(world.owner, 'rest', { target });
  const archived = await automation.requestChange(world.owner, 'rest', {
    ...required(detail.controls?.find(({ action }) => action === 'archive')),
    target,
    idempotencyKey: randomUUID(),
  });
  expect(archived.applied).toBe(true);
  expect(archived.undo).toBeUndefined();
  expect(await db.owner`select pause_reason from voice_agents where id=${id}`).toEqual([
    { pause_reason: 'archived' },
  ]);
});

it('deletes an unused Voice and its drafts while keeping its detached number', async () => {
  const world = await clinicWorkspace();
  await unassignCustomerNumber(db.owner, clinic);
  const automation = automationControls(world);
  const target = { kind: 'voice_agent', id: world.agentId } as const;
  const detail = await automation.detail(world.owner, 'rest', { target });
  const review = await automation.requestChange(world.owner, 'rest', {
    ...required(detail.controls?.find(({ action }) => action === 'delete')),
    target,
    idempotencyKey: randomUUID(),
  });
  expect(review.change?.impact.inventory).toMatchObject({
    versions: 1,
    proposals: 1,
    detachedLines: 1,
  });
  expect(
    await automation.decideChange(world.owner, review.requestId, {
      decision: 'approve',
      irreversible: true,
      impact: required(review.change).digest,
      expectedRevision: review.revision,
      idempotencyKey: randomUUID(),
    }),
  ).toMatchObject({ state: 'deleted' });
  expect(
    await db.owner`select id from voice_agents where workspace_id=${world.workspaceId}`,
  ).toEqual([]);
  expect(
    await db.owner`select id from customer_numbers where workspace_id=${world.workspaceId}`,
  ).toEqual([{ id: world.numberId }]);
});

it('sends a fenced WhatsApp template only to the focus family', async () => {
  const world = await whatsappWorld();
  const focus = await world.person('Fictional patient', dana);
  const outside = await world.person('Other patient', '+972525555559');
  const j = await job(world, focus, { ...world.options, fence: { family: [] } });
  await expect(world.message(j.lease, outside)).rejects.toMatchObject({ code: 'job_family_fence' });
  expect(world.send).not.toHaveBeenCalled();
  await expect(world.message(j.lease, focus)).resolves.toMatchObject({ status: 'done' });
  expect(world.send).toHaveBeenCalledOnce();
});

it('calls only the focus family from a fenced job, on a number saved on the record', async () => {
  const world = await clinicWorkspace();
  const focus = await world.person('Fictional patient', dana);
  const outside = await world.person('Other patient', '+972525555559');
  const j = await job(world, focus, { fence: { family: [] } });
  await expect(place(world, j.lease, outside)).rejects.toMatchObject({ code: 'job_family_fence' });
  expect(world.dialer.place).not.toHaveBeenCalled();
  await expect(
    place(world, j.lease, focus, { number: '+972525555559' }, 'elsewhere'),
  ).resolves.toMatchObject({ status: 'failed', errorCode: 'call_no_number' });
  expect(world.dialer.place).not.toHaveBeenCalled();
  await expect(place(world, j.lease, focus)).resolves.toMatchObject({ status: 'done' });
  expect(world.dialer.place).toHaveBeenCalledOnce();
});

it('gives a live conversation the assignment its agent already has for the caller', async () => {
  const world = await clinicWorkspace();
  const focus = await world.person('Dana', dana);
  const j = await job(world, focus, { shared: true });
  await wait(world, j.lease);
  // Another agent's or nobody's plan says nothing about this agent's work.
  expect((await inboundCall(world)).claim.session.instructions).not.toContain('"assignment":');
  await db.owner`update job_plans set agent_id=${world.agentId} where id=${j.planId}`;
  await db.owner`update customer_conversations set status='ended',ended_at=now()-interval '2 hours'
    where workspace_id=${world.workspaceId}`;
  const known = (await inboundCall(world)).claim.session.instructions;
  expect(known).toContain('"assignment":');
  expect(known).toContain('Book a visit');
  expect(known).toContain('Look again');
  // Someone else hears nothing about it.
  await world.person('Other', '+12025550188');
  const other = (await inboundCall(world, '+12025550188')).claim.session.instructions;
  expect(other).not.toContain('"assignment":');
});

it('gives every agent turn of an owned plan the live instructions of its agent', async () => {
  const world = await clinicWorkspace();
  const focus = await world.person('Dana', dana);
  const j = await job(world, focus, { shared: true });
  const core = () =>
    inWorkspace(world.sql, world.workspaceId, async (tx) => {
      const agent = await jobAgent(tx, world.workspaceId, j.jobId);
      return agent && agentCore(agent.definition, agent.work);
    });
  expect(await core()).toBeUndefined();
  await db.owner`update job_plans set agent_id=${world.agentId} where id=${j.planId}`;
  expect(await core()).toContain(world.definition.instructions);
  expect(await core()).toContain('Book a visit');
  // A call opens with the same words as the visit, so one edit changes both.
  expect((await inboundCall(world)).claim.session.instructions).toContain(await core());
  await db.owner`update voice_agent_versions set definition=jsonb_set(definition,'{instructions}','"Be brief."')
    where agent_id=${world.agentId}`;
  expect(await core()).toContain('Be brief.');
  // Without its plan the agent has no goal, and still works.
  await db.owner`update job_plans set status='archived' where id=${j.planId}`;
  const goal = await inWorkspace(world.sql, world.workspaceId, (tx) =>
    agentGoal(tx, world.workspaceId, world.agentId),
  );
  expect(goal).toBeUndefined();
});

/** A live assignment: a job of the plan that belongs to the world's agent. */
async function assignment(world: World, focus: string, options: PlanOptions = {}) {
  const j = await job(world, focus, { shared: true, fence: { family: [] }, ...options });
  await db.owner`update job_plans set agent_id=${world.agentId} where id=${j.planId}`;
  return j;
}
const heard = (jobId: string) =>
  db.owner<{ event: string }[]>`select payload->>'recordId' as event from job_inbox
    where job_id=${jobId} and kind='event' order by seq`;

it('tells the assignment about a call and a chat the person started, once, with or without a wake rule', async () => {
  const world = await clinicWorkspace({
    text: { secret: 'fake-text-secret', model: { provider: 'fake', model: 'text' } },
  });
  const focus = await world.person('Dana', dana);
  const other = await world.person('Other', '+12025550188');
  const j = await assignment(world, focus);
  await wait(world, j.lease);
  const sources = new JobSources(world.sql);
  // The plan has no rule at all, and the person was never called.
  const first = await inboundCall(world);
  const [one, replay] = await Promise.all([first.finish(), first.finish()]);
  expect(replay).toEqual(one);
  await (await inboundCall(world, '+12025550188')).finish();
  expect(await heard(j.jobId)).toEqual([{ event: one.eventId }]);

  const [event] = await db.owner<{ id: string }[]>`select id from object_types
    where workspace_id=${world.workspaceId} and name_singular='conversation'`;
  await world.jobs.createTrigger(world.owner, j.planId, {
    expectedVersionId: j.version.id,
    mode: 'wake',
    source: { kind: 'record_event', objectTypeId: required(event).id },
  });
  const [line] = await db.owner<{ id: string }[]>`select id from voice_agent_lines
    where agent_id=${world.agentId}`;
  const open = await world.conversations.admitPublished(
    world.workspaceId,
    world.agentId,
    'text',
    dana,
    required(line).id,
  );
  const chat = await world.conversations.claim(open.id, open.admission, 'fake-text-secret');
  const two = await world.conversations.finish(open.id, chat.token, {
    outcome: 'answered',
    summary: 'They want to cancel.',
    transcript: [],
  });
  await sources.process(world.workspaceId);
  await sources.process(world.workspaceId);
  expect(await heard(j.jobId)).toEqual([{ event: one.eventId }, { event: two.eventId }]);
  // It is due now, not when its timer ends.
  expect(await world.engine.claim(world.workspaceId, j.jobId)).not.toBeNull();
  expect(await db.owner`select id from jobs where focus_record_id=${other}`).toEqual([]);
});

it('tells the assignment about a call from someone linked to its person', async () => {
  const world = await clinicWorkspace();
  const { objects } = await world.agents.capabilities(world.owner);
  const link = required(
    required(objects.find(({ name }) => name === 'person')).fields.find(
      ({ name }) => name === 'company',
    ),
  );
  const focus = (await createRecord(world.sql, world.owner, 'company', { name: 'Family' })).id;
  await createRecord(world.sql, world.owner, 'person', {
    name: { first: 'Parent' },
    company: focus,
    phones: { primary: { number: dana } },
  });
  const agentId = await world.publish({
    ...world.definition,
    name: 'Family agent',
    records: { ...world.definition.records, links: [link.id] },
  });
  await db.owner`update voice_agent_lines set agent_id=${agentId}`;
  const family = { ...world, agentId };
  const [people] = await db.owner<{ key: string }[]>`select f.key from fields f
    join object_types o on o.id=f.object_type_id where o.workspace_id=${world.workspaceId}
      and o.name_singular='company' and f.name='people'`;
  const j = await assignment(family, focus, { fence: { family: [required(people).key] } });
  await wait(family, j.lease);
  const call = await inboundCall(family);
  expect(call.claim.session.instructions).toContain('"assignment":');
  const { eventId } = await call.finish();
  // The event links only the caller, and the fence lets the assignment read it.
  expect(
    await db.owner`select record_id from event_links where event_id=${eventId} and record_id=${focus}`,
  ).toEqual([]);
  expect(await heard(j.jobId)).toEqual([{ event: eventId }]);
  const next = required(await family.engine.claim(family.workspaceId, j.jobId));
  const { deliveries: batch } = await family.broker.context(next.lease);
  expect(batch).toEqual([
    expect.objectContaining({ kind: 'event', payload: { recordId: eventId } }),
  ]);
});

it('tells every assignment it was shown about a call back, once each', async () => {
  const world = await clinicWorkspace();
  const caller = await world.person('Dana', dana);
  const sibling = await world.person('Twin', dana);
  const called = await assignment(world, caller);
  const { jobId: other } = await startJob(world, called, sibling);
  await place(world, called.lease, caller);
  await (await answer(world)).done();
  await wait(world, called.lease);
  const back = await inboundCall(world);
  const [{ eventId }] = await Promise.all([back.finish(), back.finish()]);
  expect((await deliveries(called.jobId)).map(({ payload }) => payload.direction)).toEqual([
    'outbound',
    'inbound',
  ]);
  expect(await heard(called.jobId)).toEqual([]);
  expect(await heard(other)).toEqual([{ event: eventId }]);
});

it('does not tell an assignment twice when its plan also starts on incoming calls', async () => {
  const world = await clinicWorkspace();
  const contact = await world.person('Dana', dana);
  const followUp = await receptionistFollowUp(world);
  await followUp.enable();
  const sources = new JobSources(world.sql);
  await (await inboundCall(world)).finish();
  await sources.process(world.workspaceId);
  await sources.process(world.workspaceId);
  const [started] = await db.owner<{ id: string }[]>`select id from jobs
    where plan_id=${followUp.planId} and focus_record_id=${contact}`;
  const jobId = required(started).id;
  await db.owner`update job_plans set agent_id=${world.agentId} where id=${followUp.planId}`;
  const before = (await heard(jobId)).length;
  const { eventId } = await (await inboundCall(world)).finish();
  await sources.process(world.workspaceId);
  await sources.process(world.workspaceId);
  expect((await heard(jobId)).slice(before)).toEqual([{ event: eventId }]);
});

it('dials nobody when the number or the person changed after the call was reserved', async () => {
  const world = await clinicWorkspace();
  const focus = await world.person('Dana', dana);
  const reserve = async (j: Awaited<ReturnType<typeof job>>) =>
    inWorkspace(world.sql, world.workspaceId, (tx) =>
      world.calls.enqueue(tx, j.lease, {
        kind: 'call',
        operation: JOB_CALL_OPERATION,
        intent: { scope: 'job', step: 'call', item: 'first' },
        input: { object: 'person', id: focus, goal: 'Book a visit' },
      } as JobEffectRequest),
    );
  const failed = async (id: string) =>
    (
      await db.owner`select a.error_code,c.status from job_actions a
        join customer_conversations c on c.job_action_id=a.id where a.id=${id}`
    )[0];
  const moved = await assignment(world, focus);
  const first = await reserve(moved);
  await patchRecord(world.sql, world.owner, focus, { values: { phones: '+12025550177' } });
  expect(await world.calls.dispatch(moved.lease, first.id)).toBe('failed');
  expect(await failed(first.id)).toMatchObject({ error_code: 'call_recipient_changed' });
  expect(world.dialer.place).not.toHaveBeenCalled();
});

it('holds an assignment while its agent is paused, whatever paused it', async () => {
  const world = await clinicWorkspace();
  const focus = await world.person('Dana', dana);
  const j = await assignment(world, focus);
  const due = async () =>
    (await db.owner`select workspace_id from retainer_jobs_due(null,500)`).length;
  // The agent broke during the run: it was not paused by a person, so nothing fenced the run.
  await db.owner`update voice_agents set pause_reason='schema_changed' where id=${world.agentId}`;
  await expect(place(world, j.lease, focus)).rejects.toMatchObject({ code: 'stale_lease' });
  expect(world.dialer.place).not.toHaveBeenCalled();
  // Its report counts for nothing either, and the batch is handed out again on resume.
  await expect(wait(world, j.lease)).rejects.toMatchObject({ code: 'stale_lease' });
  // Publishing a repaired version leaves the agent paused for its person to resume.
  await db.owner`update voice_agents set pause_reason='admin' where id=${world.agentId}`;
  await world.agents.pause(world.owner, world.agentId, false);
  await world.engine.tick(world.workspaceId, 50);
  const again = required(await world.engine.claim(world.workspaceId, j.jobId));
  expect(again.deliveries.map(({ kind }) => kind)).toEqual(['start']);
  await wait(world, again.lease);

  await db.owner`update jobs set timer_at=now()-interval '1 minute' where id=${j.jobId}`;
  expect(await due()).toBe(1);
  await world.agents.pause(world.owner, world.agentId, true);
  expect(await due()).toBe(0);
  await world.engine.tick(world.workspaceId, 50);
  expect(await world.engine.claim(world.workspaceId, j.jobId)).toBeNull();
  await world.agents.pause(world.owner, world.agentId, false);
  await world.engine.tick(world.workspaceId, 50);
  const next = required(await world.engine.claim(world.workspaceId, j.jobId));

  // A person's pause also stops the run in flight. Resuming the agent resumes its plan too.
  await world.agents.pause(world.owner, world.agentId, true);
  await expect(place(world, next.lease, focus)).rejects.toMatchObject({ code: 'stale_lease' });
  await db.owner`update job_plans set status='paused',paused_reason='admin' where id=${j.planId}`;
  await world.agents.pause(world.owner, world.agentId, false);
  expect(await db.owner`select status,paused_reason from job_plans where id=${j.planId}`).toEqual([
    { status: 'active', paused_reason: null },
  ]);
  await world.engine.tick(world.workspaceId, 50);
  expect(await world.engine.claim(world.workspaceId, j.jobId)).not.toBeNull();
});

it('neither calls nor answers on a phone that is turned off, and leaves other channels alone', async () => {
  const world = await clinicWorkspace();
  const focus = await world.person('Dana', dana);
  const j = await assignment(world, focus);
  const off = (channels: string[]) =>
    db.owner`update voice_agents set channels_off=${channels}::text[] where id=${world.agentId}`;
  await off(['phone']);
  const refused = await place(world, j.lease, focus);
  expect(refused).toMatchObject({ status: 'failed', errorCode: 'channel_off' });
  expect(world.dialer.place).not.toHaveBeenCalled();
  expect(await db.owner`select send_count from jobs where id=${j.jobId}`).toEqual([
    { send_count: 0 },
  ]);
  expect(
    await world.conversations.admitPhone({
      to: clinic,
      from: dana,
      callSid: sid(),
      key: 'fixture',
    }),
  ).toBeNull();
  // The person who called is not lost: it is logged like any call nobody took.
  expect(
    await db.owner`select outcome from customer_conversations where direction='inbound'`,
  ).toEqual([{ outcome: 'missed' }]);
  // The same step goes out once the phone is on again, and email being off does not matter to it.
  await off(['email', 'whatsapp']);
  expect(await place(world, j.lease, focus)).toMatchObject({ status: 'done' });
  await inboundCall(world, '+12025550188');
  await expect(off(['fax'])).rejects.toThrow('voice_agents_channels_off');
});

it('does not dial a call that was waiting when the phone was turned off', async () => {
  const world = await clinicWorkspace();
  const person = await world.person('Dana', dana);
  const j = await job(world, person);
  const action = await inWorkspace(world.sql, world.workspaceId, (tx) =>
    world.calls.enqueue(tx, j.lease, {
      kind: 'call',
      operation: JOB_CALL_OPERATION,
      intent: { scope: 'job', step: 'call', item: 'first' },
      input: { object: 'person', id: person, goal: 'Book.' },
    }),
  );
  await db.owner`update voice_agents set channels_off='{phone}' where id=${world.agentId}`;
  expect(await world.calls.dispatch(j.lease, action.id)).toBe('failed');
  expect(world.dialer.place).not.toHaveBeenCalled();
  // It costs the job no send, and the number is free again.
  expect(
    await db.owner`select a.error_code,j.send_count,c.status from job_actions a
      join jobs j on j.id=a.job_id join customer_conversations c on c.job_action_id=a.id
      where a.id=${action.id}`,
  ).toEqual([{ error_code: 'channel_off', send_count: 0, status: 'ended' }]);
});

it('writes no WhatsApp from a number whose agent has it turned off', async () => {
  const world = await whatsappWorld();
  const person = await world.person('Dana', dana);
  // The plan is not the agent's own: it only writes from the agent's number.
  const j = await job(world, person, world.options);
  await db.owner`update voice_agents set channels_off='{whatsapp}' where id=${world.agentId}`;
  expect(await world.message(j.lease, person)).toMatchObject({ errorCode: 'channel_off' });
  await db.owner`update voice_agents set channels_off='{}' where id=${world.agentId}`;
  await db.owner`update job_plans set channels_off='{whatsapp}' where id=${j.planId}`;
  expect(await world.message(j.lease, person)).toMatchObject({ errorCode: 'channel_off' });
  expect(world.send).not.toHaveBeenCalled();
  await db.owner`update job_plans set channels_off='{}' where id=${j.planId}`;
  expect(await world.message(j.lease, person)).toMatchObject({ status: 'done' });
});

it('gives an agent one plan of its own, also when two are made at once', async () => {
  const world = await clinicWorkspace();
  const insert = (workspace = world.workspaceId, kind = 'shared') =>
    db.owner`insert into job_plans(workspace_id,kind,agent_id,owner_user_id,created_by)
      values(${workspace},${kind},${world.agentId},${kind === 'one_off' ? world.owner.userId : null},'{}') returning id`;
  const results = await Promise.allSettled([insert(), insert()]);
  expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
  expect(results.find(({ status }) => status === 'rejected')).toMatchObject({
    reason: { constraint_name: 'job_plans_agent_uq' },
  });
  await db.owner`update job_plans set status='archived' where agent_id=${world.agentId}`;
  await insert();
  await expect(insert(world.workspaceId, 'one_off')).rejects.toThrow('job_plans_agent_shared');
  const elsewhere = await clinicWorkspace().catch(() => undefined);
  if (elsewhere) await expect(insert(elsewhere.workspaceId)).rejects.toThrow('job_plans_agent_fk');
});
