import { randomUUID } from 'node:crypto';
import type { InputSchema } from '@retainer/extension';
import {
  GOOGLE_CALENDAR_REGISTRATION_ID,
  type VoiceAgentDefinition,
  voiceAgentDefinition,
} from '@retainer/shared';
import twilioSdk from 'twilio';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { recordingOptions } from '../../src/api/app.js';
import type { Caller } from '../../src/caller.js';
import { inWorkspace, lockSchemaExclusive, lockSchemaShared } from '../../src/db/tx.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { resolveFamilyScope } from '../../src/job-runtime/family-fence.js';
import { runCli } from '../../src/operator/commands.js';
import {
  assignCustomerNumber,
  listCustomerNumbers,
  setCustomerNumberWhatsApp,
  unassignCustomerNumber,
} from '../../src/operator/customer-numbers.js';
import { changeWhatsAppTemplate } from '../../src/operator/whatsapp-templates.js';
import { storeLateTranscript } from '../../src/recordings/log.js';
import type { RecordingRow } from '../../src/recordings/types.js';
import { getSchema } from '../../src/schema/compiled.js';
import { runSchemaChange } from '../../src/schema-engine/engine.js';
import { CustomerActions } from '../../src/voice-agents/actions.js';
import { CustomerConversations } from '../../src/voice-agents/conversation.js';
import {
  briefLimit,
  type CustomerScope,
  prepareBrief,
  scopeOfCall,
} from '../../src/voice-agents/scope.js';
import { VoiceAgents } from '../../src/voice-agents/service.js';
import { type NotesJob, RecordingNotesWorker } from '../../src/worker/recording-notes.js';
import { RecordingMaintenance } from '../../src/worker/recordings.js';
import { sweepVoiceAgents } from '../../src/worker/voice-agents.js';
import { startTestApp } from '../helpers/app.js';
import { bookingActions } from '../helpers/customer-booking.js';
import {
  createTestDatabase,
  holdLock,
  lockWaiters,
  type TestDatabase,
  useTestDatabase,
} from '../helpers/db.js';
import { extensionFixture } from '../helpers/extensions.js';
import { sha256, startByteService } from '../helpers/recordings.js';

const db = useTestDatabase({ perTestPools: true });
const secret = 'voice-agent-tests-voice-secret';
const voice = {
  secret,
  origin: 'https://voice.example.test',
  model: { provider: 'fake', model: 'voice' },
};
const text = {
  secret: 'voice-agent-tests-text-secret',
  model: { provider: 'fake', model: 'text' },
};

const apiOrigin = 'https://retainer.example.test';
const twilio = { accountSid: `AC${'a'.repeat(32)}`, authToken: 'synthetic-twilio-auth-token' };
const inboundPath = '/voice-agents/hooks/twilio/call';

async function fixture(
  fileStorage?: Awaited<ReturnType<typeof startByteService>>['storage'],
  {
    clinic,
    catalog = new ExtensionCatalog(),
    ...options
  }: Partial<
    Pick<ConstructorParameters<typeof VoiceAgents>[1], 'voice' | 'limits' | 'templateSender'>
  > & {
    catalog?: ExtensionCatalog;
    clinic?: boolean;
  } = {},
  database = db,
) {
  const t = startTestApp(database, {
    ...(fileStorage && { fileStorage, recordings: { ...recordingOptions(), notes: true } }),
    publicOrigin: apiOrigin,
    voiceAgents: { voice, text, twilio, speechAvailable: !!fileStorage, ...options },
  });
  const adminActor = { type: 'user', id: 'owner' } as const;
  const { workspace, keys } = await t.setupWorkspace(
    { name: `Customer service ${randomUUID()}`, ...(clinic && { template: 'clinic' }) },
    {
      admin: { actor: adminActor, scopes: ['admin'] },
      editor: { actor: { type: 'user', id: 'editor' }, scopes: ['read', 'write'] },
      viewer: { actor: { type: 'user', id: 'viewer' }, scopes: ['read'] },
      agent: { actor: { type: 'agent', id: 'agent' }, scopes: ['read', 'write'] },
    },
  );
  const admin: Caller = { workspaceId: workspace.id, actor: adminActor, scopes: ['admin'] };
  const agents = new VoiceAgents(t.sql, {
    accounts: false,
    speechAvailable: !!fileStorage,
    catalog: catalog.runtime,
    voice,
    text,
    twilio,
    ...options,
  });
  const conversations = new CustomerConversations(agents);
  const actions = new CustomerActions(conversations);
  const body = await agents.capabilities(admin);
  const object = (name: string) => {
    const found = body.objects.find((object) => object.name === name);
    if (!found) throw new Error(`Test object ${name} is absent`);
    return {
      ...found,
      field: (name: string) => {
        const field = found.fields.find((field) => field.name === name);
        if (!field) throw new Error(`Test field ${name} is absent`);
        return field.id;
      },
    };
  };
  const contactName = clinic ? 'patient' : 'person';
  const person = object(contactName);
  const task = object('task');
  const base = {
    name: 'Callbacks',
    instructions: 'Ask what the customer needs.',
    language: 'English',
    knowledge: 'Open Monday through Friday.',
    event: object('conversation').id,
    voice: { greeting: 'Hello, how can I help?', style: 'Voice tone.' },
    text: { style: 'Text tone.' },
    records: { match: [person.field('phones')], brief: [person.field('name')] },
    actions: [
      {
        kind: 'read',
        name: 'lookup',
        description: 'Read the customer name',
        channels: ['voice', 'text'],
        object: person.id,
        fields: [person.field('name')],
      },
      {
        kind: 'update',
        name: 'rename',
        description: 'Set a name',
        channels: ['voice'],
        object: person.id,
        values: { [person.field('name')]: { source: 'fixed', value: { first: 'Updated' } } },
      },
      {
        kind: 'create',
        name: 'callback',
        description: 'Create a callback task',
        channels: ['voice'],
        object: task.id,
        values: { [task.field('title')]: { source: 'caller', argument: 'task', type: 'string' } },
      },
      { kind: 'end', name: 'end', description: 'End the call', channels: ['voice'] },
    ],
    handOver: 'callback',
  };
  const draft = voiceAgentDefinition.parse(base);
  const propose = (
    definition: VoiceAgentDefinition,
    target?: { id: string; expectedVersionId: string | null },
  ) =>
    inWorkspace(t.sql, workspace.id, async (tx) => {
      await lockSchemaShared(tx, workspace.id);
      return agents.propose(tx, admin, definition, target);
    });
  const publish = async (definition = draft) => {
    const proposal = await propose(definition);
    const { versionId } = await agents.publish(admin, proposal.id, proposal.updatedAt);
    return { id: proposal.id, versionId };
  };
  const addPerson = async (name: string, number: string) => {
    const response = await t.request(`/v1/objects/${contactName}/records`, {
      key: keys.admin,
      body: { values: { name: { first: name }, phones: { primary: { number } } } },
    });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    return response.body.id as string;
  };
  return {
    ...t,
    workspace,
    keys,
    admin,
    draft,
    agents,
    conversations,
    actions,
    propose,
    publish,
    addPerson,
  };
}

it('sends one approved WhatsApp confirmation after booking with the inbound contact’s consent', async () => {
  const content = {
    name: 'booking_confirmed',
    language: 'en',
    body: 'Confirmed: {{1}} at {{2}} for {{3}}',
    variables: ['1', '2', '3'],
    buttons: [],
  };
  const templateSender = {
    lookup: vi.fn(async () => content),
    send: vi.fn(async () => ({ messageSid: `SM${'a'.repeat(32)}`, status: 'queued' })),
  };
  const f = await fixture(undefined, { clinic: true, templateSender });
  const capability = await f.agents.capabilities(f.admin);
  const patient = capability.objects.find(({ name }) => name === 'patient');
  const appointment = capability.objects.find(({ name }) => name === 'appointment');
  if (!patient || !appointment) throw new Error('Clinic test objects not found');
  const field = (name: string) => {
    const match = appointment.fields.find((candidate) => candidate.name === name);
    if (!match) throw new Error(`Appointment field missing: ${name}`);
    return match.id;
  };
  const consent = randomUUID();
  await inWorkspace(f.sql, f.workspace.id, (tx) =>
    runSchemaChange(tx, {
      ...f.admin,
      operations: [
        {
          op: 'create_field',
          object: patient.id,
          field: {
            universalId: consent,
            name: 'whatsappConsent',
            label: 'WhatsApp consent',
            type: 'boolean',
          },
        },
      ],
    }),
  );
  const sid = `HX${'a'.repeat(32)}`;
  const registration = await changeWhatsAppTemplate(db.owner, f.workspace.id, {
    add: sid,
    provider: templateSender,
  });
  const { id } = await f.publish(
    voiceAgentDefinition.parse({
      ...f.draft,
      records: {
        ...f.draft.records,
        links: [patient.fields.find(({ name }) => name === 'appointments')!.id],
      },
      actions: [
        ...f.draft.actions,
        {
          kind: 'whatsapp_template',
          name: 'send_confirmation',
          description: 'Send the confirmed booking on WhatsApp.',
          channels: ['voice', 'text'],
          template: registration.template,
          bookingContact: field('patient'),
          bookingStatus: field('status'),
          confirmedValue: 'confirmed',
          consent,
          variables: {
            1: { field: field('title') },
            2: { field: field('startsAt'), format: 'time' },
            3: { contactName: true },
          },
        },
      ],
    }),
  );
  const number = '+12025550991';
  await assignCustomerNumber(db.owner, {
    workspace: f.workspace.id,
    confirmWorkspace: f.workspace.id,
    agent: id,
    number,
    providerId: `PN${'f'.repeat(32)}`,
  });
  await setCustomerNumberWhatsApp(db.owner, number, true);
  const [line] = await db.owner<
    { id: string }[]
  >`select id from voice_agent_lines where agent_id=${id}`;
  if (!line) throw new Error('Assigned line missing');
  const caller = '+12025550144';
  const recipient = await f.addPerson('Dana', caller);
  const { status, body } = await f.request('/v1/objects/appointment/records', {
    key: f.keys.admin,
    body: {
      values: {
        title: 'First consultation',
        patient: recipient,
        status: 'scheduled',
        startsAt: '2030-01-02T09:00:00Z',
      },
    },
  });
  expect(status, JSON.stringify(body)).toBe(201);
  const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice', caller, line.id);
  const claim = await f.conversations.claim(open.id, open.admission, secret);
  const send = (key: string) =>
    f.actions.run(open.id, claim.token, 'send_confirmation', key, { booking: 'r2' });
  expect(await send('before-confirm')).toMatchObject({
    outcome: 'refused',
    reason: 'Confirm the booking before sending a message',
  });
  const patch = (record: string, values: object) =>
    f.request(`/v1/records/${record}`, {
      key: f.keys.admin,
      method: 'PATCH',
      body: { values },
    });
  expect((await patch(body.id, { status: 'confirmed' })).status).toBe(200);
  expect(await send('before-consent')).toMatchObject({
    outcome: 'refused',
    reason: 'WhatsApp consent is not recorded or the contact opted out',
  });
  expect((await patch(recipient, { whatsappConsent: true })).status).toBe(200);
  templateSender.lookup.mockImplementationOnce(async () => {
    expect((await patch(recipient, { whatsappConsent: false })).status).toBe(200);
    return content;
  });
  expect(await send('consent-revoked-during-lookup')).toMatchObject({ outcome: 'refused' });
  expect(templateSender.send).not.toHaveBeenCalled();
  expect((await patch(recipient, { whatsappConsent: true })).status).toBe(200);
  // The call goes on, but nothing is written while WhatsApp is turned off.
  await db.owner`update voice_agents set channels_off='{whatsapp}' where id=${id}`;
  expect(await send('whatsapp-off')).toMatchObject({ outcome: 'refused' });
  expect(templateSender.send).not.toHaveBeenCalled();
  await db.owner`update voice_agents set channels_off='{}' where id=${id}`;
  // One request retried is one message. Asking again is the agent's decision.
  const outcomes = await Promise.all([send('first'), send('first')]);
  expect(outcomes.map(({ outcome }) => outcome)).toContain('done');
  expect(await send('first')).toMatchObject({ outcome: 'done' });
  expect(templateSender.send).toHaveBeenCalledExactlyOnceWith({
    from: number,
    to: caller,
    sid,
    variables: { 1: 'First consultation', 2: '09:00', 3: 'Dana' },
  });
  expect(await send('sent again on request')).toMatchObject({ outcome: 'done' });
  expect(templateSender.send).toHaveBeenCalledTimes(2);
  templateSender.send.mockRejectedValueOnce(new Error('connection lost'));
  expect(await send('lost')).toMatchObject({ outcome: 'unknown' });
  expect(await send('after an unknown send')).toMatchObject({ outcome: 'refused' });
  expect(templateSender.send).toHaveBeenCalledTimes(3);
});

it('lets an Editor publish and edit a Voice in the same browser review, with paused work preserved', async () => {
  const f = await fixture();
  const prepared = await f.request('/v1/builds', {
    key: f.keys.editor,
    body: { feature: 'voice_agent', definition: f.draft },
  });
  expect(prepared.body).toMatchObject({ ok: true, feature: 'voice_agent' });
  const headers = { cookie: `retainer_session=${f.keys.editor}`, 'x-retainer-client': 'web' };
  const path = `/v1/builds/${prepared.body.draftId}`;
  const keep = () => f.request(`${path}/keep`, { headers, body: { action: 'publish' } });
  const results = await Promise.all([keep(), keep()]);
  expect(results.map(({ status }) => status)).toEqual([200, 200]);
  const saved = results[0]?.body;
  expect(results[1]?.body).toEqual(saved);
  const live = (await f.agents.read(f.admin, saved.savedId)).agent.active_version_id;
  expect(live).toBeTruthy();
  const pause = `/v1/voice-agents/${saved.savedId}/pause`;
  expect((await f.request(pause, { key: f.keys.editor, body: { paused: true } })).status).toBe(200);
  const edit = await f.request('/v1/builds', {
    key: f.keys.editor,
    body: {
      feature: 'voice_agent',
      target: { id: saved.savedId, expectedVersionId: live },
      definition: { ...f.draft, voice: { ...f.draft.voice, greeting: 'Clinic reception' } },
    },
  });
  const next = await f.request(`/v1/builds/${edit.body.draftId}/keep`, {
    headers,
    body: { action: 'publish' },
  });
  expect(next.status, JSON.stringify(next.body)).toBe(200);
  const after = await f.agents.read(f.admin, saved.savedId);
  expect(after.agent.active_version_id).not.toBe(live);
  expect(after.agent.pause_reason).toBe('admin');
  const directPublish = `/v1/voice-agents/${saved.savedId}/publish`;
  for (const key of [f.keys.viewer, f.keys.agent])
    expect(
      (await f.request(directPublish, { key, body: { proposalId: next.body.revision } })).status,
    ).toBe(403);
  expect(
    (await f.request(`/v1/voice-agents/${saved.savedId}/lines`, { key: f.keys.editor, body: {} }))
      .status,
  ).toBe(403);
});

it('keeps a published legacy agent available while requiring bindings for the next version', async () => {
  const f = await fixture();
  const published = await f.publish();
  await db.owner`update workspaces set workspace_bindings=null where id=${f.workspace.id}`;
  const proposal = await f.propose(
    { ...f.draft, instructions: 'Ask the customer whether they need a callback.' },
    { id: published.id, expectedVersionId: published.versionId },
  );
  const rejected = await f.request(`/v1/voice-agents/${published.id}/publish`, {
    key: f.keys.admin,
    body: { proposalId: proposal.updatedAt },
  });
  expect(rejected.status, JSON.stringify(rejected.body)).toBe(422);
  expect(rejected.body.error.code).toBe('workspace_setup_required');
  const open = await f.conversations.admitPublished(f.workspace.id, published.id, 'voice');
  expect(open.id).toBeTruthy();
  expect((await f.agents.read(f.admin, published.id)).agent.active_version_id).toBe(
    published.versionId,
  );
});

it('discloses the record and same-number history included in published sessions', async () => {
  const f = await fixture();
  const number = '+12025550120';
  const person = await f.addPerson('Alex', number);
  const at = new Date().toISOString();
  const seeded = await f.request('/v1/events', {
    key: f.keys.admin,
    body: {
      type: 'conversation',
      channel: 'zoom',
      occurredAt: at,
      summary: 'The meeting ended with a callback request.',
      participants: [],
      about: [person],
    },
  });
  expect(seeded.status, JSON.stringify(seeded.body)).toBe(201);
  const proposal = await f.propose(f.draft);
  const { proposals } = await f.agents.read(f.admin, proposal.id);
  expect(proposals[0]?.check.disclosure.hear.map(({ text }) => text)).toEqual(
    expect.arrayContaining([
      'Dates and summaries of recent events on matching records',
      'Dates and summaries of recent conversations with this agent from the same number',
      'Up to 12 turns of a previous text conversation from the same number within 48 hours',
    ]),
  );
  await f.agents.publish(f.admin, proposal.id, proposal.updatedAt);
  const prior = await f.conversations.admitPublished(f.workspace.id, proposal.id, 'text', number);
  const first = await f.conversations.claim(prior.id, prior.admission, text.secret);
  const transcript = [{ role: 'customer' as const, text: 'May I schedule a callback?', at }];
  await f.conversations.finish(prior.id, first.token, {
    outcome: 'answered',
    summary: 'The previous message asked for a callback.',
    transcript,
  });
  const next = await f.conversations.admitPublished(f.workspace.id, proposal.id, 'text', number);
  const second = await f.conversations.claim(next.id, next.admission, text.secret);
  expect(second.session.instructions).toContain('The meeting ended with a callback request.');
  expect(second.session.instructions).toContain('The previous message asked for a callback.');
  expect(second.session.opening).toEqual({ history: transcript });
});

it('serializes claim and finish, and pins a conversation during publication', async () => {
  const f = await fixture();
  const { id, versionId } = await f.publish();
  const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice');
  const next = await f.propose(
    { ...f.draft, voice: { ...f.draft.voice, greeting: 'Welcome to the new version' } },
    { id, expectedVersionId: versionId },
  );
  const [replies, published] = await Promise.all([
    Promise.allSettled([
      f.conversations.claim(open.id, open.admission, secret),
      f.conversations.claim(open.id, open.admission, secret),
    ]),
    Promise.all([
      f.agents.publish(f.admin, id, next.updatedAt),
      f.agents.publish(f.admin, id, next.updatedAt),
    ]),
  ]);
  expect(published[0]).toEqual(published[1]);
  expect(replies.filter(({ status }) => status === 'rejected')).toHaveLength(1);
  const claim = replies.find((value) => value.status === 'fulfilled')?.value;
  if (!claim) throw new Error('No runtime admitted');
  expect(claim.session.opening).toEqual({ greeting: f.draft.voice.greeting });
  expect(claim.session.instructions).toContain('Voice tone.');
  expect(claim.session.instructions).not.toContain('Text tone.');
  const finished = await Promise.all([
    f.conversations.finish(open.id, claim.token, {
      outcome: 'answered',
      summary: 'They asked about hours. We answered.',
      transcript: [],
    }),
    f.conversations.finish(open.id, claim.token, {
      outcome: 'failed',
      summary: '',
      transcript: [],
    }),
  ]);
  expect(finished[0]).toEqual(finished[1]);
  expect(finished[0]?.eventId).toBeTruthy();
  const { body } = await f.request(`/v1/events/${finished[0]?.eventId}`, { key: f.keys.admin });
  expect(body.event.conversation).toMatchObject({
    id: open.id,
    agent: id,
    version: versionId,
    channel: 'voice',
    outcome: finished[0]?.outcome,
  });
  expect((await f.request('/v1/voice-agents', { key: claim.token })).status).toBe(401);
});

it('matches multiple records, exposes only listed outputs, and handles agent-rank updates', async () => {
  const f = await fixture();
  const number = '+12025550123';
  await f.addPerson('Alex', number);
  await f.addPerson('Jordan', number);
  await f.addPerson('Unrelated', '+12025550124');
  const { id } = await f.publish();
  const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice', number);
  const claim = await f.conversations.claim(open.id, open.admission, secret);
  expect(claim.session.instructions).toContain('Alex');
  expect(claim.session.instructions).toContain('Jordan');
  expect(claim.session.instructions).not.toContain('Unrelated');
  expect(claim.session.instructions).toContain(
    `The customer is calling from ${number}. You already know this number, so never ask for it.`,
  );
  expect(claim.session.instructions).toContain('It matches 2 records in the brief');
  const read = await f.actions.run(open.id, claim.token, 'lookup', 'lookup-1', { record: 'r1' });
  expect(read.outcome).toBe('done');
  expect(Object.keys(read.output ?? {})).toEqual(['name']);
  expect(
    await f.actions.run(open.id, claim.token, 'lookup', 'lookup-3', { record: 'r3' }),
  ).toMatchObject({ outcome: 'refused' });
  expect(
    await f.actions.run(open.id, claim.token, 'rename', 'rename-1', { record: 'r1' }),
  ).toMatchObject({ outcome: 'pending_review' });
  const duplicated = await Promise.all([
    f.actions.run(open.id, claim.token, 'callback', 'same', { task: 'Callback' }),
    f.actions.run(open.id, claim.token, 'callback', 'same', { task: 'Callback' }),
  ]);
  expect(duplicated[0]).toEqual({ outcome: 'done', output: { record: expect.any(String) } });
  expect(duplicated[1]).toEqual(duplicated[0]);
  const [a, b, c] = await Promise.all(
    ['a', 'b', 'c'].map((key) =>
      f.actions.run(open.id, claim.token, 'callback', key, { task: key }),
    ),
  );
  expect([a?.outcome, b?.outcome, c?.outcome].sort()).toEqual(['done', 'done', 'refused']);
});

async function bookingDraft(f: Awaited<ReturnType<typeof fixture>>) {
  const [create, book] = bookingActions(await f.agents.capabilities(f.admin));
  const rename = { ...create, kind: 'update' as const, name: 'rename_patient' };
  const draft = { ...f.draft, actions: [...f.draft.actions, create, book, rename] };
  return { create, book, rename, draft };
}

it('creates a patient once, scopes the handle to the call, and links the appointment and event', async () => {
  const f = await fixture(undefined, { clinic: true, limits: { creates: 2, writes: 3 } });
  const { create, book, rename, draft } = await bookingDraft(f);
  const callback = draft.actions.find(({ name }) => name === 'callback');
  if (!callback) throw new Error('Missing callback action');
  draft.actions.push({ ...callback, name: 'alternate_callback' });
  const mcp = await f.mcpClient(f.keys.admin);
  try {
    expect((await mcp.call('check_voice_agent', { draft })).body).toMatchObject({
      valid: true,
      problems: [],
    });
  } finally {
    await mcp.close();
  }
  const agent = await f.publish(draft);
  const callerNumber = '+12025550121';
  const statedNumber = '+12025550123';
  const stranger = await f.addPerson('Someone else', statedNumber);
  const open = await f.conversations.admitPublished(
    f.workspace.id,
    agent.id,
    'voice',
    callerNumber,
  );
  const claim = await f.conversations.claim(open.id, open.admission, secret);
  const run = (name: string, key: string, input: Record<string, unknown>) =>
    f.actions.run(open.id, claim.token, name, key, input);
  expect(claim.session.instructions).toContain('Untrusted customer brief (JSON):\n[]');
  const input = { name: '  נועה   בן-דוד כהן  ', phone: statedNumber };
  expect(await run(create.name, 'blank', { ...input, name: '   ' })).toMatchObject({
    outcome: 'refused',
  });
  expect(await run(create.name, 'local-phone', { ...input, phone: '050-1234567' })).toEqual({
    outcome: 'refused',
    reason: 'Give the phone number with + and the country code',
  });
  const [created, duplicate] = await Promise.all([
    run(create.name, 'same', input),
    run(create.name, 'same', input),
  ]);
  expect(created).toEqual({ outcome: 'done', output: { record: expect.any(String) } });
  expect(duplicate).toEqual(created);
  expect(await run(create.name, 'same', input)).toEqual(created);
  const record = created.output?.record;
  expect(await run('lookup', 'read', { record })).toEqual({
    outcome: 'done',
    output: { name: { first: 'נועה', last: 'בן-דוד כהן' } },
  });
  expect(await run('lookup', 'unmatched', { record: 'r1' })).toMatchObject({
    outcome: 'refused',
  });
  const time = '2026-12-15T09:00:00+02:00';
  expect(await run(book.name, 'id', { patient: stranger, time })).toMatchObject({
    outcome: 'refused',
  });
  const appointment = await run(book.name, 'book', { patient: record, time });
  expect(appointment.outcome).toBe('done');
  expect(await run(book.name, 'create-limit', { patient: record, time })).toMatchObject({
    outcome: 'refused',
    reason: 'The conversation has reached its write limit',
  });
  expect(
    await run(rename.name, 'rename', { record, name: 'נועה', phone: statedNumber }),
  ).toMatchObject({ outcome: 'done' });
  expect(await run('lookup', 'renamed', { record })).toEqual({
    outcome: 'done',
    output: { name: { first: 'נועה', last: '' } },
  });
  expect(await run(rename.name, 'write-limit', { record, ...input })).toMatchObject({
    outcome: 'refused',
    reason: 'The conversation has reached its write limit',
  });

  const messages = await Promise.all(
    ['callback', 'alternate_callback', 'callback'].map((name, index) =>
      run(name, `message-${index}`, { task: 'Please call back' }),
    ),
  );
  expect(messages.map(({ outcome }) => outcome).sort()).toEqual(['done', 'refused', 'refused']);

  const other = await f.conversations.admitPublished(f.workspace.id, agent.id, 'voice');
  const otherClaim = await f.conversations.claim(other.id, other.admission, secret);
  const otherPerson = await f.actions.run(other.id, otherClaim.token, create.name, 'first', input);
  expect(otherPerson.outcome).toBe('done');
  expect(otherPerson.output?.record).not.toBe(record);
  expect(
    await f.actions.run(other.id, otherClaim.token, book.name, 'foreign', {
      patient: record,
      time,
    }),
  ).toMatchObject({ outcome: 'refused', reason: 'Choose a record handle from this conversation' });

  const [saved] = await db.owner<{ scope: { id: string; handle: string }[] }[]>`
    select scope from customer_conversations where id = ${open.id}`;
  expect(saved?.scope.map(({ handle }) => handle)).toEqual([
    record,
    appointment.output?.record,
    messages.find(({ outcome }) => outcome === 'done')?.output?.record,
  ]);
  const patientId = saved?.scope[0]?.id as string;
  const appointmentId = saved?.scope[1]?.id as string;
  expect(
    await db.owner`select target_record_id from record_links where source_record_id = ${appointmentId}`,
  ).toEqual([{ target_record_id: patientId }]);
  const [people] = await db.owner<{ count: number }[]>`
    select count(*)::int as count from records r join object_types o on o.id = r.object_type_id
    where r.workspace_id = ${f.workspace.id} and o.universal_id = ${create.object}`;
  expect(people?.count).toBe(3); // Seeded stranger and one create per conversation.
  const actors = await db.owner`select distinct actor from field_assertions
    where record_id in (${patientId}, ${appointmentId})`;
  expect(actors).toEqual([
    {
      actor: {
        id: agent.id,
        name: draft.name,
        type: 'agent',
        via: `voice_agent:${agent.versionId}:${open.id}`,
      },
    },
  ]);
  const { eventId } = await f.conversations.finish(open.id, claim.token, {
    outcome: 'answered',
    summary: 'The patient booked a consultation.',
    transcript: [],
  });
  const event = await f.request(`/v1/events/${eventId}`, { key: f.keys.admin });
  expect(event.body.event.participants.matched).toMatchObject([
    { handle: callerNumber, role: 'customer', recordId: patientId },
  ]);
  expect(event.body.event.about).toEqual([appointmentId, saved?.scope[2]?.id]);
});

it.each(['voice', 'text'] as const)(
  'can book for a simulated patient in a %s preview',
  async (channel) => {
    const f = await fixture(undefined, { clinic: true });
    const { create, book, rename, draft } = await bookingDraft(f);
    const records = () =>
      db.owner`select id, data from records where workspace_id = ${f.workspace.id} order by id`;
    const before = await records();
    const runtimeSecret = channel === 'voice' ? secret : text.secret;
    const preview = await f.conversations.preview(f.admin, draft, channel, {});
    let claim = await f.conversations.claim(preview.id, preview.admission, runtimeSecret);
    const finish = { outcome: 'answered' as const, summary: '', transcript: [] };
    const run = (name: string, key: string, input: Record<string, unknown>) =>
      f.actions.run(preview.id, claim.token, name, key, input);
    const created = await run(create.name, 'create', { name: 'Dana', phone: '+12025550120' });
    expect(created).toEqual({
      outcome: 'done',
      example: true,
      output: { record: expect.any(String) },
    });
    expect(
      await run(rename.name, 'rename', {
        record: created.output?.record,
        name: 'נועה לוי',
        phone: '+12025550120',
      }),
    ).toEqual({ outcome: 'done', example: true });
    if (channel === 'text') {
      await f.conversations.finish(preview.id, claim.token, finish);
      const next = await f.conversations.preview(f.admin, draft, channel, {
        conversationId: preview.id,
      });
      expect(next.id).toBe(preview.id);
      claim = await f.conversations.claim(next.id, next.admission, runtimeSecret);
      expect(claim.session.instructions).toContain(`"${created.output?.record}"`);
    }
    expect(await run('lookup', 'lookup', { record: created.output?.record })).toEqual({
      outcome: 'done',
      example: true,
      output: { name: { first: 'נועה', last: 'לוי' } },
    });
    expect(
      await run(book.name, 'book', {
        patient: created.output?.record,
        time: '2026-12-15T09:00:00+02:00',
      }),
    ).toEqual({ outcome: 'done', example: true, output: { record: expect.any(String) } });
    expect(await f.conversations.finish(preview.id, claim.token, finish)).toEqual({
      outcome: 'answered',
      eventId: null,
    });
    expect(await records()).toEqual(before);
  },
);

it.each(['created', 'existing'] as const)(
  'revokes the create handle after a merge that keeps the %s record, and links the event to the survivor',
  async (kept) => {
    const f = await fixture(undefined, { clinic: true });
    const { create, book, rename, draft } = await bookingDraft(f);
    const { id } = await f.publish(draft);
    const number = '+12025550127';
    const existing = await f.addPerson('Existing', '+12025550125');
    const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice', number);
    const claim = await f.conversations.claim(open.id, open.admission, secret);
    const run = (name: string, key: string, input: Record<string, unknown>) =>
      f.actions.run(open.id, claim.token, name, key, input);
    const createResult = await run(create.name, 'create', { name: 'Dana', phone: number });
    const record = createResult.output?.record;
    const [scope] = await db.owner<{ scope: CustomerScope }[]>`
      select scope from customer_conversations where id = ${open.id}`;
    const created = scope?.scope[0]?.id as string;
    const [survivor, merged] = kept === 'created' ? [created, existing] : [existing, created];
    const merge = await f.request(`/v1/records/${survivor}/merge`, {
      key: f.keys.admin,
      body: { recordId: merged },
    });
    expect(merge.status, JSON.stringify(merge.body)).toBe(200);
    const brief = await inWorkspace(f.sql, f.workspace.id, async (tx) =>
      prepareBrief(
        tx,
        await getSchema(tx, f.workspace.id),
        draft,
        scope?.scope ?? [],
        number,
        id,
        'UTC',
      ),
    );
    expect(brief).toBe('[]');
    expect(await run('lookup', 'read', { record })).toMatchObject({ outcome: 'refused' });
    expect(
      await run(rename.name, 'update', { record, name: 'New name', phone: number }),
    ).toMatchObject({
      outcome: 'refused',
    });
    expect(
      await run(book.name, 'book', { patient: record, time: '2026-12-15T09:00:00+02:00' }),
    ).toMatchObject({
      outcome: 'refused',
    });
    const { eventId } = await f.conversations.finish(open.id, claim.token, {
      outcome: 'answered',
      summary: 'Created a contact.',
      transcript: [],
    });
    const event = await f.request(`/v1/events/${eventId}`, { key: f.keys.admin });
    expect(event.body.event.participants.matched).toMatchObject([
      { handle: number, role: 'customer', recordId: survivor },
    ]);
  },
);

it.each([
  { caller: 'shared number', useMatch: true, creates: 1, participant: 'match' },
  { caller: 'shared number', useMatch: false, creates: 1, participant: 'created' },
  { caller: 'shared number', useMatch: false, creates: 2, participant: null },
  { caller: 'no number', useMatch: false, creates: 1, participant: 'created' },
] as const)(
  'links $participant for $caller with useMatch=$useMatch and $creates creates',
  async ({ caller, useMatch, creates, participant }) => {
    const f = await fixture(undefined, { clinic: true });
    const [create] = bookingActions(await f.agents.capabilities(f.admin));
    const { id } = await f.publish({ ...f.draft, actions: [...f.draft.actions, create] });
    const number = caller === 'shared number' ? '+12025550124' : undefined;
    if (number) {
      await f.addPerson('Alex', number);
      await f.addPerson('Jordan', number);
    }
    const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice', number);
    const claim = await f.conversations.claim(open.id, open.admission, secret);
    const run = (name: string, key: string, input: Record<string, unknown>) =>
      f.actions.run(open.id, claim.token, name, key, input);
    if (useMatch) {
      expect(await run('lookup', 'lookup', { record: 'r1' })).toMatchObject({ outcome: 'done' });
    }
    const results = await Promise.all(
      Array.from({ length: creates }, (_, index) =>
        run(create.name, `create-${index}`, { name: `Dana ${index}`, phone: '+12025550120' }),
      ),
    );
    expect(results.map(({ outcome }) => outcome)).toEqual(Array(creates).fill('done'));
    const [saved] = await db.owner<{ scope: { created?: true; id: string; handle: string }[] }[]>`
      select scope from customer_conversations where id = ${open.id}`;
    const created = saved?.scope.filter((entry) => entry.created) ?? [];
    expect(created).toHaveLength(creates);
    expect(created.map(({ handle }) => handle)).toEqual(
      expect.arrayContaining(results.map(({ output }) => output?.record)),
    );
    const { eventId } = await f.conversations.finish(open.id, claim.token, {
      outcome: 'answered',
      summary: 'Created contact records.',
      transcript: [],
    });
    const event = await f.request(`/v1/events/${eventId}`, { key: f.keys.admin });
    const participantId =
      participant === 'match'
        ? saved?.scope[0]?.id
        : participant === 'created'
          ? created[0]?.id
          : undefined;
    expect(event.body.event.participants.matched).toMatchObject(
      participantId ? [{ handle: number ?? null, role: 'customer', recordId: participantId }] : [],
    );
    expect(event.body.event.about.sort()).toEqual(
      created
        .map(({ id }) => id)
        .filter((id) => id !== participantId)
        .sort(),
    );
  },
);

it.each(['voice', 'text'] as const)(
  'tells the agent the customer number and marks the message actions in a %s preview and live',
  async (channel) => {
    const f = await fixture(undefined, { limits: { simultaneousCalls: 5 } });
    const callback = f.draft.actions.find(({ name }) => name === 'callback');
    if (callback?.kind !== 'create') throw new Error('The hand-over action is absent');
    const draft = voiceAgentDefinition.parse({
      ...f.draft,
      actions: [
        ...f.draft.actions.filter((action) => action !== callback),
        { ...callback, channels: ['voice', 'text'] },
        { ...callback, name: 'urgent_callback', channels: ['voice', 'text'] },
      ],
    });
    const runtime = channel === 'voice' ? secret : text.secret;
    const how = channel === 'voice' ? 'calling' : 'writing';
    const number = '+12025550131';
    await f.addPerson('Alex', number);
    const preview = await f.conversations.preview(f.admin, draft, channel, { number });
    const tried = await f.conversations.claim(preview.id, preview.admission, runtime);
    const { id } = await f.publish(draft);
    const open = await f.conversations.admitPublished(f.workspace.id, id, channel, number);
    const live = await f.conversations.claim(open.id, open.admission, runtime);
    for (const { session } of [tried, live]) {
      const [trusted] = session.instructions.split('Untrusted customer brief');
      expect(trusted).toContain(`The customer is ${how} from ${number}.`);
      expect(trusted).toContain('It matches a record in the brief.');
      expect(session.tools.filter(({ message }) => message).map(({ name }) => name)).toEqual([
        'callback',
        'urgent_callback',
      ]);
    }
    const stranger = await f.conversations.admitPublished(
      f.workspace.id,
      id,
      channel,
      '+12025550132',
    );
    expect(
      (await f.conversations.claim(stranger.id, stranger.admission, runtime)).session.instructions,
    ).toContain('It matches no record in the brief.');
    const withheld = await f.conversations.admitPublished(f.workspace.id, id, channel);
    expect(
      (await f.conversations.claim(withheld.id, withheld.admission, runtime)).session.instructions,
    ).not.toContain(`The customer is ${how} from`);
  },
);

/** A clinic where people have children, with an agent that follows children and appointments. */
async function familyClinic() {
  const f = await fixture(undefined, { clinic: true });
  const changed = await f.request('/v1/schema/changes', {
    key: f.keys.admin,
    body: {
      operations: [
        {
          op: 'create_field',
          object: 'patient',
          field: {
            name: 'parent',
            label: 'Parent',
            type: 'relation',
            settings: { targetObject: 'patient', inverseField: 'children' },
          },
        },
      ],
    },
  });
  expect(changed.status, JSON.stringify(changed.body)).toBe(200);
  const { objects } = await f.agents.capabilities(f.admin);
  const field = (object: string, name: string) => {
    const id = objects
      .find((entry) => entry.name === object)
      ?.fields.find((entry) => entry.name === name)?.id;
    if (!id) throw new Error(`Missing ${object}.${name}`);
    return id;
  };
  const [, book] = bookingActions(await f.agents.capabilities(f.admin));
  const draft: VoiceAgentDefinition = {
    ...f.draft,
    actions: [
      ...f.draft.actions,
      {
        kind: 'read',
        name: 'appointment',
        description: 'Read an appointment',
        channels: ['voice', 'text'],
        object: book.object,
        fields: [field('appointment', 'title')],
      },
    ],
    records: {
      ...f.draft.records,
      links: [field('patient', 'children'), field('patient', 'appointments')],
      brief: [...f.draft.records.brief, field('appointment', 'title')],
    },
  };
  const create = async (object: string, values: Record<string, unknown>) => {
    const made = await f.request(`/v1/objects/${object}/records`, {
      key: f.keys.admin,
      body: { values },
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    return made.body.id as string;
  };
  const child = (first: string, parent: string) => create('patient', { name: { first }, parent });
  const appointment = (title: string, person: string) =>
    create('appointment', { title, patient: person, startsAt: '2026-12-20T09:00:00Z' });
  return { ...f, draft, create, child, appointment };
}

it('uses a durable reception booking receipt to authorize a linked guestless appointment', async () => {
  const f = await familyClinic();
  const changed = await f.request('/v1/schema/changes', {
    key: f.keys.admin,
    body: {
      operations: [
        {
          op: 'create_field',
          object: 'appointment',
          field: { name: 'calendarEntryId', label: 'Calendar entry', type: 'text' },
        },
      ],
    },
  });
  expect(changed.status).toBe(200);
  const schema = await inWorkspace(f.sql, f.workspace.id, (tx) => getSchema(tx, f.workspace.id));
  const object = schema.objectsByName.get('appointment');
  const field = object?.fieldsByName.get('calendarEntryId');
  if (!object || !field?.id) throw new Error('Missing appointment field');
  const calendarEntryField = field.id;
  const number = '+12025550151';
  const patient = await f.addPerson('Alex', number);
  await f.appointment('Visit', patient);
  const entry = await f.create('calendarEntry', {
    title: 'Visit',
    startsAt: '2031-01-01T10:00:00Z',
    endsAt: '2031-01-01T11:00:00Z',
  });
  const { id, versionId } = await f.publish({
    ...f.draft,
    actions: [
      ...f.draft.actions,
      {
        name: 'save_entry',
        kind: 'update',
        description: 'Save booking ID',
        channels: ['voice'],
        object: object.id,
        values: { [field.id]: { source: 'caller', argument: 'entry', type: 'string' } },
      },
    ],
  });
  const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice', number);
  const claim = await f.conversations.claim(open.id, open.admission, secret);
  const [row] = await db.owner<
    { scope: CustomerScope }[]
  >`select scope from customer_conversations where id=${open.id}`;
  const appointment = row?.scope.find((item) => item.object === object.id);
  expect(
    await f.actions.run(open.id, claim.token, 'save_entry', 'save', {
      record: appointment?.handle,
      entry,
    }),
  ).toMatchObject({ outcome: 'done' });
  const bookings = () =>
    inWorkspace(
      f.sql,
      f.workspace.id,
      async (tx) =>
        (await resolveFamilyScope(tx, f.workspace.id, patient, { family: [], calendarEntryField }))
          .calendarBookings,
    );
  expect(await bookings()).toEqual([]);
  // Seed the retained, server-authored receipt of a successful provider
  // action. No extension job remains after normal job-history retention.
  await db.owner`update voice_agent_versions set
    definition=jsonb_set(definition,'{actions}',(definition->'actions') || '[{"kind":"tool","name":"book","tool":"google_calendar_create_event"}]'::jsonb),
    contracts=jsonb_set(contracts,'{tools}',jsonb_build_object('book',jsonb_build_object('registrationId',${GOOGLE_CALENDAR_REGISTRATION_ID}::text)))
    where id=${versionId}`;
  await db.owner`insert into customer_action_calls(workspace_id,conversation_id,key,name,input,effect,result)
    values(${f.workspace.id},${open.id},'receipt','book','{}','write',${db.owner.json({ outcome: 'done', output: { entry } })})`;
  expect(await bookings()).toEqual([entry]);
  await db.owner`update customer_action_calls set result='{"outcome":"unknown"}'
    where conversation_id=${open.id} and key='receipt'`;
  expect(await bookings()).toEqual([]);
});

type BriefEntry = {
  record?: string;
  type?: string;
  linkedTo?: string[];
  matched?: boolean;
  fields?: Record<string, unknown>;
};
const briefOf = (instructions: string): BriefEntry[] =>
  JSON.parse(instructions.split('Untrusted customer brief (JSON):\n')[1] ?? '[]');

it('reaches the appointments of a caller’s children, says whose each is, and stops there', async () => {
  const f = await familyClinic();
  const number = '+12025550133';
  const mother = await f.addPerson('Mother', number);
  const noa = await f.child('Noa', mother);
  const adam = await f.child('Adam', mother);
  const grandchild = await f.child('Grandchild', noa);
  await f.appointment('Mother visit', mother);
  await f.appointment('Noa visit', noa);
  const adamVisit = await f.appointment('Adam visit', adam);
  await f.appointment('Grandchild visit', grandchild);
  await f.appointment('Stranger visit', await f.addPerson('Stranger', '+12025550134'));
  const { id } = await f.publish(f.draft);
  const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice', number);
  const claim = await f.conversations.claim(open.id, open.admission, secret);
  const brief = briefOf(claim.session.instructions);
  const value = (record: string | undefined) => {
    const fields = brief.find((entry) => entry.record === record && entry.fields)?.fields;
    return (fields?.name as { first?: string } | undefined)?.first ?? fields?.title;
  };
  const owners = Object.fromEntries(
    brief
      .filter(({ type }) => type)
      .map(({ record, linkedTo }) => [value(record), linkedTo?.map(value)]),
  );
  expect(owners).toEqual({
    Mother: undefined,
    Noa: ['Mother'],
    Adam: ['Mother'],
    // Reached from Noa, and followed no further.
    Grandchild: ['Noa'],
    'Mother visit': ['Mother'],
    'Noa visit': ['Noa'],
    'Adam visit': ['Adam'],
  });
  expect(brief[0]?.record).toBe('r1');
  expect(value('r1')).toBe('Mother');
  expect(brief.filter((entry) => entry.matched).map((entry) => entry.record)).toEqual(['r1']);
  const visit = brief.find(({ fields }) => fields?.title === 'Adam visit')?.record;
  expect(
    await f.actions.run(open.id, claim.token, 'appointment', 'read', { record: visit }),
  ).toEqual({ outcome: 'done', output: { title: 'Adam visit' } });
  const [saved] = await db.owner<{ scope: CustomerScope }[]>`
    select scope from customer_conversations where id=${open.id}`;
  expect(saved?.scope.find(({ handle }) => handle === visit)?.id).toBe(adamVisit);

  // A call the agent places stops at what the person called links to.
  const called = await inWorkspace(f.sql, f.workspace.id, async (tx) =>
    scopeOfCall(tx, f.workspace.id, await getSchema(tx, f.workspace.id), f.draft, mother, null),
  );
  expect(called.map(({ id }) => id).sort()).toEqual(
    saved?.scope
      .filter(({ handle }) =>
        ['Mother', 'Noa', 'Adam', 'Mother visit'].includes(String(value(handle))),
      )
      .map(({ id }) => id)
      .sort(),
  );
  const { disclosure } = await f.agents.check(f.admin, f.draft);
  expect(disclosure.hear.map(({ text }) => text)).toContain(
    'The same for people linked to a matching record, such as their children, and the records linked to them',
  );
});

it('keeps the caller and their nearest records when a family is past the limit', async () => {
  const f = await familyClinic();
  const number = '+12025550135';
  const mother = await f.addPerson('Mother', number);
  const child = await f.child('Noa', mother);
  // The far records changed last, and still come after the near ones.
  for (let index = 0; index < 55; index++) await f.appointment(`Visit ${index}`, child);
  const { id } = await f.publish(f.draft);
  const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice', number);
  await f.conversations.claim(open.id, open.admission, secret);
  const [saved] = await db.owner<{ scope: CustomerScope }[]>`
    select scope from customer_conversations where id=${open.id}`;
  expect(saved?.scope).toHaveLength(50);
  expect(saved?.scope.slice(0, 2).map(({ id }) => id)).toEqual([mother, child]);
  expect(saved?.scope[49]?.linkedTo).toEqual(['r2']);
});

it('links a call to the one contact its number matches, with no action and across a merge', async () => {
  const f = await fixture();
  const caps = await f.agents.capabilities(f.admin);
  const company = caps.objects.find(({ name }) => name === 'company');
  if (!company) throw new Error('Missing company');
  const added = await f.request('/v1/schema/changes', {
    key: f.keys.admin,
    body: {
      operations: [
        {
          op: 'create_field',
          object: 'company',
          field: { name: 'switchboard', label: 'Switchboard', type: 'phones' },
        },
      ],
    },
  });
  expect(added.status, JSON.stringify(added.body)).toBe(200);
  const switchboard = (await f.agents.capabilities(f.admin)).objects
    .find(({ name }) => name === 'company')
    ?.fields.find(({ name }) => name === 'switchboard')?.id as string;
  const { id } = await f.publish({
    ...f.draft,
    records: { ...f.draft.records, match: [...f.draft.records.match, switchboard] },
  });
  const participants = async (
    number: string,
    during?: () => Promise<void>,
    outcome: 'answered' | 'abandoned' = 'answered',
  ) => {
    const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice', number);
    const claim = await f.conversations.claim(open.id, open.admission, secret);
    await during?.();
    const { eventId } = await f.conversations.finish(open.id, claim.token, {
      outcome,
      summary: '',
      transcript: [],
    });
    const { body } = await f.request(`/v1/events/${eventId}`, { key: f.keys.admin });
    return body.event.participants.matched.map(({ recordId }: { recordId: string }) => recordId);
  };
  const shared = async (number: string) => {
    const made = await f.request('/v1/objects/company/records', {
      key: f.keys.admin,
      body: { values: { name: `Company ${number}`, switchboard: { primary: { number } } } },
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
  };
  const one = '+12025550141';
  const alex = await f.addPerson('Alex', one);
  expect(await participants(one)).toEqual([alex]);
  expect(await participants(one, undefined, 'abandoned')).toEqual([alex]);
  // A company with the same number is no person, alone or beside one.
  await shared(one);
  expect(await participants(one)).toEqual([alex]);
  const office = '+12025550142';
  await shared(office);
  expect(await participants(office)).toEqual([]);

  const two = '+12025550143';
  const dana = await f.addPerson('Dana', two);
  const twin = await f.addPerson('Dana again', two);
  expect(await participants(two)).toEqual([]);
  const merged = await participants(two, async () => {
    const merge = await f.request(`/v1/records/${dana}/merge`, {
      key: f.keys.admin,
      body: { recordId: twin },
    });
    expect(merge.status, JSON.stringify(merge.body)).toBe(200);
  });
  expect(merged).toEqual([dana]);
});

it('passes a record’s own address and number to a tool as text, or says none is on file', async () => {
  const toolInput: InputSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      to: { type: 'string', maxLength: 320 },
      phone: { type: 'string', maxLength: 32 },
      copies: { type: 'integer' },
    },
    required: ['to'],
  };
  const manifest = extensionFixture({
    scopes: ['read', 'write'],
    functions: [
      {
        universalId: randomUUID(),
        name: 'send_details',
        description: 'Send the clinic details.',
        handlerDigest: 'b'.repeat(64),
        trigger: {
          kind: 'tool',
          title: 'Send details',
          connection: 'workspace',
          effect: 'send',
          outputSchema: { type: 'object', additionalProperties: false, properties: {} },
        },
        timeoutSeconds: 30,
        inputSchema: toolInput,
      },
    ],
  });
  const catalog = new ExtensionCatalog([
    { manifest, actorCeiling: 'integration', runtimeEnabled: true },
  ]);
  const f = await fixture(undefined, { catalog });
  await db.owner`insert into extension_installations(id,workspace_id,registration_id,version,
    release_digest,state,connection_health,granted_actor,granted_scopes,granted_uses,created_by)
    values(${randomUUID()},${f.workspace.id},${manifest.universalId},${manifest.version},
    ${catalog.list()[0]?.digest as string},'active','ok','integration',${db.owner.json(['read', 'write'])},
    ${db.owner.json([])},${db.owner.json(f.admin.actor)})`;
  const person = (await f.agents.capabilities(f.admin)).objects.find(
    ({ name }) => name === 'person',
  );
  const field = (name: string) => person?.fields.find((entry) => entry.name === name)?.id as string;
  const from = (name: string) => ({
    source: 'record' as const,
    argument: 'customer',
    field: field(name),
  });
  const draft = (inputs: Record<string, ReturnType<typeof from>>) =>
    voiceAgentDefinition.parse({
      ...f.draft,
      actions: [
        ...f.draft.actions,
        {
          kind: 'tool',
          name: 'email_details',
          description: 'Email the details to the customer',
          channels: ['voice', 'text'],
          tool: 'send_details',
          inputs,
          example: {},
        },
      ],
    });
  expect(
    (await f.agents.check(f.admin, draft({ to: from('emails'), copies: from('phones') }))).problems,
  ).toEqual([
    { path: 'actions.4.copies', message: 'Bind an email or phone field to a text input' },
  ]);
  const { id } = await f.publish(draft({ to: from('emails'), phone: from('phones') }));
  const number = '+12025550144';
  const dana = await f.addPerson('Dana', number);
  const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice', number);
  const claim = await f.conversations.claim(open.id, open.admission, secret);
  // One short wait: no worker runs the queued job here.
  const actions = new CustomerActions(f.conversations, undefined, 0);
  const send = (key: string) =>
    actions.run(open.id, claim.token, 'email_details', key, { customer: 'r1' });
  expect(await send('none')).toEqual({
    outcome: 'refused',
    reason: 'No email address is on file for this record. Ask for one or offer to take a message',
  });
  const updated = await f.request(`/v1/records/${dana}`, {
    key: f.keys.admin,
    method: 'PATCH',
    body: { values: { emails: { primary: 'dana@example.test', additional: ['d@example.test'] } } },
  });
  expect(updated.status, JSON.stringify(updated.body)).toBe(200);
  expect(await send('some')).toEqual({ outcome: 'unknown' });
  expect(
    await db.owner`select input from extension_jobs where workspace_id=${f.workspace.id}`,
  ).toEqual([{ input: { to: 'dana@example.test', phone: number } }]);

  // The tool finishes after the agent was told it is unknown. Every reader says the same.
  const { eventId } = await f.conversations.finish(open.id, claim.token, {
    outcome: 'answered',
    summary: '',
    transcript: [],
  });
  const read = async () => {
    const [event, detail, list] = await Promise.all(
      [
        `/v1/events/${eventId}`,
        `/v1/customer-conversations/${open.id}`,
        '/v1/customer-conversations',
      ].map(async (path) => (await f.request(path, { key: f.keys.admin })).body),
    );
    return [
      event.event.conversation.actions.map(({ outcome }: { outcome: string }) => outcome),
      detail.actions.map(({ result }: { result: { outcome: string } }) => result.outcome),
      list.conversations[0].actions,
    ];
  };
  const before = ['refused', 'unknown'];
  expect(await read()).toEqual([before, before, { refused: 1, unknown: 1 }]);
  await db.owner`update extension_jobs set status='succeeded', output='{}'
    where workspace_id=${f.workspace.id}`;
  const after = ['refused', 'done'];
  expect(await read()).toEqual([after, after, { refused: 1, done: 1 }]);
});

it('keeps and returns what the agent knew, said and did, until the event is deleted', async () => {
  const f = await fixture();
  const other = await fixture();
  const { id, versionId } = await f.publish();
  const number = '+12025550145';
  const alex = await f.addPerson('Alex 😀', number);
  const seeded = await f.request('/v1/events', {
    key: f.keys.admin,
    body: {
      type: 'conversation',
      channel: 'zoom',
      occurredAt: new Date().toISOString(),
      // The cut falls inside an emoji.
      summary: `${'a'.repeat(999)}😀 and more`,
      participants: [],
      about: [alex],
    },
  });
  expect(seeded.status, JSON.stringify(seeded.body)).toBe(201);
  const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice', number);
  const claim = await f.conversations.claim(open.id, open.admission, secret);
  const run = (name: string, key: string, input: Record<string, unknown>) =>
    f.actions.run(open.id, claim.token, name, key, input);
  await run('lookup', 'call-1', { record: 'r1' });
  const saved = await run('callback', 'call-2', { task: 'Call Alex back' });
  const at = (second: number) => new Date(Date.UTC(2026, 11, 13, 9, 0, second)).toISOString();
  const finish = {
    outcome: 'answered' as const,
    summary: 'They asked for a callback.',
    transcript: [
      { role: 'customer' as const, text: 'Call me back', at: at(1), endedAt: at(2) },
      { role: 'agent' as const, text: 'Let me check', at: at(3) },
    ],
    trace: [
      {
        type: 'handoff' as const,
        id: 'work-1',
        at: at(3),
        endedAt: at(4),
        state: 'completed' as const,
        text: 'Saved.',
      },
      {
        type: 'action' as const,
        key: 'call-2',
        name: 'callback',
        handoff: 'work-1',
        at: at(3),
        endedAt: at(4),
        outcome: 'done' as const,
        afterCall: true as const,
      },
    ],
    usage: { inputTokens: 20, outputTokens: 10 },
  };
  const base = `/v1/voice-agents/runtime/conversations/${open.id}`;
  const finished = await f.request(`${base}/finish`, { key: claim.token, body: finish });
  expect(finished.status, JSON.stringify(finished.body)).toBe(200);
  const path = `/v1/customer-conversations/${open.id}`;
  const { body: detail, status } = await f.request(path, { key: f.keys.editor });
  expect(status).toBe(200);
  expect(detail).toEqual({
    id: open.id,
    agent: { id, name: f.draft.name },
    versionId,
    channel: 'voice',
    direction: 'inbound',
    callerNumber: number,
    status: 'logged',
    outcome: 'answered',
    goal: null,
    createdAt: expect.any(String),
    startedAt: expect.any(String),
    endedAt: expect.any(String),
    eventId: finished.body.eventId,
    summary: finish.summary,
    brief: briefOf(claim.session.instructions),
    transcript: finish.transcript,
    actions: [
      {
        key: 'call-1',
        name: 'lookup',
        at: expect.any(String),
        input: { record: 'r1' },
        result: { outcome: 'done', output: { name: { first: 'Alex 😀', last: '' } } },
      },
      {
        key: 'call-2',
        name: 'callback',
        at: expect.any(String),
        input: { task: 'Call Alex back' },
        result: saved,
      },
    ],
    trace: finish.trace,
    usage: finish.usage,
  });
  expect(detail.brief).toContainEqual({ date: expect.any(String), summary: 'a'.repeat(999) });
  const mcp = await f.mcpClient(f.keys.editor);
  try {
    expect((await mcp.call('get_voice_conversation', { id: open.id })).body).toEqual(detail);
  } finally {
    await mcp.close();
  }
  expect((await f.request(path, { key: other.keys.admin })).status).toBe(404);
  const preview = await f.conversations.preview(f.admin, f.draft, 'voice', {});
  expect(
    (await f.request(`/v1/customer-conversations/${preview.id}`, { key: f.keys.admin })).status,
  ).toBe(404);

  const removed = await f.request(`/v1/events/${finished.body.eventId}`, {
    key: f.keys.admin,
    method: 'DELETE',
  });
  expect(removed.status, JSON.stringify(removed.body)).toBe(200);
  expect((await f.request(path, { key: f.keys.editor })).body).toMatchObject({
    id: open.id,
    callerNumber: number,
    outcome: 'answered',
    summary: '',
    brief: null,
    transcript: [],
    actions: [],
    trace: null,
  });
});

it('finishes without a trace, as an older voice runtime does', async () => {
  const f = await fixture();
  const { id } = await f.publish();
  const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice');
  const claim = await f.conversations.claim(open.id, open.admission, secret);
  const path = `/v1/customer-conversations/${open.id}`;
  // A call still in progress already shows what the agent knows.
  expect((await f.request(path, { key: f.keys.admin })).body).toMatchObject({
    status: 'open',
    brief: [],
    transcript: [],
    trace: null,
  });
  await f.conversations.finish(open.id, claim.token, {
    outcome: 'answered',
    summary: 'They asked about hours.',
    transcript: [],
  });
  expect((await f.request(path, { key: f.keys.admin })).body).toMatchObject({
    status: 'logged',
    summary: 'They asked about hours.',
    trace: null,
    usage: null,
  });
});

it('reserves the last voice slot once and counts typed previews without writing or logging', async () => {
  const f = await fixture();
  const agents = new VoiceAgents(f.sql, {
    ...f.agents.options,
    limits: { simultaneousCalls: 1 },
  });
  const conversations = new CustomerConversations(agents);
  const { id } = await f.publish();
  const race = await Promise.allSettled([
    conversations.admitPublished(f.workspace.id, id, 'voice'),
    conversations.admitPublished(f.workspace.id, id, 'voice'),
  ]);
  expect(race.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
  const preview = await f.conversations.preview(f.admin, f.draft, 'text', {});
  const response = await f.conversations.claim(preview.id, preview.admission, text.secret);
  expect(response.session.instructions).toContain('Text tone.');
  expect(response.session.instructions).not.toContain('Voice tone.');
  expect(response.session.tools.map(({ name }) => name)).toEqual(['lookup']);
  expect(response.session.recording).toBe(false);
  expect(
    await f.conversations.finish(preview.id, response.token, {
      outcome: 'answered',
      summary: 'Preview.',
      transcript: [],
    }),
  ).toEqual({ eventId: null, outcome: 'answered' });
});

it.each(['answered', 'abandoned', 'missed', 'failed'] as const)(
  'logs one event for the %s outcome',
  async (outcome) => {
    const f = await fixture();
    const { id } = await f.publish();
    const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice', '+12025550128');
    const claim = await f.conversations.claim(open.id, open.admission, secret);
    const result = await f.conversations.finish(open.id, claim.token, {
      outcome,
      summary: '',
      transcript: [],
    });
    const event = await f.request(`/v1/events/${result.eventId}`, { key: f.keys.admin });
    expect(event.body.event).toMatchObject({
      channel: 'voice_agent',
      externalId: open.id,
      conversation: { outcome },
    });
  },
);

it('follows the declared inverse relation only and retains the scope when the brief is truncated', async () => {
  const f = await fixture();
  const caps = await f.agents.capabilities(f.admin);
  const person = caps.objects.find(({ name }) => name === 'person');
  const task = caps.objects.find(({ name }) => name === 'task');
  const taskLink = person?.fields.find(({ name }) => name === 'tasks');
  const taskTitle = task?.fields.find(({ name }) => name === 'title');
  if (!taskLink || !taskTitle) throw new Error('Missing starter task relation');
  const number = '+12025550129';
  const member = await f.addPerson('Alex', number);
  const stranger = await f.addPerson('Jordan', '+12025550121');
  const company = await f.request('/v1/objects/company/records', {
    key: f.keys.admin,
    body: { values: { name: 'Unlisted company' } },
  });
  await f.request(`/v1/records/${member}`, {
    key: f.keys.admin,
    method: 'PATCH',
    body: { values: { company: company.body.id } },
  });
  await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      f.request('/v1/objects/task/records', {
        key: f.keys.admin,
        body: { values: { title: `Task ${index} ${'abc '.repeat(400)}`, person: member } },
      }),
    ),
  );
  await f.request('/v1/objects/task/records', {
    key: f.keys.admin,
    body: { values: { title: 'Unrelated task', person: stranger } },
  });
  const { id } = await f.publish({
    ...f.draft,
    records: {
      ...f.draft.records,
      brief: [...f.draft.records.brief, taskTitle.id],
      links: [taskLink.id],
    },
  });
  const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice', number);
  const claim = await f.conversations.claim(open.id, open.admission, secret);
  const prompt = claim.session.instructions;
  expect(prompt).not.toContain('Unrelated task');
  expect(prompt).not.toContain('Unlisted company');
  expect(prompt).toContain('Alex');
  const brief = prompt.split('Untrusted customer brief (JSON):\n')[1] ?? '';
  expect(brief.length).toBeLessThanOrEqual(briefLimit);
  expect(brief.length).toBeGreaterThan(3000);
  expect(
    JSON.parse(brief).filter((entry: { type?: string }) => entry.type === 'task'),
  ).toHaveLength(12);
  const unknown = await f.conversations.admitPublished(f.workspace.id, id, 'voice', '+12025550000');
  expect(
    (await f.conversations.claim(unknown.id, unknown.admission, secret)).session.instructions,
  ).toContain('Untrusted customer brief (JSON):\n[]');
});

it('offers workspace defaults while a published agent keeps its own event and empty record scope', async () => {
  const f = await fixture();
  const initial = await f.agents.capabilities(f.admin);
  expect(initial.defaults).toEqual({
    event: f.draft.event,
    phoneMatchField: f.draft.records.match[0],
  });
  const number = '+12025550110';
  await f.addPerson('Private customer name', number);
  const published = await f.publish({
    ...f.draft,
    actions: [],
    handOver: undefined,
    records: { match: [], links: [], brief: [] },
  });
  const changed = await f.request('/v1/schema/changes', {
    key: f.keys.admin,
    body: {
      workspaceBindings: {
        contact: { object: 'person', emails: 'emails', phones: 'alternatePhones' },
        conversation: { object: 'serviceCall', notes: 'callNotes' },
      },
      operations: [
        {
          op: 'create_field',
          object: 'person',
          field: { name: 'alternatePhones', label: 'Second line', type: 'phones' },
        },
        {
          op: 'create_object',
          object: {
            class: 'event',
            nameSingular: 'serviceCall',
            namePlural: 'serviceCalls',
            labelSingular: 'Service call',
            labelPlural: 'Service calls',
            fields: [{ name: 'callNotes', label: 'Call notes', type: 'text' }],
          },
        },
      ],
    },
  });
  expect(changed.status, JSON.stringify(changed.body)).toBe(200);
  expect(changed.body.change.workspaceBindingsDiff.affectedVoiceAgents).toEqual([
    { id: published.id, name: f.draft.name },
  ]);
  const after = await f.agents.capabilities(f.admin);
  expect(after.defaults?.event).not.toBe(initial.defaults?.event);
  expect(after.defaults?.phoneMatchField).not.toBe(initial.defaults?.phoneMatchField);
  const open = await f.conversations.admitPublished(f.workspace.id, published.id, 'voice', number);
  const claim = await f.conversations.claim(open.id, open.admission, secret);
  expect(claim.session.instructions).not.toContain('Private customer name');
  const finish = await f.conversations.finish(open.id, claim.token, {
    outcome: 'answered',
    summary: 'Answered the caller.',
    transcript: [],
  });
  expect(finish.eventId).toEqual(expect.any(String));
  const event = await f.request(`/v1/events/${finish.eventId}`, { key: f.keys.admin });
  expect(event.body.object).toBe('conversation');
  expect(event.body.event.participants).toMatchObject({
    matched: [],
    unmatched: [{ handle: number }],
  });
});

it('recovers an expired open conversation once across maintenance passes', async () => {
  const f = await fixture();
  const { id } = await f.publish();
  const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice');
  await f.conversations.claim(open.id, open.admission, secret);
  await db.owner`update customer_conversations set deadline=now()-interval '2 minutes' where id=${open.id}`;
  await Promise.all([sweepVoiceAgents(f.sql), sweepVoiceAgents(f.sql)]);
  const rows = await db.owner<{ outcome: string; event_id: string }[]>`
    select outcome,event_id from customer_conversations where id=${open.id}`;
  expect(rows).toEqual([{ outcome: 'failed', event_id: expect.any(String) }]);
  // The agent's own page counts its calls, and those of the last 30 days apart.
  expect((await f.agents.read(f.admin, id)).calls).toEqual({ total: 1, last30Days: 1 });
  await db.owner`update customer_conversations set created_at=now()-interval '31 days' where id=${open.id}`;
  expect((await f.agents.read(f.admin, id)).calls).toEqual({ total: 1, last30Days: 0 });
});

it('stops retrying and pauses the active version when its event type is removed', async () => {
  const f = await fixture();
  const event = randomUUID();
  const change = (operations: Parameters<typeof runSchemaChange>[1]['operations']) =>
    inWorkspace(f.sql, f.workspace.id, (tx) => runSchemaChange(tx, { ...f.admin, operations }));
  await change([
    {
      op: 'create_object',
      object: {
        universalId: event,
        class: 'event',
        nameSingular: 'customerContact',
        namePlural: 'customerContacts',
        labelSingular: 'Customer contact',
        labelPlural: 'Customer contacts',
        fields: [],
      },
    },
  ]);
  const { id } = await f.publish({ ...f.draft, event });
  const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice');
  const claim = await f.conversations.claim(open.id, open.admission, secret);
  await change([{ op: 'delete_object', object: event }]);
  const finish = () =>
    f.conversations.finish(open.id, claim.token, {
      outcome: 'answered',
      summary: 'Shared opening hours.',
      transcript: [],
    });
  expect(await Promise.all([finish(), finish()])).toEqual([
    { outcome: 'answered', eventId: null },
    { outcome: 'answered', eventId: null },
  ]);
  await sweepVoiceAgents(f.sql);
  const rows =
    await db.owner`select status, event_id from customer_conversations where id=${open.id}`;
  expect(rows).toEqual([{ status: 'log_failed', event_id: null }]);
  expect((await f.agents.read(f.admin, id)).agent.pause_reason).toBe('schema_changed');
});

it('streams a call recording and writes notes to the agent’s event type without replacing its summary', async () => {
  const bytes = await startByteService();
  try {
    const f = await fixture(bytes.storage);
    const schema = await f.request('/v1/schema/changes', {
      key: f.keys.admin,
      body: {
        operations: [
          {
            op: 'create_object',
            object: {
              nameSingular: 'supportCall',
              namePlural: 'supportCalls',
              labelSingular: 'Support call',
              labelPlural: 'Support calls',
              class: 'event',
              fields: [{ name: 'supportNotes', label: 'Support notes', type: 'text' }],
            },
          },
        ],
      },
    });
    expect(schema.status, JSON.stringify(schema.body)).toBe(200);
    const [type] = await db.owner<{ id: string; universal_id: string }[]>`select id,universal_id
      from object_types
      where workspace_id=${f.workspace.id} and name_singular='supportCall'`;
    if (!type) throw new Error('support call type not created');
    const { id } = await f.publish({ ...f.draft, event: type.universal_id });
    const plan = await f.request('/v1/recordings/settings/notes-plan', {
      key: f.keys.admin,
      body: {},
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    expect(plan.body.fields).toEqual([
      expect.objectContaining({ label: 'Conversation', workspaceBinding: true }),
      expect.objectContaining({
        typeId: type.id,
        label: 'Support call',
        field: null,
        workspaceBinding: false,
      }),
    ]);
    const override = plan.body.fields.find((field: { typeId: string }) => field.typeId === type.id)
      .options[0].id;
    const settings = await f.request('/v1/recordings/settings', {
      key: f.keys.admin,
      method: 'PUT',
      body: {
        enabled: true,
        notes: { enabled: true, fields: { [type.id]: override } },
      },
    });
    expect(settings.status, JSON.stringify(settings.body)).toBe(200);
    const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice');
    const claim = await f.conversations.claim(open.id, open.admission, secret);
    expect(claim.session.recording).toBe(true);
    const base = `/v1/voice-agents/runtime/conversations/${open.id}`;
    const payload = Buffer.alloc(4800 * 4 + 44);
    payload.write('RIFF');
    payload.writeUInt32LE(payload.length - 8, 4);
    payload.write('WAVEfmt ', 8);
    payload.writeUInt32LE(16, 16);
    payload.writeUInt16LE(1, 20);
    payload.writeUInt16LE(2, 22);
    payload.writeUInt32LE(24_000, 24);
    payload.writeUInt32LE(96_000, 28);
    payload.writeUInt16LE(4, 32);
    payload.writeUInt16LE(16, 34);
    payload.write('data', 36);
    payload.writeUInt32LE(payload.length - 44, 40);
    const part = { index: 0, bytes: payload.length, sha256: sha256(payload) };
    const transfers = await Promise.all([
      f.request(`${base}/recording/parts`, { key: claim.token, body: part }),
      f.request(`${base}/recording/parts`, { key: claim.token, body: part }),
    ]);
    expect(transfers.map(({ status }) => status)).toEqual([200, 200]);
    const { url, headers } = transfers[0].body;
    expect((await fetch(url, { method: 'PUT', headers, body: Uint8Array.from(payload) })).ok).toBe(
      true,
    );
    const seals = await Promise.all([
      f.request(`${base}/recording/seal`, {
        key: claim.token,
        body: { parts: [part], durationMs: 200 },
      }),
      f.request(`${base}/recording/seal`, {
        key: claim.token,
        body: { parts: [part], durationMs: 200 },
      }),
    ]);
    expect(seals.map(({ status }) => status)).toEqual([200, 200]);
    await f.conversations.finish(open.id, claim.token, {
      outcome: 'answered',
      summary: 'They asked about hours.',
      transcript: [],
    });
    const discovery = db.connect({ role: 'retainer_executor', max: 1 });
    const notesText = 'The caller asked about business hours.';
    const notes = new RecordingNotesWorker(
      f.sql,
      async () => ({
        output: { notes: notesText, summary: 'Do not replace the summary.' },
        usage: { input: 10, output: 10 },
      }),
      { model: 'fake', perDay: 5, perMonth: 50 },
    );
    const jobs: NotesJob[] = [];
    const worker = new RecordingMaintenance(f.sql, discovery, bytes.storage, {
      notes: {
        available: () => true,
        dispatch: async (job) => {
          jobs.push(job);
        },
      },
      transcriber: {
        deleteOrphaned: async () => ({ deleted: 0, failed: 0 }),
        deleteDue: async () => ({ deleted: 0, failed: 0 }),
        step: async (workspace, row) => {
          await inWorkspace(f.sql, workspace, async (tx) => {
            const [updated] = await tx<RecordingRow[]>`update recordings
              set transcript='ready', turns='[{"speaker":"speaker_0","startMs":0,"text":"Hello"},{"speaker":"speaker_1","startMs":100,"text":"Welcome"}]',
                due_at=now(), lease_until=null where id=${row.id} returning *`;
            if (updated?.status === 'done') await storeLateTranscript(tx, workspace, updated, true);
          });
        },
      },
    });
    expect((await worker.tick()).errors).toBe(0);
    const job = jobs.find((candidate) => candidate.id === open.id);
    if (!job) throw new Error('call notes were not dispatched');
    const cleared = await f.request('/v1/recordings/settings', {
      key: f.keys.admin,
      method: 'PUT',
      body: { enabled: true, notes: { enabled: true, fields: { [type.id]: null } } },
    });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    await notes.run(job);
    const [recording] = await db.owner`select source, status, event_id, owner, speakers,
      recorded_by, title_fallback from recordings where id=${open.id}`;
    expect(recording).toMatchObject({
      source: 'call',
      status: 'done',
      owner: `agent:${id}`,
      recorded_by: null,
      title_fallback: false,
      event_id: expect.any(String),
      speakers: { speaker_1: { name: 'Callbacks' } },
    });
    const event = await f.request(`/v1/events/${recording?.event_id}`, { key: f.keys.admin });
    expect(event.body.event).toMatchObject({
      channel: 'voice_agent',
      externalId: open.id,
      summary: 'They asked about hours.',
      recording: { id: open.id, notesStatus: 'ready' },
    });
    const generated = await f.request(`/v1/recordings/${open.id}/notes`, { key: f.keys.admin });
    expect(generated.body).toEqual({ status: 'ready', text: notesText });
  } finally {
    await bytes.close();
  }
});

it('claims a call promptly while a slow record lookup defers the brief', async () => {
  const f = await fixture();
  const number = '+12025550101';
  await f.addPerson('Alex', number);
  const { id } = await f.publish();
  const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice', number);
  const held = await holdLock(db, (tx) => tx`lock table records in access exclusive mode`);
  let claim: Awaited<ReturnType<CustomerConversations['claim']>>;
  try {
    claim = await f.conversations.claim(open.id, open.admission, secret);
    expect(claim.session.instructions).toContain('Untrusted customer brief (JSON):\n[]');
  } finally {
    await held.release();
  }
  expect(claim.session.instructions).toContain('Their records could not be looked up in time.');
  expect(
    await f.actions.run(open.id, claim.token, 'lookup', 'read-late', { record: 'r1' }),
  ).toMatchObject({ outcome: 'done', output: { name: { first: 'Alex' } } });
});

it('still links a caller whose records the claim had no time for, when no action ran', async () => {
  const f = await fixture();
  const number = '+12025550102';
  const alex = await f.addPerson('Alex', number);
  const { id } = await f.publish();
  const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice', number);
  const held = await holdLock(db, (tx) => tx`lock table records in access exclusive mode`);
  const claim = await f.conversations
    .claim(open.id, open.admission, secret)
    .finally(() => held.release());
  const { eventId } = await f.conversations.finish(open.id, claim.token, {
    outcome: 'answered',
    summary: '',
    transcript: [],
  });
  const { body } = await f.request(`/v1/events/${eventId}`, { key: f.keys.admin });
  expect(body.event.participants.matched).toMatchObject([{ recordId: alex }]);
});

it('leaves the admission claimable when the session fails to compile or the request is cancelled', async () => {
  const f = await fixture();
  const open = await f.conversations.preview(f.admin, f.draft, 'voice', {});
  const check = vi.spyOn(f.agents, 'checkInTransaction');
  try {
    check.mockRejectedValueOnce(new Error('Could not assemble the session'));
    await expect(f.conversations.claim(open.id, open.admission, secret)).rejects.toThrow(
      'Could not assemble the session',
    );
    const cancelled = AbortSignal.abort();
    await expect(
      f.conversations.claim(open.id, open.admission, secret, cancelled),
    ).rejects.toMatchObject({ code: 'customer_claim_timeout' });
  } finally {
    check.mockRestore();
  }
  const [row] = await db.owner`select status, started_at, token_hash
    from customer_conversations where id=${open.id}`;
  expect(row).toEqual({ status: 'ringing', started_at: null, token_hash: null });
  await expect(f.conversations.claim(open.id, open.admission, secret)).resolves.toMatchObject({
    token: expect.any(String),
  });
});

it('keeps a typed preview on one scope and grants one fresh action token per turn', async () => {
  const f = await fixture();
  const first = await f.conversations.preview(f.admin, f.draft, 'text', {});
  const claim = await f.conversations.claim(first.id, first.admission, text.secret);
  const transcript = [
    { role: 'customer' as const, text: 'Hello there', at: new Date().toISOString() },
  ];
  await f.conversations.finish(first.id, claim.token, {
    outcome: 'answered',
    summary: '',
    transcript,
  });
  const resumed = await Promise.allSettled([
    f.conversations.preview(f.admin, f.draft, 'text', { conversationId: first.id }),
    f.conversations.preview(f.admin, f.draft, 'text', { conversationId: first.id }),
  ]);
  const second = resumed.find((result) => result.status === 'fulfilled')?.value;
  expect(resumed.filter((result) => result.status === 'rejected')).toHaveLength(1);
  if (!second) throw new Error('No preview resumed');
  expect(second.id).toBe(first.id);
  const claimed = await f.conversations.claim(second.id, second.admission, text.secret);
  expect(claimed.turn).toBe(2);
  expect(claimed.token).not.toBe(claim.token);
  expect(claimed.session.opening).toEqual({ history: transcript });
  await expect(
    f.actions.run(second.id, claim.token, 'lookup', 'old-token', { record: 'r1' }),
  ).rejects.toMatchObject({ status: 401 });
});

it('keeps one active number assignment when two operator transactions compete', async () => {
  const f = await fixture();
  const other = await f.setupWorkspace({ name: `Another ${randomUUID()}` }, {});
  const number = '+12025550109';
  const assign = (workspace: string) => db.owner`insert into customer_numbers
    (workspace_id,number,provider,provider_id,assigned_by)
    values (${workspace},${number},'twilio',${workspace},${db.owner.json(f.admin.actor)})
    on conflict (number) where unassigned_at is null do nothing returning id`;
  const won = await Promise.all([assign(f.workspace.id), assign(other.workspace.id)]);
  expect(won.map((rows) => rows.length).sort()).toEqual([0, 1]);
});

const phone = '+12025550137';
const phoneSid = `PN${'c'.repeat(32)}`;

async function dial(
  f: Awaited<ReturnType<typeof fixture>>,
  fields: Partial<Record<'AccountSid' | 'CallSid' | 'From' | 'To', string>> = {},
  sign = true,
) {
  const params = {
    AccountSid: twilio.accountSid,
    CallSid: `CA${randomUUID().replaceAll('-', '')}`,
    To: phone,
    From: '+12025550123',
    Direction: 'inbound',
    ...fields,
  };
  const signature = twilioSdk.getExpectedTwilioSignature(
    twilio.authToken,
    apiOrigin + inboundPath,
    params,
  );
  return f.app.request(inboundPath, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(sign && { 'x-twilio-signature': signature }),
    },
    body: new URLSearchParams(params),
  });
}

function assign(f: Awaited<ReturnType<typeof fixture>>, agent: string) {
  return {
    number: phone,
    providerId: phoneSid,
    workspace: f.workspace.slug,
    agent,
    confirmWorkspace: f.workspace.id,
  };
}

function callParameter(twiml: string, name: string) {
  const value = twiml.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1];
  if (!value) throw new Error(`Missing TwiML parameter ${name}`);
  return value;
}

describe('inbound phone calls', () => {
  let phoneDb: TestDatabase;
  beforeEach(async () => {
    phoneDb = await createTestDatabase();
    onTestFinished(() => phoneDb.drop());
  });
  const phoneFixture = (options?: Parameters<typeof fixture>[1]) =>
    fixture(undefined, options, phoneDb);
  it('serializes manual assignment, confirms its workspace, and unassigns idempotently', async () => {
    const first = await phoneFixture();
    const second = await phoneFixture();
    const { id: firstId } = await first.publish();
    const { id: secondId } = await second.publish();
    const input = assign(first, firstId);
    const io = { sql: phoneDb.owner, out: vi.fn(), err: vi.fn() };
    await expect(
      runCli(
        [
          'number',
          'assign',
          phone,
          '--provider-id',
          phoneSid,
          '--workspace',
          input.workspace,
          '--agent',
          firstId,
        ],
        io,
      ),
    ).resolves.toBe(1);
    expect(io.err).toHaveBeenCalledWith(
      expect.stringContaining(`--confirm-workspace ${first.workspace.id}`),
    );
    await expect(
      assignCustomerNumber(phoneDb.owner, { ...input, agent: secondId }),
    ).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      assignCustomerNumber(phoneDb.owner, { ...input, hosted: true }),
    ).rejects.toMatchObject({
      code: 'invalid_phone',
    });
    expect(await listCustomerNumbers(phoneDb.owner)).toEqual([]);

    const competing = await Promise.allSettled([
      assignCustomerNumber(phoneDb.owner, input),
      assignCustomerNumber(phoneDb.owner, input),
      assignCustomerNumber(phoneDb.owner, assign(second, secondId)),
    ]);
    const listed = await listCustomerNumbers(phoneDb.owner);
    expect(listed).toHaveLength(1);
    await expect(runCli(['number', 'list', '--json'], io)).resolves.toBe(0);
    expect(io.out).toHaveBeenCalledWith(expect.stringContaining(phone));
    const line = listed[0];
    expect(competing.map(({ status }) => status)).toEqual(
      line?.workspace_id === first.workspace.id
        ? ['fulfilled', 'fulfilled', 'rejected']
        : ['rejected', 'rejected', 'fulfilled'],
    );
    const winner = line?.workspace_id === first.workspace.id ? first : second;
    const loser = winner === first ? second : first;
    const winnerId = winner === first ? firstId : secondId;
    const loserId = winner === first ? secondId : firstId;
    expect((await winner.agents.read(winner.admin, winnerId)).phoneNumbers).toEqual([phone]);
    expect((await loser.agents.read(loser.admin, loserId)).phoneNumbers).toEqual([]);
    await expect(
      assignCustomerNumber(phoneDb.owner, { ...assign(winner, winnerId), number: '+12025550136' }),
    ).rejects.toMatchObject({ code: 'customer_number_assigned' });
    const removed = await Promise.all([
      unassignCustomerNumber(phoneDb.owner, phone),
      unassignCustomerNumber(phoneDb.owner, phone),
    ]);
    expect(removed.filter(({ unassigned }) => unassigned)).toHaveLength(1);
    expect(await listCustomerNumbers(phoneDb.owner)).toEqual([]);
  });

  it('says nobody answers a number whose agent was archived, and offers no undo back to it', async () => {
    const f = await phoneFixture();
    const { id: archived } = await f.publish();
    const { id: next } = await f.publish();
    await assignCustomerNumber(phoneDb.owner, assign(f, archived));
    const [before] = (await f.agents.numbers(f.admin)).numbers;
    expect(before?.answeredBy?.agentId).toBe(archived);
    if (!before) throw new Error('Missing number');
    await phoneDb.owner`update voice_agents set active_version_id=null,pause_reason='archived'
      where id=${archived}`;
    expect((await f.agents.numbers(f.admin)).numbers).toEqual([{ ...before, answeredBy: null }]);
    expect(await f.agents.setNumber(f.admin, { numberId: before.id, agentId: next })).toMatchObject(
      { previous: null, undo: { numberId: before.id, agentId: null } },
    );
    expect((await f.agents.numbers(f.admin)).numbers[0]?.answeredBy?.agentId).toBe(next);
  });

  it('verifies the signed inbound form, pins the caller brief and deduplicates concurrent retries', async () => {
    const f = await phoneFixture();
    const { id: agent, versionId } = await f.publish();
    await assignCustomerNumber(phoneDb.owner, assign(f, agent));
    const matching = await f.addPerson('Matching customer', '+12025550123');
    const outside = await f.addPerson('Other person', '+12025550124');
    expect((await dial(f, {}, false)).status).toBe(403);
    expect((await dial(f, { AccountSid: 'wrong account' })).status).toBe(400);
    expect(await phoneDb.owner`select id from customer_conversations`).toEqual([]);

    const fields = { CallSid: `CA${'b'.repeat(32)}` };
    const responses = await Promise.all([dial(f, fields), dial(f, fields)]);
    expect(responses.map(({ status }) => status)).toEqual([200, 200]);
    const [twiml, duplicate] = await Promise.all([responses[0]?.text(), responses[1]?.text()]);
    if (!twiml) throw new Error('Missing TwiML response');
    expect(twiml).toBe(duplicate);
    expect(twiml).toContain('<Connect><Stream url="wss://voice.example.test/twilio">');
    expect(twiml).toContain(
      '</Connect><Say>We could not finish this call. Please try again later.</Say><Hangup/>',
    );
    const id = callParameter(twiml, 'id');
    const admission = callParameter(twiml, 'admission');
    expect(callParameter(twiml, 'callSid')).toBe(fields.CallSid);
    expect(
      await phoneDb.owner`select id, version_id, caller_number from customer_conversations`,
    ).toEqual([{ id, version_id: versionId, caller_number: '+12025550123' }]);

    const claims = await Promise.allSettled([
      f.conversations.claim(id, admission, voice.secret),
      f.conversations.claim(id, admission, voice.secret),
    ]);
    const sessions = claims.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : [],
    );
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.session.opening).toEqual({ greeting: 'Hello, how can I help?' });
    expect(sessions[0]?.session.instructions).toContain('Matching customer');
    expect(sessions[0]?.session.instructions).not.toContain('Other person');
    expect(await phoneDb.owner`select scope from customer_conversations where id = ${id}`).toEqual([
      { scope: [expect.objectContaining({ id: matching, matched: true })] },
    ]);
    expect(sessions[0]?.session.instructions).not.toContain(outside);
    expect(await (await dial(f, fields)).text()).not.toContain('<Stream');
  });

  it('keeps a redelivery in the original workspace after the number is reassigned', async () => {
    const first = await phoneFixture();
    const second = await phoneFixture();
    const { id: firstId } = await first.publish();
    const { id: secondId } = await second.publish();
    await assignCustomerNumber(phoneDb.owner, assign(first, firstId));
    const fields = { CallSid: `CA${'a'.repeat(32)}` };
    const opened = await (await dial(first, fields)).text();
    expect(opened).toContain('<Stream');
    const id = callParameter(opened, 'id');
    const claim = await first.conversations.claim(
      id,
      callParameter(opened, 'admission'),
      voice.secret,
    );
    const [{ unassigned }, racing] = await Promise.all([
      unassignCustomerNumber(phoneDb.owner, phone),
      dial(first, { CallSid: `CA${'9'.repeat(32)}` }),
    ]);
    expect(unassigned).toBe(true);
    const racingTwiML = await racing.text();
    if (racingTwiML.includes('<Stream')) {
      expect(await (await dial(first, { CallSid: `CA${'9'.repeat(32)}` })).text()).not.toContain(
        '<Stream',
      );
    }
    expect(await (await dial(first)).text()).not.toContain('<Stream');
    await assignCustomerNumber(phoneDb.owner, assign(second, secondId));
    expect(await (await dial(second, fields)).text()).not.toContain('<Stream');
    expect(await (await dial(second)).text()).toContain('<Stream');
    expect(
      await phoneDb.owner`select workspace_id from customer_conversations
      where provider_call_sid <> ${`CA${'9'.repeat(32)}`} order by created_at`,
    ).toEqual([{ workspace_id: first.workspace.id }, { workspace_id: second.workspace.id }]);
    await expect(
      first.conversations.finish(id, claim.token, {
        outcome: 'answered',
        summary: 'Finished after unassignment.',
        transcript: [],
      }),
    ).resolves.toMatchObject({ outcome: 'answered' });
  });

  it('serializes the last workspace slot and logs the refused call once', async () => {
    const f = await phoneFixture({ limits: { simultaneousCalls: 1 } });
    const { id } = await f.publish();
    await assignCustomerNumber(phoneDb.owner, assign(f, id));
    const one = { CallSid: `CA${'d'.repeat(32)}` };
    const two = { CallSid: `CA${'e'.repeat(32)}` };
    const responses = await Promise.all([dial(f, one), dial(f, two), dial(f, two)]);
    const twiml = await Promise.all(responses.map((response) => response.text()));
    expect(twiml[1]).toBe(twiml[2]);
    expect(twiml.slice(0, 2).filter((response) => response.includes('<Stream'))).toHaveLength(1);
    expect(
      await phoneDb.owner`select status, outcome, event_id from customer_conversations order by status`,
    ).toEqual([
      { status: 'logged', outcome: 'missed', event_id: expect.any(String) },
      { status: 'ringing', outcome: null, event_id: null },
    ]);
  });

  it('serializes the deployment budget across workspaces and keeps withheld callers unscoped', async () => {
    const options = { limits: { deploymentCallMinutes: 1 } };
    const first = await phoneFixture(options);
    const second = await phoneFixture(options);
    const { id: firstId } = await first.publish({
      ...first.draft,
      voice: { ...first.draft.voice, maxSeconds: 45 },
    });
    const { id: secondId } = await second.publish({
      ...second.draft,
      voice: { ...second.draft.voice, maxSeconds: 45 },
    });
    const secondNumber = '+12025550138';
    await assignCustomerNumber(phoneDb.owner, assign(first, firstId));
    await assignCustomerNumber(phoneDb.owner, {
      ...assign(second, secondId),
      number: secondNumber,
      providerId: `PN${'d'.repeat(32)}`,
    });
    const responses = await Promise.all([
      dial(first, { From: 'anonymous' }),
      dial(second, { To: secondNumber, From: 'anonymous' }),
    ]);
    const twiml = await Promise.all(responses.map((response) => response.text()));
    expect(twiml.filter((response) => response.includes('<Stream'))).toHaveLength(1);
    expect(
      await phoneDb.owner`select outcome, caller_number from customer_conversations order by status`,
    ).toEqual([
      { outcome: 'missed', caller_number: null },
      { outcome: null, caller_number: null },
    ]);
  });

  it('bounds a blocked workspace admission so another workspace can answer', async () => {
    const first = await phoneFixture();
    const second = await phoneFixture();
    const { id: firstId } = await first.publish();
    const { id: secondId } = await second.publish();
    const secondNumber = '+12025550138';
    await assignCustomerNumber(phoneDb.owner, assign(first, firstId));
    await assignCustomerNumber(phoneDb.owner, {
      ...assign(second, secondId),
      number: secondNumber,
      providerId: `PN${'d'.repeat(32)}`,
    });
    const schema = await holdLock(phoneDb, (tx) => lockSchemaExclusive(tx, first.workspace.id));
    const blocked = dial(first);
    let other: Promise<void> | undefined;
    try {
      await lockWaiters(phoneDb, 1);
      let twiml: string | undefined;
      other = dial(second, { To: secondNumber }).then(async (response) => {
        twiml = await response.text();
      });
      await vi.waitFor(() => expect(twiml).toContain('<Stream'), { timeout: 5_000 });
      expect(await (await blocked).text()).toContain('<Say>This line is unavailable');
      expect(await phoneDb.owner`select workspace_id from customer_conversations`).toEqual([
        { workspace_id: second.workspace.id },
      ]);
    } finally {
      await schema.release();
      await Promise.allSettled([blocked, other]);
    }
  });

  it('logs a paused or unavailable line as missed without reserving runtime capacity', async () => {
    const f = await phoneFixture();
    const { id } = await f.publish();
    await assignCustomerNumber(phoneDb.owner, assign(f, id));
    await f.agents.pause(f.admin, id, true);
    expect(await (await dial(f)).text()).not.toContain('<Stream');
    await f.agents.pause(f.admin, id, false);
    const offline = startTestApp(phoneDb, { publicOrigin: apiOrigin, voiceAgents: { twilio } });
    expect(await (await dial({ ...f, app: offline.app })).text()).not.toContain('<Stream');
    const missed = await phoneDb.owner`select outcome, event_id from customer_conversations`;
    expect(missed).toHaveLength(2);
    expect(missed).toEqual(Array(2).fill({ outcome: 'missed', event_id: expect.any(String) }));
    expect(await phoneDb.owner`select retainer_customer_phone_seconds()::int as seconds`).toEqual([
      { seconds: 0 },
    ]);
  });

  it('shares one hourly allowance for withheld callers and serializes its last place', async () => {
    const f = await phoneFixture({ limits: { simultaneousCalls: 10 } });
    const { id } = await f.publish({
      ...f.draft,
      voice: { ...f.draft.voice, maxSeconds: 30 },
    });
    await assignCustomerNumber(phoneDb.owner, assign(f, id));
    const calls = await Promise.all(
      Array.from({ length: 7 }, (_, index) =>
        dial(f, { From: index % 2 ? 'anonymous' : 'unknown' }),
      ),
    );
    const twiml = await Promise.all(calls.map((response) => response.text()));
    expect(twiml.filter((response) => response.includes('<Stream'))).toHaveLength(6);
    expect(await (await dial(f)).text()).toContain('<Stream');
  });
});

it('refuses to publish a reviewed Voice edit after its unchanged version gets another line', async () => {
  const f = await fixture();
  const active = await f.publish();
  const { body: draft } = await f.request('/v1/builds', {
    key: f.keys.editor,
    body: {
      feature: 'voice_agent',
      target: { id: active.id, expectedVersionId: active.versionId },
      definition: { ...f.draft, instructions: 'Ask for a callback time.' },
    },
  });
  expect(draft.ok).toBe(true);
  await assignCustomerNumber(db.owner, {
    workspace: f.workspace.id,
    confirmWorkspace: f.workspace.id,
    agent: active.id,
    number: '+12025550149',
    providerId: `PN${'b'.repeat(32)}`,
  });
  const response = await f.request(`/v1/builds/${draft.draftId}/keep`, {
    headers: { cookie: `retainer_session=${f.keys.editor}`, 'x-retainer-client': 'web' },
    body: { action: 'publish' },
  });
  expect(response.status, JSON.stringify(response.body)).toBe(409);
  expect((await f.agents.read(f.admin, active.id)).agent.active_version_id).toBe(active.versionId);
});
