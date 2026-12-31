import { createHash, randomUUID } from 'node:crypto';
import {
  type AgentCapability,
  type CustomerAction,
  GOOGLE_CALENDAR_REGISTRATION_ID,
  JOB_SDK_VERSION,
  type JobPlanVersionInput,
  type VoiceAgentDefinition,
  voiceAgentDefinition,
} from '@retainer/shared';
import { expect, it, vi } from 'vitest';
import { jobRules } from '../../src/agents/rules.js';
import { jobToolBinding, jobToolGrant, jobToolReady } from '../../src/agents/tool-contracts.js';
import { createJobsApi } from '../../src/api/routes/jobs-service.js';
import { createApiKey } from '../../src/auth/keys.js';
import type { Caller } from '../../src/caller.js';
import { recentSends } from '../../src/db/agent-work.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { inWorkspace, lockSchemaShared } from '../../src/db/tx.js';
import { validateInput } from '../../src/extension-runtime/queue.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { JOB_AGENT_TOOL_NAMES } from '../../src/job-runtime/agent-tool-names.js';
import { JobEngine } from '../../src/job-runtime/engine.js';
import type { JobLease } from '../../src/job-runtime/types.js';
import { JobActionBroker } from '../../src/jobs/action-broker.js';
import {
  enqueueJobAgent,
  jobAgentTool,
  jobAgentWorker,
  reservedToolNames,
} from '../../src/jobs/agent-bridge.js';
import { jobPageLinks } from '../../src/jobs/page-links.js';
import { jobRecordActions } from '../../src/jobs/record-actions.js';
import { Jobs } from '../../src/jobs/service.js';
import {
  assignCustomerNumber,
  setCustomerNumberWhatsApp,
} from '../../src/operator/customer-numbers.js';
import { changeWhatsAppTemplate } from '../../src/operator/whatsapp-templates.js';
import { createPage, listPageLinks, publishPage, sharePage } from '../../src/pages/service.js';
import { createRecord, mergeRecord, patchRecord } from '../../src/records/service.js';
import { getSchema } from '../../src/schema/compiled.js';
import { runSchemaChange } from '../../src/schema-engine/engine.js';
import { CustomerActions } from '../../src/voice-agents/actions.js';
import { AssignmentCapabilities } from '../../src/voice-agents/assignment.js';
import { agentCapabilities } from '../../src/voice-agents/availability.js';
import { CustomerConversations } from '../../src/voice-agents/conversation.js';
import { readCustomerConversation } from '../../src/voice-agents/detail.js';
import { VoiceAgents } from '../../src/voice-agents/service.js';
import { OutboundWhatsApp } from '../../src/voice-agents/whatsapp-outbound.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { agentCaller, workspaceWithMembers } from '../helpers/members.js';

const db = useTestDatabase();
const secret = 'shared-capabilities-voice-secret';
const pagesOrigin = 'https://pages.invalid';
const phone = '+12025550144';
const source =
  "export async function main() { return { ending: { kind: 'finish', outcome: 'Done' }, notes: {}, log: '', changed: false }; }";
const noGuard = async () => {};
let clinics = 0;

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('fixture value missing');
  return value;
}

/** A clinic, its agent with one list of capabilities, Dana's family and another one. */
async function clinic(
  change: (
    actions: CustomerAction[],
    schema: {
      object: (name: string) => { id: string; field: (name: string) => string };
      member: string;
    },
  ) => CustomerAction[] = (a) => a,
) {
  const { workspaceId, boss } = await workspaceWithMembers(db.owner, {
    name: 'Shared capabilities',
    template: 'clinic',
  });
  const token = randomUUID();
  await db.owner`insert into sessions(token,user_id,expires_at)
    values(${token},${boss.id},now()+interval '1 hour')`;
  const owner = {
    workspaceId,
    userId: boss.id,
    actor: { type: 'user', id: boss.id },
    scopes: ['read', 'write', 'admin'],
    person: { id: boss.id, name: boss.name, check: { kind: 'session', token } },
  } satisfies Caller;
  const sql = db.connect({ role: RUNTIME_ROLE });
  const host = { sql, origin: pagesOrigin };
  const page = (
    await createPage(host, owner, {
      title: 'Proposal',
      html: '<p id="name"></p>',
      object: 'patient',
      fields: ['name'],
    })
  ).id;
  await publishPage(host, owner, page, 1);
  const consent = randomUUID();
  await inWorkspace(sql, workspaceId, async (tx) => {
    const person = required((await getSchema(tx, workspaceId)).objectsByName.get('patient'));
    await runSchemaChange(tx, {
      ...owner,
      operations: [
        {
          op: 'create_field',
          object: required(person.state.universalId),
          field: {
            universalId: consent,
            name: 'whatsappConsent',
            label: 'WhatsApp consent',
            type: 'boolean',
          },
        },
      ],
    });
  });
  const provider = {
    lookup: vi.fn(async () => ({
      name: 'proposal_ready',
      language: 'en',
      body: 'Hello {{1}}, your proposal: {{2}} is ready.',
      variables: ['1', '2'],
      buttons: [],
    })),
    send: vi.fn(async () => ({ messageSid: `SM${'a'.repeat(32)}`, status: 'queued' })),
  };
  const { template } = await changeWhatsAppTemplate(db.owner, workspaceId, {
    add: `HX${'a'.repeat(32)}`,
    provider,
  });
  const agents = new VoiceAgents(sql, {
    accounts: false,
    speechAvailable: false,
    catalog: new ExtensionCatalog().runtime,
    voice: { secret, origin: 'https://voice.invalid', model: { provider: 'fake', model: 'voice' } },
    pagesOrigin,
    templateSender: provider,
    twilio: { accountSid: `AC${'a'.repeat(32)}`, authToken: 'synthetic' },
  });
  const { objects } = await agents.capabilities(owner);
  const object = (name: string) => {
    const found = required(objects.find((entry) => entry.name === name));
    return {
      id: found.id,
      field: (field: string) => required(found.fields.find((entry) => entry.name === field)).id,
    };
  };
  const patient = object('patient');
  const appointment = object('appointment');
  const task = object('task');
  const all: CustomerAction[] = [
    {
      kind: 'read',
      name: 'read_patient',
      description: 'Read a patient',
      object: patient.id,
      fields: [patient.field('name')],
    },
    {
      kind: 'list',
      name: 'list_appointments',
      description: 'Current appointments',
      object: appointment.id,
      fields: [appointment.field('title'), appointment.field('status')],
    },
    {
      kind: 'list',
      name: 'list_tasks',
      description: 'Current tasks',
      object: task.id,
      fields: [task.field('title')],
    },
    {
      kind: 'update',
      name: 'rename_task',
      description: 'Change a task title',
      object: task.id,
      values: { [task.field('title')]: { source: 'caller', argument: 'title', type: 'string' } },
    },
    // Two uses of one operation, with different fixed values.
    ...(['Consultation', 'Checkup'] as const).map(
      (title): CustomerAction => ({
        kind: 'create',
        name: `book_${title.toLowerCase()}`,
        description: `Book a ${title}`,
        object: appointment.id,
        values: {
          [appointment.field('title')]: { source: 'fixed', value: title },
          [appointment.field('startsAt')]: { source: 'caller', argument: 'time', type: 'datetime' },
          [appointment.field('patient')]: { source: 'record', argument: 'patient' },
        },
      }),
    ),
    {
      kind: 'remember',
      name: 'remember_patient',
      description: 'Save a fact',
      object: patient.id,
    },
    { kind: 'conversations', name: 'past_conversations', description: 'Earlier conversations' },
    { kind: 'web_search', name: 'web_search', description: 'Find an imaging center.' },
    {
      kind: 'page_link',
      name: 'proposal_link',
      description: 'Make a proposal link',
      page,
      inputs: { record: { source: 'record', argument: 'patient' } },
    },
    {
      kind: 'update',
      name: 'change_phone',
      description: 'Change the phone',
      object: patient.id,
      values: { [patient.field('phones')]: { source: 'caller', argument: 'phone', type: 'phone' } },
    },
    {
      kind: 'whatsapp_send',
      name: 'send_proposal',
      description: 'Send the proposal link',
      object: patient.id,
      template,
      consent,
      variables: { 1: { contactName: true }, 2: { argument: 'url' } },
    },
    { kind: 'end', name: 'end', description: 'End the call' },
  ];
  const definition = voiceAgentDefinition.parse({
    name: 'Coordinator',
    instructions: 'Help the patient.',
    language: 'English',
    knowledge: '',
    event: object('conversation').id,
    voice: { greeting: 'Hello', style: 'Short.' },
    text: { style: 'Short.' },
    records: {
      match: [patient.field('phones')],
      links: [patient.field('appointments'), patient.field('tasks')],
      brief: [patient.field('name')],
    },
    actions: change(all, { object, member: boss.id }),
  });
  const publish = async (
    next: VoiceAgentDefinition,
    target?: { id: string; expectedVersionId: string | null },
  ) => {
    const proposal = await inWorkspace(sql, workspaceId, async (tx) => {
      await lockSchemaShared(tx, workspaceId);
      return agents.propose(tx, owner, next, target);
    });
    const { versionId } = await agents.publish(owner, proposal.id, proposal.updatedAt);
    return { id: proposal.id, versionId };
  };
  const agent = await publish(definition);
  const line = `+1202555${String(1000 + clinics++)}`;
  await assignCustomerNumber(db.owner, {
    workspace: workspaceId,
    confirmWorkspace: workspaceId,
    agent: agent.id,
    number: line,
    providerId: `PN${randomUUID().replaceAll('-', '')}`,
  });
  await setCustomerNumberWhatsApp(db.owner, line, true);
  const [assigned] = await db.owner<
    { id: string }[]
  >`select id from voice_agent_lines where agent_id=${agent.id}`;
  const record = async (name: string, values: Record<string, unknown>) =>
    // Written by an agent: a person's own value would send the agent's changes to review.
    (await createRecord(sql, agentCaller(workspaceId), name, values)).id;
  const dana = await record('patient', {
    name: { first: 'Dana' },
    phones: { primary: { number: phone } },
    whatsappConsent: true,
  });
  const noa = await record('patient', { name: { first: 'Noa' } });
  const book = (title: string, person: string) =>
    record('appointment', { title, patient: person, startsAt: '2030-01-02T09:00:00Z' });
  const visit = await book('First visit', dana);
  const otherVisit = await book('Noa visit', noa);
  const call = await record('task', { title: 'Call Dana', patient: dana });
  await record('task', { title: 'Call Noa', patient: noa });
  const conversations = new CustomerConversations(agents);
  const actions = new CustomerActions(conversations);
  const talk = async (number: string | undefined = phone) => {
    const open = await conversations.admitPublished(
      workspaceId,
      agent.id,
      'voice',
      number,
      required(assigned).id,
    );
    const claim = await conversations.claim(open.id, open.admission, secret);
    return {
      id: open.id,
      session: claim.session,
      run: (name: string, input: Record<string, unknown> = {}, key: string = randomUUID()) =>
        actions.run(open.id, claim.token, name, key, input),
      finish: () =>
        conversations.finish(open.id, claim.token, {
          outcome: 'answered',
          summary: 'They talked.',
          transcript: [],
        }),
    };
  };
  return {
    workspaceId,
    owner,
    sql,
    host,
    page,
    agents,
    agent,
    definition,
    publish,
    patient,
    dana,
    noa,
    visit,
    otherVisit,
    call,
    book,
    talk,
    provider,
    line,
  };
}
type World = Awaited<ReturnType<typeof clinic>>;

/** One claimed run of the agent's own plan, about Dana. The plan itself grants nothing. */
async function assignment(world: World, fenced = true) {
  const { workspaceId, owner, sql } = world;
  const jobs = new Jobs(sql, { approvalSecret: 'shared-capabilities-approval-secret' });
  const api = createJobsApi(sql, jobs, {
    catalog: new ExtensionCatalog().runtime,
    agent: true,
    model: false,
  });
  const engine = new JobEngine(sql, 'shared-capabilities-ending-secret');
  const unavailable = async () => {
    throw new Error('this job has no tools');
  };
  const whatsapp = new OutboundWhatsApp(
    sql,
    world.agents,
    world.provider,
    'https://retainer.invalid',
    jobRules,
  );
  const broker = new JobActionBroker({
    sql,
    engine,
    tool: { enqueue: unavailable, retry: unavailable },
    recordWrite: jobRecordActions(sql),
    pageLink: jobPageLinks(sql, pagesOrigin),
    whatsapp,
    agent: { enqueue: enqueueJobAgent },
  });
  const definition: JobPlanVersionInput = {
    name: 'Accompany the patient',
    goal: 'Accompany the patient',
    completionCriteria: 'Done',
    source,
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    grantCeiling: {
      records: [],
      ...(fenced && { fence: { family: [] } }),
      model: true,
      tools: [],
    },
    limits: { maxRuns: 5, maxDays: 1, maxSends: 5, runSeconds: 60 },
    intentSteps: { visit: { scope: 'batch', operation: 'agent.turn' } },
  };
  const plan = await jobs.createPlan(owner, 'shared');
  const version = await jobs.createVersion(owner, plan.id, definition);
  await jobs.recordValidation(workspaceId, plan.id, version.id, {
    status: 'valid',
    sourceDigest: version.source_digest,
    sdkVersion: version.sdk_version,
    artifact: {
      sdkVersion: JOB_SDK_VERSION,
      sourceDigest: version.source_digest,
      sdkDigest: 'a'.repeat(64),
      compiledDigest: createHash('sha256').update(source).digest('hex'),
      javascript: source,
    },
  });
  await db.owner`update job_plans set agent_id=${world.agent.id} where id=${plan.id}`;
  await jobs.approveVersion(owner, plan.id, version.id, null);
  const input = { expectedVersionId: version.id, input: {}, focusRecordId: world.dana };
  const approval = await api.prepare(owner, plan.id, input);
  const started = await jobs.start(
    owner,
    plan.id,
    { ...input, approvalProof: approval.approvalProof },
    randomUUID(),
  );
  const run = required(await engine.claim(workspaceId, required(started.jobId)));
  const lease: JobLease = run.lease;
  const capabilities = new AssignmentCapabilities(
    sql,
    world.agents,
    { ready: jobToolReady, grant: jobToolGrant, binding: jobToolBinding },
    broker,
  );
  return {
    jobId: required(started.jobId),
    planId: plan.id,
    run,
    broker,
    capabilities,
    dispatch: (id: string) => whatsapp.dispatch(lease, id),
    offer: () => inWorkspace(sql, workspaceId, (tx) => capabilities.offer(tx, lease)),
    use: async (name: string, input: Record<string, unknown> = {}) => {
      // Pinned when the visit began, as its turn's tools are.
      const { versionId } = world.agent;
      const used = await capabilities.use(lease, { name, versionId }, input, noGuard);
      // Whatever works must also fit the arguments the agent is shown.
      const tools = await inWorkspace(sql, workspaceId, (tx) => capabilities.offer(tx, lease));
      const tool = tools.find((entry) => entry.name === name);
      if (tool?.kind === 'retainer') validateInput(tool.inputSchema, input);
      return used;
    },
  };
}

const output = (result: Awaited<ReturnType<Awaited<ReturnType<typeof assignment>>['use']>>) =>
  required('output' in result ? result.output : result.effect.result) as Record<string, any>;

it('offers one list of capabilities in calls and in assignments, or says why not', async () => {
  const world = await clinic();
  const talk = await world.talk();
  const job = await assignment(world);
  const live = talk.session.tools.map(({ name }) => name);
  expect(talk.session.instructions).toContain('You can search the web with web_search');
  const work = (await job.offer()).map(({ name }) => name);
  const status = await inWorkspace(world.sql, world.workspaceId, async (tx) =>
    agentCapabilities(
      tx,
      world.workspaceId,
      await getSchema(tx, world.workspaceId),
      world.agent.id,
      world.definition,
      true,
    ),
  );
  const at = (place: string) =>
    status
      .filter(({ where }) => where.find((w) => w.place === place)?.available)
      .map((c) => c.name);
  // What the status page says is what each engine offers.
  expect(live.sort()).toEqual(at('phone').sort());
  expect(work.sort()).toEqual(at('assignments').sort());
  const missing = status.flatMap(({ name, where }) =>
    where.flatMap(({ place, reason }) => (reason ? [`${name} ${place} ${reason}`] : [])),
  );
  expect(missing).toEqual([
    'change_phone assignments contact_details',
    'end whatsapp active_call_only',
    'end assignments active_call_only',
  ]);
  // The same capability takes the same arguments in both.
  const tools = await job.offer();
  for (const tool of talk.session.tools) {
    const other = tools.find(({ name }) => name === tool.name);
    // The provider's own search takes no arguments from us.
    if (!other || other.kind === 'web_search') continue;
    const properties = (schema: unknown) =>
      Object.keys((schema as { properties: object }).properties).sort();
    expect(properties(other.inputSchema), tool.name).toEqual(properties(tool.parameters));
  }
});

it('keeps a version that lists channels out of assignments, unchanged in calls', async () => {
  const world = await clinic((actions) =>
    actions.map((action): CustomerAction => ({ ...action, channels: ['voice'] }) as CustomerAction),
  );
  const talk = await world.talk();
  expect(talk.session.tools.map(({ name }) => name)).toContain('read_patient');
  const job = await assignment(world);
  expect(await job.offer()).toEqual([]);
  await expect(job.use('read_patient', { record: world.dana })).rejects.toMatchObject({
    code: 'job_capability_unavailable',
  });
});

it('reads, lists, updates and books for the same patient on both sides', async () => {
  const world = await clinic();
  const job = await assignment(world);
  const talk = await world.talk();
  // Added by someone else after the call began: a list finds it, for this patient only.
  await world.book('Added later', world.dana);
  await world.book('Added for Noa', world.noa);

  const listed = await talk.run('list_appointments');
  expect(listed).toMatchObject({ outcome: 'done' });
  const titles = (value: any) => value.records.map((r: any) => r.fields.title).sort();
  expect(titles(listed.output)).toEqual(['Added later', 'First visit']);
  expect(titles(output(await job.use('list_appointments')))).toEqual([
    'Added later',
    'First visit',
  ]);
  expect(titles(output(await job.use('list_tasks')))).toEqual(['Call Dana']);
  const tasks = (await talk.run('list_tasks')).output as any;
  expect(titles(tasks)).toEqual(['Call Dana']);

  expect(output(await job.use('read_patient', { record: world.dana }))).toEqual({
    name: expect.objectContaining({ first: 'Dana' }),
  });
  await expect(job.use('read_patient', { record: world.noa })).rejects.toMatchObject({
    code: 'record_out_of_reach',
  });
  await expect(job.use('read_patient', { record: randomUUID() })).rejects.toMatchObject({
    code: 'record_out_of_reach',
  });
  expect(await talk.run('read_patient', { record: 'r99' })).toMatchObject({ outcome: 'refused' });

  expect(
    await talk.run('rename_task', { record: tasks.records[0].record, title: 'From the call' }),
  ).toMatchObject({ outcome: 'done' });
  expect(titles(output(await job.use('list_tasks')))).toEqual(['From the call']);
  expect(
    await job.use('rename_task', { record: world.call, title: 'From the assignment' }),
  ).toMatchObject({ effect: { status: 'done' } });
  expect(titles((await talk.run('list_tasks')).output)).toEqual(['From the assignment']);

  // Each binding keeps its own fixed value, and an argument cannot override it.
  const time = '2030-02-02T09:00:00Z';
  const checkup = { patient: world.dana, time };
  await expect(job.use('book_checkup', { ...checkup, title: 'Surgery' })).rejects.toMatchObject({
    code: 'invalid_capability_input',
  });
  await expect(job.use('book_checkup', { ...checkup, patient: world.noa })).rejects.toMatchObject({
    code: 'record_out_of_reach',
  });
  // A retry of one request, even at the same moment, books once.
  await Promise.allSettled([job.use('book_checkup', checkup), job.use('book_checkup', checkup)]);
  expect(await job.use('book_checkup', checkup)).toMatchObject({ effect: { status: 'done' } });
  expect(await job.use('book_consultation', checkup)).toMatchObject({ effect: { status: 'done' } });
  expect(titles(output(await job.use('list_appointments')))).toEqual([
    'Added later',
    'Checkup',
    'Consultation',
    'First visit',
  ]);
});

it('stops reaching a record that moved to another patient during the conversation', async () => {
  const world = await clinic();
  const talk = await world.talk();
  const job = await assignment(world);
  const before = (await talk.run('list_appointments')).output as any;
  expect(before.records).toHaveLength(1);
  await patchRecord(world.sql, world.owner, world.visit, {
    values: { patient: world.noa },
  });
  expect(await talk.run('list_appointments')).toMatchObject({ output: { records: [] } });
  expect(output(await job.use('list_appointments'))).toMatchObject({ records: [] });
});

it('gives a caller nobody matches no records', async () => {
  const world = await clinic();
  const talk = await world.talk('+12025550199');
  expect(await talk.run('list_appointments')).toMatchObject({ output: { records: [] } });
  expect(await talk.run('past_conversations')).toMatchObject({ output: { conversations: [] } });
  expect(await talk.run('read_patient', { record: 'r1' })).toMatchObject({ outcome: 'refused' });
  expect(await talk.run('proposal_link', { patient: 'r1' })).toMatchObject({ outcome: 'refused' });
});

it('saves a fact from a call once, citing the call, and from an assignment at once', async () => {
  const world = await clinic();
  const talk = await world.talk();
  const text = 'Prefers calls after four.';
  const facts = () => db.owner<
    { text: string; source: string | null }[]
  >`select f.content as text, (select s.source_record_id from fact_sources s where s.fact_id=f.id) as source
    from facts f where f.workspace_id=${world.workspaceId} order by f.created_at`;
  await talk.run('remember_patient', { record: 'r1', text }, 'fact-1');
  await talk.run('remember_patient', { record: 'r1', text }, 'fact-1');
  expect(await facts()).toEqual([]);
  const [first] = await Promise.all([talk.finish(), talk.finish()]);
  expect(await facts()).toEqual([{ text, source: required(first?.eventId) }]);

  const job = await assignment(world);
  const again = { record: world.dana, text: 'Lives nearby.' };
  await job.use('remember_patient', again);
  await job.use('remember_patient', again);
  expect((await facts()).map((fact) => fact.text)).toEqual([text, 'Lives nearby.']);
  await expect(
    job.use('remember_patient', { record: world.noa, text: 'Wrong person.' }),
  ).rejects.toMatchObject({ code: 'record_out_of_reach' });

  // The call is now one of Dana's conversations, in both places.
  const past = output(await job.use('past_conversations'));
  expect(past.conversations).toEqual([expect.objectContaining({ summary: 'They talked.' })]);
  expect((await (await world.talk()).run('past_conversations')).output).toEqual(past);
});

it('makes one page link for each patient, and keeps its address out of storage', async () => {
  const world = await clinic();
  const talk = await world.talk();
  const links = async () =>
    (await listPageLinks(world.host, world.owner, world.page, { limit: 50 })).items;
  const made = await talk.run('proposal_link', { patient: 'r1' }, 'link-1');
  expect(made).toMatchObject({
    outcome: 'done',
    output: { url: expect.stringMatching(/^https:\/\/pages\.invalid\/p\//) },
  });
  expect(await talk.run('proposal_link', { patient: 'r1' }, 'link-1')).toEqual(made);
  expect(await links()).toHaveLength(1);
  const [stored] = await db.owner<
    { result: unknown }[]
  >`select result from customer_action_calls where conversation_id=${talk.id}`;
  expect(JSON.stringify(stored?.result)).not.toContain('pages.invalid');

  const job = await assignment(world);
  const input = { patient: world.dana };
  const url = output(await job.use('proposal_link', input)).url;
  expect(url).toMatch(/^https:\/\/pages\.invalid\/p\//);
  expect(output(await job.use('proposal_link', input)).url).toBe(url);
  // The same patient has one address, whoever asks for it.
  expect(url).toBe((made.output as { url: string }).url);
  expect(await links()).toHaveLength(1);
  await expect(job.use('proposal_link', { patient: world.noa })).rejects.toMatchObject({
    code: 'record_out_of_reach',
  });
});

it('gives a link made before a merge again, when an action is retried', async () => {
  const world = await clinic();
  const old = await createRecord(world.sql, agentCaller(world.workspaceId), 'patient', {
    name: { first: 'Dana' },
  });
  const { url } = await sharePage(world.host, world.owner, world.page, { record: old.id });
  await mergeRecord(world.sql, world.owner, world.dana, { recordId: old.id });
  const talk = await world.talk();
  const made = await talk.run('proposal_link', { patient: 'r1' }, 'merged');
  expect(made).toMatchObject({ outcome: 'done', output: { url } });
  expect(await talk.run('proposal_link', { patient: 'r1' }, 'merged')).toEqual(made);
});

it('changes contact details in a call and refuses them in a fenced assignment', async () => {
  const world = await clinic();
  const job = await assignment(world);
  await expect(
    job.use('change_phone', { record: world.dana, phone: '+12025550177' }),
  ).rejects.toMatchObject({ code: 'live_conversation_only' });
  const talk = await world.talk();
  expect(await talk.run('change_phone', { record: 'r1', phone: '+12025550177' })).toMatchObject({
    outcome: 'done',
  });
});

it('drops a capability from a running assignment when the agent loses it or is paused', async () => {
  const world = await clinic();
  const job = await assignment(world);
  const rename = (title: string) => job.use('rename_task', { record: world.call, title });
  expect(await rename('One')).toMatchObject({ effect: { status: 'done' } });
  await world.publish(
    {
      ...world.definition,
      actions: world.definition.actions.filter(({ name }) => name !== 'rename_task'),
    },
    { id: world.agent.id, expectedVersionId: world.agent.versionId },
  );
  await expect(rename('Two')).rejects.toMatchObject({ code: 'job_capability_unavailable' });
  expect((await job.offer()).map(({ name }) => name)).not.toContain('rename_task');
  await world.agents.pause(world.owner, world.agent.id, true);
  await vi.waitFor(async () => expect(await job.offer()).toEqual([]));
});

const swap = (world: World, name: string, next: (action: CustomerAction) => CustomerAction[]) =>
  world.publish(
    {
      ...world.definition,
      actions: world.definition.actions.flatMap((a) => (a.name === name ? next(a) : [a])),
    },
    { id: world.agent.id, expectedVersionId: world.agent.versionId },
  );

it('never swaps in a changed capability under the same name', async () => {
  const world = await clinic();
  const job = await assignment(world);
  const talk = await world.talk();
  await swap(world, 'book_checkup', (action) =>
    action.kind === 'create'
      ? [
          {
            ...action,
            description: 'Book something else',
            values: Object.fromEntries(
              Object.entries(action.values).map(([key, value]) => [
                key,
                value.source === 'fixed' ? { ...value, value: 'Surgery' } : value,
              ]),
            ),
          },
        ]
      : [],
  );
  const time = '2030-02-02T09:00:00Z';
  await expect(job.use('book_checkup', { patient: world.dana, time })).rejects.toMatchObject({
    code: 'job_capability_unavailable',
  });
  expect(await talk.run('book_checkup', { patient: 'r1', time })).toMatchObject({
    outcome: 'refused',
  });
  // What did not change goes on under the new version.
  expect(await job.use('book_consultation', { patient: world.dana, time })).toMatchObject({
    effect: { status: 'done' },
  });
  expect(await talk.run('read_patient', { record: 'r1' })).toMatchObject({ outcome: 'done' });
});

it('ends a capability in an open call when the agent loses it or is paused', async () => {
  const world = await clinic();
  const talk = await world.talk();
  const link = (key: string) => talk.run('proposal_link', { patient: 'r1' }, key);
  expect(await link('before')).toMatchObject({ output: { url: expect.any(String) } });
  await swap(world, 'proposal_link', () => []);
  const gone = { outcome: 'refused', reason: expect.stringContaining('no longer has') };
  expect(await link('after')).toEqual(gone);
  // The address made earlier is not given again either.
  expect(await link('before')).toEqual(gone);
  const fact = { record: 'r1', text: 'Likes mornings.' };
  expect(await talk.run('remember_patient', fact, 'fact')).toMatchObject({ outcome: 'done' });
  await world.agents.pause(world.owner, world.agent.id, true);
  expect(await talk.run('read_patient', { record: 'r1' })).toEqual(gone);
  // What was already done is still reported as done.
  expect(await talk.run('remember_patient', fact, 'fact')).toMatchObject({ outcome: 'done' });
});

it('sends nothing when consent is withdrawn while the message waits to go out', async () => {
  const world = await clinic();
  const job = await assignment(world);
  world.provider.lookup.mockImplementationOnce(async () => {
    await patchRecord(world.sql, world.owner, world.dana, { values: { whatsappConsent: false } });
    return {
      name: 'proposal_ready',
      language: 'en',
      body: 'Hello {{1}}, your proposal: {{2}} is ready.',
      variables: ['1', '2'],
      buttons: [],
    };
  });
  const sent = await job.use('send_proposal', { record: world.dana, url: 'https://example.com' });
  expect(sent).toMatchObject({ effect: { status: 'failed', errorCode: 'whatsapp_no_consent' } });
  expect(world.provider.send).not.toHaveBeenCalled();
});

it('says WhatsApp is off, and sends nothing from either side', async () => {
  const world = await clinic();
  const talk = await world.talk();
  const job = await assignment(world);
  await db.owner`update voice_agents set channels_off='{whatsapp}' where id=${world.agent.id}`;
  const status = await inWorkspace(world.sql, world.workspaceId, async (tx) =>
    agentCapabilities(
      tx,
      world.workspaceId,
      await getSchema(tx, world.workspaceId),
      world.agent.id,
      world.definition,
      true,
    ),
  );
  expect(status.find(({ name }) => name === 'send_proposal')?.where).toEqual(
    ['phone', 'whatsapp', 'assignments'].map((place) => ({
      place,
      available: false,
      reason: 'whatsapp_off',
    })),
  );
  const url = 'https://example.com';
  expect(await talk.run('send_proposal', { record: 'r1', url })).toMatchObject({
    outcome: 'refused',
  });
  expect(await job.use('send_proposal', { record: world.dana, url })).toMatchObject({
    effect: { status: 'failed', errorCode: 'channel_off' },
  });
  expect(world.provider.send).not.toHaveBeenCalled();
});

it('keeps the key of a delivered page link out of conversations and action logs', async () => {
  const world = await clinic();
  const talk = await world.talk();
  const job = await assignment(world);
  const live = (await talk.run('proposal_link', { patient: 'r1' })).output?.url as string;
  await talk.run('send_proposal', { record: 'r1', url: live });
  const own = output(await job.use('proposal_link', { patient: world.dana })).url as string;
  await job.use('send_proposal', { record: world.dana, url: own });
  expect(world.provider.send).toHaveBeenCalledTimes(2);
  const past = output(await job.use('past_conversations')).conversations;
  expect(past).toHaveLength(2);
  const detail = await readCustomerConversation(world.sql, world.owner, talk.id);
  const shown = JSON.stringify([past, detail.actions]);
  expect(shown).toContain('your proposal: https://pages.invalid/p/… is ready');
  for (const url of [live, own]) expect(shown).not.toContain(required(url.split('/p/')[1]));
});

it('stops a visit at twenty effects, even in a race, and still answers a retry', async () => {
  const world = await clinic();
  const job = await assignment(world);
  const link = () => job.use('proposal_link', { patient: world.dana });
  const fact = (n: number) =>
    job.use('remember_patient', { record: world.dana, text: `Fact number ${n}.` });
  const { url } = output(await link());
  for (let n = 0; n < 18; n++) await fact(n);
  const race = await Promise.allSettled([fact(18), fact(19)]);
  expect(race.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
  expect(race.find((entry) => entry.status === 'rejected')).toMatchObject({
    reason: { code: 'visit_limit' },
  });
  expect(output(await link()).url).toBe(url);
  const [count] = await db.owner`select count(*)::int as n from job_actions
    where job_id=${job.jobId} and request->'operation' ? 'capability'`;
  expect(count).toEqual({ n: 20 });
}, 60_000);

it('refuses a shared name that assignments already use', async () => {
  expect([...reservedToolNames].sort()).toEqual([...JOB_AGENT_TOOL_NAMES].sort());
  const world = await clinic();
  await expect(
    swap(world, 'proposal_link', (action) => [
      { ...action, name: 'create_page_link' } as CustomerAction,
    ]),
  ).rejects.toMatchObject({
    details: { problems: [{ message: expect.stringContaining('Choose another name') }] },
  });
  // Limited to calls, it never meets the assignment's own tool.
  await swap(world, 'proposal_link', (action) => [
    { ...action, name: 'create_page_link', channels: ['voice'] } as CustomerAction,
  ]);
});

it('makes a page link about a record the action fixes, when it is in reach', async () => {
  const world = await clinic();
  const fixed =
    (value: string) =>
    (action: CustomerAction): CustomerAction[] =>
      action.kind === 'page_link'
        ? [{ ...action, inputs: { record: { source: 'fixed' as const, value } } }]
        : [action];
  const agent = await swap(world, 'proposal_link', fixed(world.dana));
  const job = await assignment({ ...world, agent });
  expect(output(await job.use('proposal_link'))).toEqual({
    url: expect.stringContaining(pagesOrigin),
  });
  const { versionId } = await world.publish(
    {
      ...world.definition,
      actions: world.definition.actions.flatMap((action) => fixed(world.noa)(action)),
    },
    { id: agent.id, expectedVersionId: agent.versionId },
  );
  await expect(
    job.capabilities.use(job.run.lease, { name: 'proposal_link', versionId }, {}, noGuard),
  ).rejects.toMatchObject({ code: 'record_out_of_reach' });
});

it('books only a time the search would offer, notice included', async () => {
  const world = await clinic((actions, { object, member }) => {
    const appointment = object('appointment');
    const slot = (part: 'start' | 'end' | 'member') =>
      ({ source: 'slot', argument: 'slot', part }) as const;
    return [
      ...actions,
      {
        kind: 'find_times',
        name: 'find_visit',
        description: 'Free times',
        members: [{ member, calendar: false }],
        timeZone: 'UTC',
        hours: [{ days: [0, 1, 2, 3, 4, 5, 6], start: 0, end: 1440 }],
        durationMinutes: 30,
        stepMinutes: 30,
        noticeMinutes: 120,
        daysAhead: 7,
      },
      {
        kind: 'create',
        name: 'book_visit',
        description: 'Book a time',
        object: appointment.id,
        values: {
          [appointment.field('title')]: { source: 'fixed', value: 'Visit' },
          [appointment.field('startsAt')]: slot('start'),
          [appointment.field('endsAt')]: slot('end'),
          [appointment.field('practitioner')]: slot('member'),
          [appointment.field('patient')]: { source: 'record', argument: 'patient' },
        },
      },
    ];
  });
  // The search reads records alone, so a meeting on a connected calendar changes nothing.
  const { workspaceId, owner } = world;
  const install = randomUUID();
  const account = randomUUID();
  const connection = randomUUID();
  const calendar = randomUUID();
  const actor = db.owner.json({ type: 'user', id: owner.userId });
  await db.owner`insert into extension_installations(id,workspace_id,registration_id,version,release_digest,state,connection_health,granted_actor,granted_scopes,created_by)
    values(${install},${workspaceId},${GOOGLE_CALENDAR_REGISTRATION_ID},'1.0.0',${'a'.repeat(64)},'active','ok','integration','["read","write"]',${actor})`;
  await db.owner`insert into source_accounts(id,workspace_id,registration_id,provider,namespace,identity)
    values(${account},${workspaceId},${GOOGLE_CALENDAR_REGISTRATION_ID},'fixture',${account},${account})`;
  await db.owner`insert into extension_connections(id,workspace_id,installation_id,owner,owner_id,state,source_account_id)
    values(${connection},${workspaceId},${install},${actor},${owner.userId},'active',${account})`;
  await db.owner`insert into calendars(id,workspace_id,kind,owner_id,owner_email,name,installation_id,connection_id,source_account_id,sync_interval,synced_at,covered_from,covered_to,state)
    values(${calendar},${workspaceId},'member',${owner.userId},'boss@example.com','Calendar',${install},${connection},${account},300,now(),now()-interval '1 day',now()+interval '9 days','active')`;
  await db.owner`insert into calendar_busy(workspace_id,calendar_id,source_item_id,starts_at,ends_at)
    values(${workspaceId},${calendar},'away',now(),now()+interval '8 days')`;
  const job = await assignment(world);
  const { slots } = output(await job.use('find_visit'));
  const [first] = slots.map(({ slot }: { slot: string }) => slot).sort();
  const book = (slot: string) => job.use('book_visit', { slot, patient: world.dana });
  // An hour earlier is free and still to come, but inside the notice.
  const [start, end, member] = first.split('/');
  const earlier = (time: string) => new Date(Date.parse(time) - 3_600_000).toISOString();
  await expect(book(`${earlier(start)}/${earlier(end)}/${member}`)).rejects.toMatchObject({
    code: 'unknown_slot',
  });
  expect(await book(first)).toMatchObject({ effect: { status: 'done' } });
  // The same request is the same booking. Another one finds the time taken.
  expect(await book(first)).toMatchObject({ effect: { status: 'done' } });
  await expect(book(first.replaceAll('.000Z', 'Z'))).rejects.toMatchObject({
    code: 'slot_unavailable',
  });
  const [row] = await db.owner<{ n: number }[]>`select count(*)::int as n from records
    where workspace_id=${world.workspaceId} and data::text like ${`%${start}%`}`;
  expect(row?.n).toBe(1);
});

it('keeps sending on WhatsApp in an open call after an edit that leaves the action as it was', async () => {
  const world = await clinic();
  const talk = await world.talk();
  const send = (key: string) =>
    talk.run('send_proposal', { record: 'r1', url: 'https://example.com' }, key);
  const { versionId } = await swap(world, 'send_proposal', (action) => [
    { ...action, description: 'Send the proposal' },
  ]);
  expect(await send('same')).toMatchObject({ outcome: 'done' });
  await world.publish(
    {
      ...world.definition,
      actions: world.definition.actions.map((action) =>
        action.kind === 'whatsapp_send'
          ? { ...action, variables: { ...action.variables, 2: { value: 'Another text' } } }
          : action,
      ),
    },
    { id: world.agent.id, expectedVersionId: versionId },
  );
  expect(await send('changed')).toMatchObject({
    outcome: 'refused',
    reason: expect.stringContaining('no longer has'),
  });
  expect(world.provider.send).toHaveBeenCalledOnce();
});

it('sends a link on WhatsApp from either side, and again when the person asks', async () => {
  const world = await clinic();
  const { provider } = world;
  const talk = await world.talk();
  const url = (await talk.run('proposal_link', { patient: 'r1' })).output?.url as string;
  const live = (key: string, input: object = { record: 'r1', url }) =>
    talk.run('send_proposal', input as Record<string, unknown>, key);
  expect(await live('send-1')).toMatchObject({ outcome: 'done' });
  expect(await live('send-1')).toMatchObject({ outcome: 'done' });
  expect(provider.send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ from: world.line, to: phone, variables: { 1: 'Dana', 2: url } }),
  );
  expect(await live('send-2')).toMatchObject({ outcome: 'done' });
  expect(provider.send).toHaveBeenCalledTimes(2);

  // The assignment sees both sends, and is not stopped from making its own.
  const job = await assignment(world);
  const sent = await inWorkspace(world.sql, world.workspaceId, (tx) =>
    recentSends(tx, [world.dana], job.jobId),
  );
  expect(sent).toHaveLength(2);
  const input = { record: world.dana, url };
  const first = await job.use('send_proposal', input);
  const id = required('effect' in first ? first.effect.actionId : undefined);
  await job.dispatch(id);
  expect(provider.send).toHaveBeenCalledTimes(3);
  // The same request in the same visit is the same send.
  expect(await job.use('send_proposal', input)).toMatchObject({ effect: { actionId: id } });
  await job.dispatch(id);
  expect(provider.send).toHaveBeenCalledTimes(3);
  await expect(job.use('send_proposal', { ...input, record: world.noa })).rejects.toMatchObject({
    code: 'record_out_of_reach',
  });

  await patchRecord(world.sql, world.owner, world.dana, { values: { whatsappConsent: false } });
  expect(await live('send-3')).toMatchObject({ outcome: 'refused' });
  await expect(job.use('send_proposal', { ...input, url: `${url}?again` })).rejects.toMatchObject({
    code: 'whatsapp_no_consent',
  });
  expect(provider.send).toHaveBeenCalledTimes(3);
});

it('finds recent sends by index under row security', async () => {
  const world = await clinic();
  const plan = await inWorkspace(world.sql, world.workspaceId, async (tx) => {
    // The tables are nearly empty here, so a scan would win on cost alone.
    await tx`set local enable_seqscan=off`;
    return tx<{ 'QUERY PLAN': string }[]>`explain ${recentSends(tx, [world.dana])}`;
  });
  const text = plan.map((row) => row['QUERY PLAN']).join('\n');
  expect(text).toMatch(
    /customer_action_calls_sends_idx[\s\S]*Index Cond: \(\(workspace_id = [\s\S]*created_at >/,
  );
});

it('gives an agent turn its capabilities as tools beside the plan, with no slot', async () => {
  const world = await clinic();
  const job = await assignment(world);
  const runtimeSecret = 'shared-capabilities-runtime-secret';
  const app = startTestApp(db, {
    jobRuntime: Object.assign(job.broker, {
      agentTool: jobAgentTool(world.sql, job.broker, job.capabilities),
    }),
    agent: { runtimeSecret },
  });
  await job.broker.invoke(job.run.lease, {
    kind: 'agent_call',
    operation: 'agent.turn',
    intent: { scope: 'batch', step: 'visit', item: 'one' },
    input: { instructions: 'Help Dana.', slots: [] },
  });
  type Delivery = { sessionId: string; jobToken: string };
  let deliver!: (task: Delivery) => void;
  const delivered = new Promise<Delivery>((resolve) => {
    deliver = resolve;
  });
  const stop = new AbortController();
  const drive = jobAgentWorker({
    sql: world.sql,
    catalog: new ExtensionCatalog().runtime,
    context: (lease) => job.broker.context(lease),
    capabilities: job.capabilities,
    driver: {
      async deliver(task) {
        deliver(task);
      },
      async deliverCustomer() {
        throw new Error('unexpected voice agent');
      },
    },
  })({ lease: job.run.lease, effectsUntil: required(job.run.run.effects_until) }, stop.signal);
  try {
    const { sessionId, jobToken } = await Promise.race([
      delivered,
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
    const names = claimed.body.session.tools.map(({ name }: { name: string }) => name);
    expect(names).toEqual(expect.arrayContaining((await job.offer()).map(({ name }) => name)));
    // Anthropic runs the search, so the turn gets its tool and the rules for using it.
    expect(claimed.body.session.tools).toContainEqual({
      kind: 'web_search',
      name: 'web_search',
      maxUses: 5,
    });
    expect(JSON.stringify(claimed.body)).toContain('You can search the web with web_search');
    const call = (name: string, input: object) =>
      app.request(`${url}/tools/${name}`, {
        key: claimed.body.turnToken,
        body: { toolCallId: randomUUID(), input },
      });
    expect((await call('list_tasks', {})).body).toMatchObject({
      ok: true,
      output: { records: [{ record: world.call, fields: { title: 'Call Dana' } }] },
    });
    expect((await call('proposal_link', { patient: world.dana })).body).toMatchObject({
      ok: true,
      output: { url: expect.stringContaining(pagesOrigin) },
    });
    expect((await call('read_patient', { record: world.noa })).body).toMatchObject({
      ok: false,
      error: { code: 'record_out_of_reach' },
    });
    expect((await call('end', {})).body).toMatchObject({ ok: false });
  } finally {
    stop.abort();
    await drive;
  }
});

it('shows over REST and MCP where each capability works, with the reason', async () => {
  const world = await clinic();
  const app = startTestApp(db, { pagesOrigin });
  const { key } = await createApiKey(db.owner, {
    workspace: world.workspaceId,
    name: 'reader',
    actor: { type: 'agent', id: 'reader' },
    scopes: ['read', 'write'],
  });
  const reason = (capabilities: AgentCapability[], name: string, place: string) =>
    capabilities.find((c) => c.name === name)?.where.find((w) => w.place === place);
  const rest = await app.request(`/v1/voice-agents/${world.agent.id}`, { key });
  expect(rest.status, JSON.stringify(rest.body)).toBe(200);
  // It has no work between conversations yet.
  expect(reason(rest.body.capabilities, 'read_patient', 'assignments')).toEqual({
    place: 'assignments',
    available: false,
    reason: 'no_assignments',
  });
  await assignment(world);
  const mcp = await app.mcpClient(key);
  const { body } = await mcp.call('get_voice_agent', { id: world.agent.id });
  expect(reason(body.capabilities, 'read_patient', 'assignments')).toMatchObject({
    available: true,
  });
  expect(reason(body.capabilities, 'change_phone', 'assignments')).toMatchObject({
    reason: 'contact_details',
  });
  await mcp.close();
});
