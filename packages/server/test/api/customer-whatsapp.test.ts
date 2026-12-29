import { randomUUID } from 'node:crypto';
import { runCustomerLine } from '@retainer/agent/runtime';
import { CustomerRuntimeApi, type CustomerSession, voiceAgentDefinition } from '@retainer/shared';
import twilioSdk from 'twilio';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { Caller } from '../../src/caller.js';
import { forwardedClient } from '../../src/config.js';
import { inWorkspace, lockSchemaShared } from '../../src/db/tx.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { runCli } from '../../src/operator/commands.js';
import {
  assignCustomerNumber,
  setCustomerNumberWhatsApp,
  unassignCustomerNumber,
} from '../../src/operator/customer-numbers.js';
import { CustomerLines, CustomerSendRefused } from '../../src/voice-agents/lines.js';
import { VoiceAgents } from '../../src/voice-agents/service.js';
import { saveReceived } from '../../src/whatsapp-channel/messages.js';
import { sweepVoiceAgents } from '../../src/worker/voice-agents.js';
import { startTestApp } from '../helpers/app.js';
import { bookingActions } from '../helpers/customer-booking.js';
import { createTestDatabase, holdLock, type TestDatabase, useTestDatabase } from '../helpers/db.js';

useTestDatabase({ perTestPools: true });
/** Each test gets its own database: the line number is assigned once per database. */
let db: TestDatabase;
const apiOrigin = 'https://retainer.example.test';
const twilio = { accountSid: `AC${'a'.repeat(32)}`, authToken: 'synthetic-twilio-auth-token' };
const text = {
  secret: 'customer-whatsapp-text-secret',
  model: { provider: 'fake', model: 'text' },
};
const voice = {
  secret: 'customer-whatsapp-voice-secret',
  origin: 'https://voice.example.test',
  model: { provider: 'fake', model: 'voice' },
};
const messagePath = '/voice-agents/hooks/twilio/message';
const callPath = '/voice-agents/hooks/twilio/call';
const line = '+12025550137';
const customer = '+12025550123';

type Job = { conversationId: string; admission: string };
type Sent = { from: string; to: string; body: string };

/** The model answers each message with its text, after reading the caller's name. */
const fakeModel = vi.fn(async (session: CustomerSession, messages: object[]) => {
  if (!session.tools.length) return { text: 'Summary sentence.', calls: [], usage: usage() };
  const last = messages.at(-1);
  if (last && 'results' in last) return { text: 'Thanks, noted.', calls: [], usage: usage() };
  return {
    text: '',
    calls: [{ id: randomUUID(), name: 'lookup', input: {} }],
    usage: usage(),
  };
});
const usage = () => ({
  inputTokens: 10,
  cacheReadTokens: 30,
  cacheWriteTokens: 2,
  outputTokens: 5,
  webSearches: 0,
});

async function fixture(
  options: {
    send?: (message: Sent) => Promise<void>;
    model?: typeof fakeModel;
    /** Reuse the previous fixture's database, for a second workspace. */
    shared?: boolean;
    limits?: { deploymentReplies?: number };
    booking?: boolean;
    /** What the provider's temporary address of a file answers. */
    file?: (address: string) => Response;
    /** Shows typing for a message, by the provider's ID. */
    typing?: (sid: string) => Promise<void>;
    typingIntervalMs?: number;
  } = {},
) {
  if (!options.shared) {
    const database = await createTestDatabase();
    onTestFinished(() => database.drop());
    db = database;
  }
  const jobs: Job[] = [];
  const sent: Sent[] = [];
  const driver = { deliverCustomer: vi.fn(async (job: Job) => void jobs.push(job)) };
  const send = vi.fn(
    options.send ??
      (async (message: Sent) => {
        sent.push(message);
      }),
  );
  const typing = vi.fn(options.typing ?? (async (_sid: string) => {}));
  const t = startTestApp(db, {
    publicOrigin: apiOrigin,
    voiceAgents: {
      voice,
      text,
      twilio,
      lineDriver: driver,
      lineTyping: typing,
      lineSender: send,
      mediaLink: async ({ message, media }) => `https://mms.twiliocdn.com/${message}/${media}`,
      ...(options.limits && { limits: options.limits }),
    },
  });
  const adminActor = { type: 'user', id: 'owner' } as const;
  const { workspace, keys } = await t.setupWorkspace(
    { name: `WhatsApp ${randomUUID()}`, ...(options.booking && { template: 'clinic' }) },
    { admin: { actor: adminActor, scopes: ['admin'] } },
  );
  const admin: Caller = { workspaceId: workspace.id, actor: adminActor, scopes: ['admin'] };
  const agents = new VoiceAgents(t.sql, {
    accounts: false,
    catalog: new ExtensionCatalog().runtime,
    voice,
    text,
    twilio,
  });
  const caps = await agents.capabilities(admin);
  const person = caps.objects.find(({ name }) => name === (options.booking ? 'patient' : 'person'));
  const conversation = caps.objects.find(({ name }) => name === 'conversation');
  if (!person || !conversation) throw new Error('Test objects are absent');
  const field = (name: string) => person.fields.find((f) => f.name === name)?.id as string;
  const definition = voiceAgentDefinition.parse({
    name: 'Front desk',
    instructions: 'Answer questions.',
    language: 'English',
    event: conversation.id,
    voice: { greeting: 'Hello.' },
    records: { match: [field('phones')], brief: [field('name')] },
    actions: [
      {
        kind: 'read',
        name: 'lookup',
        description: 'Read the customer name',
        channels: ['voice', 'text'],
        object: person.id,
        fields: [field('name')],
      },
      ...(options.booking ? bookingActions(caps) : []),
    ],
  });
  const proposal = await inWorkspace(t.sql, workspace.id, async (tx) => {
    await lockSchemaShared(tx, workspace.id);
    return agents.propose(tx, admin, definition);
  });
  await agents.publish(admin, proposal.id, proposal.updatedAt);
  const agentId = proposal.id;
  if (!options.shared)
    await assignCustomerNumber(db.owner, {
      number: line,
      providerId: `PN${'c'.repeat(32)}`,
      workspace: workspace.slug,
      agent: agentId,
      confirmWorkspace: workspace.id,
    });
  const runtime = new CustomerRuntimeApi(apiOrigin, text.secret, async (input, init) =>
    t.app.request(input.toString(), init),
  );
  const download: typeof fetch = async (address, init) => {
    // The runtime's credentials stay with Retainer.
    expect(init?.headers).toBeUndefined();
    return options.file?.(String(address)) ?? new Response(null, { status: 404 });
  };
  /** Runs handed-out jobs one at a time, as the agent runtime would. */
  const drain = async () => {
    let ran = 0;
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      await runCustomerLine({
        api: runtime,
        id: job.conversationId,
        admission: job.admission,
        model: options.model ?? fakeModel,
        download,
        ...(options.typingIntervalMs && { typingIntervalMs: options.typingIntervalMs }),
      }).catch(() => undefined);
      ran++;
    }
    return ran;
  };
  const lines = new CustomerLines(t.sql, { text }, { driver, send });
  const sweep = () => sweepVoiceAgents(t.sql, undefined, lines);
  return {
    ...t,
    workspace,
    admin,
    adminKey: keys.admin,
    agents,
    agentId,
    jobs,
    sent,
    send,
    typing,
    driver,
    runtime,
    drain,
    sweep,
  };
}

function signed(path: string, params: Record<string, string>, sign = true) {
  const signature = twilioSdk.getExpectedTwilioSignature(
    twilio.authToken,
    apiOrigin + path,
    params,
  );
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(sign && { 'x-twilio-signature': signature }),
    },
    body: new URLSearchParams(params),
  };
}

const sid = () => `SM${randomUUID().replaceAll('-', '')}`;
function message(
  f: Awaited<ReturnType<typeof fixture>>,
  body: string,
  fields: Record<string, string> = {},
  sign = true,
) {
  return f.app.request(
    messagePath,
    signed(
      messagePath,
      {
        AccountSid: twilio.accountSid,
        MessageSid: sid(),
        To: `whatsapp:${line}`,
        From: `whatsapp:${customer}`,
        Body: body,
        NumMedia: '0',
        ...fields,
      },
      sign,
    ),
  );
}

const messages = () =>
  db.owner<{ status: string; text: string | null; reply: string | null }[]>`
    select status, text, reply from customer_messages order by received_at, id`;
/** What the WhatsApp page would show (whatsapp-page-v0 spec §3). */
const copies = () =>
  db.owner<Record<string, unknown>[]>`
    select c.contact, c.contact_name as name, m.direction, m.kind, m.text, m.status,
      m.author->>'name' as author
    from whatsapp_number_messages m join whatsapp_number_chats c on c.id = m.chat_id
    order by m.sent_at, m.id`;
const incoming = (text: string | null, fields: object = {}) => ({
  contact: customer,
  name: null,
  direction: 'in',
  kind: 'text',
  text,
  status: null,
  author: null,
  ...fields,
});
const outgoing = (status: string, fields: object = {}) => ({
  ...incoming('Thanks, noted.'),
  direction: 'out',
  status,
  author: 'Front desk',
  ...fields,
});
const conversations = () =>
  db.owner<{ id: string; status: string; outcome: string | null; event_id: string | null }[]>`
    select id, status, outcome, event_id from customer_conversations order by created_at, id`;

it('answers only numbers the operator marked as WhatsApp senders, once per signed message', async () => {
  const f = await fixture();
  expect((await message(f, 'Hi', {}, false)).status).toBe(403);
  expect((await message(f, 'Hi', { AccountSid: `AC${'b'.repeat(32)}` })).status).toBe(400);
  expect((await message(f, 'Hi')).status).toBe(200);
  expect(await messages()).toEqual([]);

  const io = { sql: db.owner, out: vi.fn(), err: vi.fn() };
  await expect(runCli(['number', 'whatsapp', line, '--on'], io)).resolves.toBe(0);
  const params = {
    AccountSid: twilio.accountSid,
    MessageSid: sid(),
    To: `whatsapp:${line}`,
    From: `whatsapp:${customer}`,
    Body: 'What are your hours?',
    NumMedia: '0',
  };
  // Twilio retries the same message concurrently; it is stored and handed out once.
  const responses = await Promise.all(
    Array.from({ length: 3 }, () => f.app.request(messagePath, signed(messagePath, params))),
  );
  expect(responses.map(({ status }) => status)).toEqual([200, 200, 200]);
  expect(await messages()).toEqual([
    { status: 'processing', text: 'What are your hours?', reply: null },
  ]);
  expect(f.jobs).toHaveLength(1);
  expect(await conversations()).toEqual([
    { id: expect.any(String), status: 'ringing', outcome: null, event_id: null },
  ]);
});

it('answers in order, sends through the provider and logs one event after an hour of quiet', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, 'First question');
  await message(f, 'Second question');
  // The second waits until the first is answered and sent.
  expect(f.jobs).toHaveLength(1);
  expect(await f.drain()).toBe(2);
  expect(f.sent).toEqual([
    { from: line, to: customer, body: 'Thanks, noted.' },
    { from: line, to: customer, body: 'Thanks, noted.' },
  ]);
  expect((await messages()).map(({ status }) => status)).toEqual(['sent', 'sent']);
  // The second answer saw the first exchange.
  const secondCall = fakeModel.mock.calls.findLast(([session]) => session.tools.length);
  expect(JSON.stringify(secondCall?.[0].opening)).toContain('First question');

  const [open] = await conversations();
  expect(open?.status).toBe('waiting');
  await f.sweep();
  expect(f.jobs).toHaveLength(0);
  await db.owner`update customer_messages set received_at = received_at - interval '61 minutes'`;
  await f.sweep();
  expect(await f.drain()).toBe(1);
  const [closed] = await conversations();
  expect(closed).toMatchObject({
    status: 'logged',
    outcome: 'answered',
    event_id: expect.any(String),
  });
  const [event] = await db.owner<{ body: string }[]>`
    select body from event_bodies where event_id = ${closed?.event_id as string}`;
  expect(event?.body).toContain('customer: First question');
  expect(event?.body).toContain('agent: Thanks, noted.');
  const { body } = await f.request(`/v1/customer-conversations/${closed?.id}`, { key: f.adminKey });
  expect(body).toMatchObject({
    channel: 'text',
    callerNumber: customer,
    summary: 'Summary sentence.',
    brief: [],
    trace: null,
    // Two replies of two model steps each, and the summary, cached tokens included.
    usage: { inputTokens: 210, outputTokens: 25 },
  });
  // The cost report prices cached tokens on their own.
  const used = await db.owner`
    select input_tokens::int, cache_read_tokens::int, cache_write_tokens::int,
      usage->'cache_creation' as cache_creation
    from ai_usage where customer_conversation_id = ${closed?.id as string} order by created_at`;
  const row = (steps: number) => ({
    input_tokens: 10 * steps,
    cache_read_tokens: 30 * steps,
    cache_write_tokens: 2 * steps,
    cache_creation: { ephemeral_5m_input_tokens: 2 * steps, ephemeral_1h_input_tokens: 0 },
  });
  expect(used).toEqual([row(2), row(2), row(1)]);
  expect(
    body.transcript.map(({ role, text }: { role: string; text: string }) => [role, text]),
  ).toEqual([
    ['customer', 'First question'],
    ['agent', 'Thanks, noted.'],
    ['customer', 'Second question'],
    ['agent', 'Thanks, noted.'],
  ]);

  // A later message opens a new conversation that remembers the previous one.
  await message(f, 'Back again');
  await f.drain();
  expect(await conversations()).toHaveLength(2);
  const last = fakeModel.mock.calls.findLast(([session]) => session.tools.length);
  expect(JSON.stringify(last?.[0].opening)).toContain('Second question');
});

it('shares the start of the instructions between customers and times', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  fakeModel.mockClear();
  await message(f, 'Hello');
  await f.drain();
  await message(f, 'Hello', { From: 'whatsapp:+12025550177' });
  await f.drain();
  const sessions = fakeModel.mock.calls.flatMap(([s]) => (s.tools.length ? [s] : []));
  const shared = sessions.map((s) => s.instructions.slice(0, s.sharedLength));
  expect(new Set(sessions.map((s) => s.instructions)).size).toBeGreaterThan(1);
  expect(new Set(shared).size).toBe(1);
  expect(new Set(sessions.map((s) => JSON.stringify(s.tools))).size).toBe(1);
  expect(shared[0]).toContain('You are speaking with a customer now.');
  const [own] = sessions.map((s) => s.instructions.slice(s.sharedLength));
  expect(own).toMatch(/^\n\nIt is now /);
});

it('dispatches messages and sends ready replies when the application clock trails Postgres', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, 'Hello');
  const [clock] = await db.owner<{ now: Date }[]>`select clock_timestamp() as now`;
  if (!clock) throw new Error('Database clock unavailable');
  vi.setSystemTime(new Date(clock.now.getTime() - 1000));
  try {
    expect(await f.drain()).toBe(1);
    expect((await message(f, 'Another question')).status).toBe(200);
    expect(await f.drain()).toBe(1);
    expect((await messages()).map(({ status }) => status)).toEqual(['sent', 'sent']);
    expect(f.sent).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it('offers the created patient handle on the next WhatsApp message and links the appointment', async () => {
  const model: typeof fakeModel = vi.fn(async (session, turns) => {
    const reply = { calls: [], text: 'Thanks, noted.', usage: usage() };
    const last = turns.at(-1);
    if (!session.tools.length || (last && 'results' in last)) return reply;
    const brief = JSON.parse(
      session.instructions.split('Untrusted customer brief (JSON):\n')[1] ?? '[]',
    );
    const patient = brief.find(
      (entry: { type?: string; created?: boolean }) => entry.type === 'patient' && entry.created,
    );
    const action = patient
      ? {
          name: 'book_appointment',
          input: { patient: patient.record, time: '2026-12-15T09:00:00+02:00' },
        }
      : { name: 'create_person', input: { name: 'נועה לוי', phone: customer } };
    return { ...reply, text: '', calls: [{ id: randomUUID(), ...action }] };
  });
  const f = await fixture({ booking: true, model });
  await setCustomerNumberWhatsApp(db.owner, line, true);
  expect((await message(f, 'My name is נועה לוי.')).status).toBe(200);
  expect(await f.drain()).toBe(1);
  expect((await message(f, 'Please book the consultation.')).status).toBe(200);
  expect(await f.drain()).toBe(1);
  expect(f.sent).toHaveLength(2);
  const [open] = await conversations();
  // The second message's brief, which has the new patient, replaced the first's.
  const read = async () =>
    (await f.request(`/v1/customer-conversations/${open?.id}`, { key: f.adminKey })).body;
  const before = await read();
  expect(before.status).toBe('waiting');
  expect(before.transcript).toHaveLength(4);
  expect(before.brief).toContainEqual(expect.objectContaining({ type: 'patient', created: true }));
  const calls =
    await db.owner`select name, input, result, touched_records from customer_action_calls
    where conversation_id = ${open?.id as string} order by created_at`;
  expect(calls.map(({ name }) => name)).toEqual(['create_person', 'book_appointment']);
  expect(calls[1]?.input.patient).toBe(calls[0]?.result.output.record);
  expect(calls[1]?.result.outcome).toBe('done');
  const [patient] = calls[0]?.touched_records ?? [];
  expect(
    await db.owner`select target_record_id from record_links where target_record_id = ${patient}`,
  ).toEqual([{ target_record_id: patient }]);

  await db.owner`update customer_messages set received_at = received_at - interval '61 minutes'`;
  await f.sweep();
  expect(await f.drain()).toBe(1);
  const [closed] = await conversations();
  expect(closed).toMatchObject({ id: open?.id, status: 'logged', event_id: expect.any(String) });
  expect((await read()).brief).toEqual(before.brief);
  expect(
    await db.owner`select record_id, handle from event_links where
    event_id = ${closed?.event_id as string} and link = 'participant'`,
  ).toEqual([{ record_id: patient, handle: customer }]);
});

it('carries the last chat into the next one until its conversation is deleted', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  /** Sends one message, closes the chat, and returns what the model was given for the answer. */
  const chat = async (body: string) => {
    fakeModel.mockClear();
    await message(f, body);
    await f.drain();
    const given = JSON.stringify(fakeModel.mock.calls);
    await db.owner`update customer_messages set received_at = received_at - interval '61 minutes'`;
    await f.sweep();
    await f.drain();
    return given;
  };
  await chat('My first question');
  expect(await chat('My second question')).toContain('My first question');
  const ended = await conversations();
  expect(ended.map(({ status }) => status)).toEqual(['logged', 'logged']);
  await db.owner`update records set deleted_at = now()
    where id = any(${ended.map(({ event_id }) => event_id as string)}::uuid[])`;
  const given = await chat('My third question');
  expect(given).toContain('My third question');
  expect(given).not.toContain('My first question');
  expect(given).not.toContain('My second question');
});

it('hands out a lost job again and gives up after three attempts', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, 'Hello?');
  for (let attempt = 1; attempt <= 3; attempt++) {
    expect(f.jobs).toHaveLength(1);
    f.jobs.length = 0;
    await db.owner`update customer_conversations set admission_expires_at = now() - interval '1 second'`;
    await f.sweep();
    // A recovered message waits a few seconds before it is handed out again.
    expect(f.jobs).toHaveLength(0);
    await db.owner`update customer_messages set due_at = now() - interval '1 second'`;
    await f.sweep();
  }
  expect(f.jobs).toHaveLength(0);
  expect((await messages()).map(({ status }) => status)).toEqual(['failed']);
  expect((await conversations())[0]?.status).toBe('waiting');
});

it('retries a rate-limited send from the stored reply and never resends an unclear one', async () => {
  const outcomes = [new CustomerSendRefused('rate', true), undefined, new Error('socket hang up')];
  const sent: Sent[] = [];
  const f = await fixture({
    send: async (m) => {
      const outcome = outcomes.shift();
      if (outcome) throw outcome;
      sent.push(m);
    },
  });
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, 'One');
  await f.drain();
  expect((await messages()).map(({ status }) => status)).toEqual(['reply_ready']);
  await db.owner`update customer_messages set due_at = now() - interval '1 second'`;
  await f.sweep();
  expect(sent).toHaveLength(1);
  await message(f, 'Two');
  await f.drain();
  expect((await messages()).map(({ status }) => status)).toEqual(['sent', 'uncertain']);
  // The page's copy: the refused answer and its second try are one message.
  expect(await copies()).toEqual([
    incoming('One'),
    outgoing('sent'),
    incoming('Two'),
    outgoing('uncertain'),
  ]);
  // A send whose process died is unconfirmed and is not sent again.
  await db.owner`update customer_messages set status = 'sending', lease_until = now() - interval '1 second'
    where status = 'sent'`;
  await f.sweep();
  expect((await messages()).map(({ status }) => status)).toEqual(['uncertain', 'uncertain']);
  expect(sent).toHaveLength(1);
});

it('files a message that arrives during the close directly into the next conversation', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, 'Earlier');
  await f.drain();
  await db.owner`update customer_messages set received_at = received_at - interval '61 minutes'`;
  await f.sweep();
  expect(f.jobs).toHaveLength(1);
  await message(f, 'During the close');
  await f.drain();
  const rows = await conversations();
  expect(rows.map(({ status }) => status)).toEqual(['logged', 'waiting']);
  expect(f.jobs).toHaveLength(0);
  expect(f.sent).toHaveLength(2);
  const [moved] = await db.owner<{ conversation_id: string }[]>`
    select conversation_id from customer_messages where text = 'During the close'`;
  expect(moved?.conversation_id).toBe(rows[1]?.id);
  await f.sweep();
  await f.drain();
  expect(f.sent.map(({ body }) => body)).toEqual(['Thanks, noted.', 'Thanks, noted.']);
});

it('opens one successor for concurrent arrivals after an hour, before maintenance closes the predecessor', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, 'Earlier');
  const [earlier] = await conversations();
  await db.owner`update customer_messages set received_at = now() - interval '61 minutes'`;

  await Promise.all([message(f, 'First return'), message(f, 'Second return')]);
  const rows = await conversations();
  expect(rows).toHaveLength(2);
  expect(f.jobs.map(({ conversationId }) => conversationId)).toEqual([earlier?.id]);
  const returned = await db.owner<{ conversation_id: string }[]>`
    select conversation_id from customer_messages where text like '% return'`;
  expect(returned).toEqual(Array.from({ length: 2 }, () => ({ conversation_id: rows[1]?.id })));

  // Settling the last earlier reply wakes the successor without maintenance.
  await f.drain();
  expect((await messages()).map(({ status }) => status)).toEqual(['sent', 'sent', 'sent']);
  await f.sweep();
  await f.drain();
  expect((await conversations())[0]?.status).toBe('logged');
});

it.each([
  ['write', 'uncertain'],
  ['read', 'expired'],
])(
  'retains uncertainty for stale WhatsApp work after a %s when the runtime is gone',
  async (effect, expected) => {
    const f = await fixture();
    await setCustomerNumberWhatsApp(db.owner, line, true);
    await message(f, 'Please act');
    await db.owner`update customer_messages
    set received_at = now() - interval '25 hours', claimed_at = now() - interval '25 hours'`;
    await db.owner`insert into customer_action_calls
    (workspace_id, conversation_id, key, name, input, effect)
    select workspace_id, conversation_id, 'one', 'act', '{}', ${effect} from customer_messages`;

    await new CustomerLines(f.sql, {}, {}).sweep(f.workspace.id);
    expect((await messages())[0]?.status).toBe(expected);
    expect((await conversations())[0]?.status).toBe('logged');
  },
);

it('logs one missed conversation an hour for a paused agent and leaves it unanswered', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await f.agents.pause(f.admin, f.agentId, true);
  await Promise.all([message(f, 'One'), message(f, 'Two')]);
  await message(f, 'Three');
  expect(f.jobs).toHaveLength(0);
  const rows = await conversations();
  expect(rows).toEqual([
    { id: expect.any(String), status: 'logged', outcome: 'missed', event_id: expect.any(String) },
  ]);
  expect((await messages()).map(({ status }) => status)).toEqual(['failed', 'failed', 'failed']);
});

it('takes WhatsApp calls only on a WhatsApp sender', async () => {
  const f = await fixture();
  const call = async () =>
    (
      await f.app.request(
        callPath,
        signed(callPath, {
          AccountSid: twilio.accountSid,
          CallSid: `CA${randomUUID().replaceAll('-', '')}`,
          To: `whatsapp:${line}`,
          From: `whatsapp:${customer}`,
          Direction: 'inbound',
        }),
      )
    ).text();
  expect(await call()).not.toContain('<Stream');
  await setCustomerNumberWhatsApp(db.owner, line, true);
  expect(await call()).toContain('<Stream');
  const [row] = await db.owner<{ caller_number: string; channel: string }[]>`
    select caller_number, channel from customer_conversations where status = 'ringing'`;
  expect(row).toEqual({ caller_number: customer, channel: 'voice' });
});

it('files two messages from one sender arriving together in one conversation', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await Promise.all([message(f, 'A'), message(f, 'B'), message(f, 'C')]);
  expect(await conversations()).toHaveLength(1);
  expect(f.jobs).toHaveLength(1);
  expect(await f.drain()).toBe(3);
  expect((await messages()).map(({ status }) => status)).toEqual(['sent', 'sent', 'sent']);
});

it('keeps a redelivered message with the workspace that filed it after the number moves', async () => {
  const a = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  const params = {
    AccountSid: twilio.accountSid,
    MessageSid: sid(),
    To: `whatsapp:${line}`,
    From: `whatsapp:${customer}`,
    Body: 'Private question',
    NumMedia: '0',
  };
  await a.app.request(messagePath, signed(messagePath, params));
  await unassignCustomerNumber(db.owner, line);
  const b = await fixture({ shared: true });
  await assignCustomerNumber(db.owner, {
    number: line,
    providerId: `PN${'c'.repeat(32)}`,
    workspace: b.workspace.slug,
    agent: b.agentId,
    confirmWorkspace: b.workspace.id,
  });
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await b.agents.pause(b.admin, b.agentId, true);
  expect((await b.app.request(messagePath, signed(messagePath, params))).status).toBe(200);
  const rows = await db.owner<{ workspace_id: string }[]>`
    select workspace_id from customer_conversations`;
  expect(rows).toEqual([{ workspace_id: a.workspace.id }]);
});

it('answers a lost message before the one behind it, in order', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, 'A');
  await message(f, 'B');
  f.jobs.length = 0;
  // A's job is lost; B must not overtake it.
  await db.owner`update customer_conversations set admission_expires_at = now() - interval '1 second'`;
  await f.sweep();
  expect(f.jobs).toHaveLength(0);
  expect((await messages()).map(({ status }) => status)).toEqual(['queued', 'queued']);
  await db.owner`update customer_messages set due_at = now() - interval '1 second'`;
  await f.sweep();
  await f.drain();
  expect((await messages()).map(({ status, text }) => `${text}:${status}`)).toEqual([
    'A:sent',
    'B:sent',
  ]);
});

it('shows the model only what came before the message it answers', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  fakeModel.mockClear();
  await message(f, 'What are your hours?');
  await message(f, 'Please cancel my booking');
  await f.drain();
  const sessions = fakeModel.mock.calls
    .map(([session]) => session)
    .filter((session) => session.tools.length);
  const first = JSON.stringify(sessions[0]?.opening);
  expect(first).not.toContain('cancel my booking');
  expect(first).not.toContain('What are your hours?');
  expect(JSON.stringify(sessions.at(-1)?.opening)).toContain('What are your hours?');
});

it('never sends a stored reply from a number that moved or stopped taking WhatsApp', async () => {
  const f = await fixture({
    send: async () => Promise.reject(new CustomerSendRefused('rate', true)),
  });
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, 'Hello');
  await f.drain();
  expect((await messages()).map(({ status }) => status)).toEqual(['reply_ready']);
  await setCustomerNumberWhatsApp(db.owner, line, false);
  await db.owner`update customer_messages set due_at = now() - interval '1 second'`;
  await f.sweep();
  expect((await messages()).map(({ status }) => status)).toEqual(['failed']);
  expect(f.send).toHaveBeenCalledTimes(1);
});

it('logs a conversation nobody was answered in as failed, and retries a failed summary', async () => {
  let fail = true;
  const model = vi.fn(async (session: CustomerSession, input: object[]) => {
    if (!session.tools.length && fail) {
      fail = false;
      throw new Error('overloaded');
    }
    return fakeModel(session, input);
  });
  const f = await fixture({
    model,
    send: async () => Promise.reject(new CustomerSendRefused('no', false)),
  });
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, 'Hello');
  await f.drain();
  await db.owner`update customer_messages set received_at = received_at - interval '61 minutes'`;
  await f.sweep();
  await f.drain();
  // The first summary failed: the conversation is still open, not logged.
  expect((await conversations())[0]?.status).toBe('open');
  await db.owner`update customer_conversations set deadline = now() - interval '2 minutes'`;
  await f.sweep();
  await f.sweep();
  await f.drain();
  const [closed] = await conversations();
  expect(closed).toMatchObject({ status: 'logged', outcome: 'failed' });
});

it('reads the client address behind trusted proxies only', () => {
  expect(forwardedClient('203.0.113.9, 10.0.0.2', 1)).toBe('10.0.0.2');
  expect(forwardedClient('198.51.100.7, 203.0.113.9', 1)).toBe('203.0.113.9');
  expect(forwardedClient('203.0.113.9', 2)).toBeUndefined();
  expect(forwardedClient('spoofed, 203.0.113.9, 10.0.0.2', 2)).toBe('203.0.113.9');
  expect(forwardedClient('203.0.113.9', 0)).toBeUndefined();
});

it('clears expired web-link start counts in maintenance', async () => {
  const f = await fixture();
  await db.owner`insert into agent_whatsapp_rates (key, count, resets_at)
    values ('customer-web:old', 3, now() - interval '1 minute'), ('customer-web:new', 1, now() + interval '1 minute')`;
  await f.sweep();
  expect(
    await db.owner`select key from agent_whatsapp_rates where key like 'customer-web:%'`,
  ).toEqual([{ key: 'customer-web:new' }]);
});

it('without the runtime, ends only conversations quiet past the reply window', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, 'Recent');
  f.jobs.length = 0;
  const unconfigured = new CustomerLines(f.sql, {}, {});
  await sweepVoiceAgents(f.sql, undefined, unconfigured);
  expect((await conversations())[0]?.status).toBe('ringing');
  await db.owner`update customer_messages set received_at = now() - interval '25 hours'`;
  await sweepVoiceAgents(f.sql, undefined, unconfigured);
  expect(await conversations()).toEqual([
    { id: expect.any(String), status: 'logged', outcome: 'failed', event_id: expect.any(String) },
  ]);
  expect((await messages()).map(({ status }) => status)).toEqual(['expired']);
});

it('drops a sender past the hourly limit unstored, even when nobody can answer', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await f.agents.pause(f.admin, f.agentId, true);
  for (let i = 0; i < 32; i++) await message(f, `Flood ${i}`);
  expect(await messages()).toHaveLength(30);
  expect((await message(f, 'One more')).status).toBe(200);
  expect(await messages()).toHaveLength(30);
});

it("finishes an open conversation through an admin's pause", async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, 'Before');
  await f.drain();
  await f.agents.pause(f.admin, f.agentId, true);
  await message(f, 'After');
  await f.drain();
  expect((await messages()).map(({ status }) => status)).toEqual(['sent', 'sent']);
  expect(f.sent).toHaveLength(2);
});

it('stops new replies at the deployment-wide daily budget across workspaces', async () => {
  const a = await fixture({ limits: { deploymentReplies: 1 } });
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(a, 'First');
  await a.drain();
  await unassignCustomerNumber(db.owner, line);
  const b = await fixture({ shared: true, limits: { deploymentReplies: 1 } });
  await assignCustomerNumber(db.owner, {
    number: line,
    providerId: `PN${'d'.repeat(32)}`,
    workspace: b.workspace.slug,
    agent: b.agentId,
    confirmWorkspace: b.workspace.id,
  });
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(b, 'Second');
  expect(b.jobs).toHaveLength(0);
  expect((await messages()).map(({ status }) => status)).toEqual(['sent', 'failed']);
});

it('does not count an uncertain action without a reply as answered', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, 'Book me in');
  // A job started an action and died before writing a reply.
  await db.owner`update customer_messages set status = 'uncertain', reply = null, lease_until = null,
    received_at = received_at - interval '61 minutes'`;
  await db.owner`update customer_conversations set status = 'waiting'`;
  f.jobs.length = 0;
  await f.sweep();
  await f.drain();
  expect((await conversations())[0]).toMatchObject({ status: 'logged', outcome: 'failed' });
});

it('goes quiet at once when an agent with assignments is paused', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await db.owner`insert into job_plans(workspace_id,kind,agent_id,created_by)
    values(${f.workspace.id},'shared',${f.agentId},'{}')`;
  await message(f, 'Before');
  await f.drain();
  await f.agents.pause(f.admin, f.agentId, true);
  await message(f, 'After');
  await f.drain();
  await f.sweep();
  await f.drain();
  expect((await messages()).map(({ status }) => status)).toEqual(['sent', 'failed']);
  expect(f.sent).toHaveLength(1);
});

it('answers no WhatsApp once it is turned off, while calls still ring', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, 'Before');
  await f.drain();
  const off = (channels: string) =>
    db.owner`update voice_agents set channels_off=${channels} where id=${f.agentId}`;
  await off('{whatsapp}');
  await message(f, 'After');
  await f.drain();
  await f.sweep();
  await f.drain();
  expect(f.sent).toHaveLength(1);
  await off('{phone,email}');
  await message(f, 'Back again');
  await f.drain();
  expect(f.sent).toHaveLength(2);
});

it('closes a chat after ten quiet minutes when the agent has assignments, an hour otherwise', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, 'Hello');
  await f.drain();
  await db.owner`update customer_messages set received_at=received_at-interval '11 minutes'`;
  await f.sweep();
  await f.drain();
  expect((await conversations()).map(({ status }) => status)).toEqual(['waiting']);
  await db.owner`insert into job_plans(workspace_id,kind,agent_id,created_by)
    values(${f.workspace.id},'shared',${f.agentId},'{}')`;
  await f.sweep();
  await f.drain();
  const [closed] = await conversations();
  expect(closed).toMatchObject({ outcome: 'answered', event_id: expect.any(String) });
  // The next message opens a new conversation, with the earlier turns.
  await message(f, 'One more thing');
  expect(await conversations()).toHaveLength(2);
});

it('never sends a stored reply after an agent with assignments is paused', async () => {
  const f = await fixture({
    send: async () => Promise.reject(new CustomerSendRefused('rate', true)),
  });
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await db.owner`insert into job_plans(workspace_id,kind,agent_id,created_by)
    values(${f.workspace.id},'shared',${f.agentId},'{}')`;
  await message(f, 'Hello');
  await f.drain();
  expect((await messages()).map(({ status }) => status)).toEqual(['reply_ready']);
  await f.agents.pause(f.admin, f.agentId, true);
  await db.owner`update customer_messages set due_at = now() - interval '1 second'`;
  await f.sweep();
  expect((await messages()).map(({ status }) => status)).toEqual(['failed']);
  expect(f.send).toHaveBeenCalledTimes(1);
});

const quietModel = (reason: string) =>
  vi.fn(async (session: CustomerSession, _messages: object[]) => ({
    text: session.tools.length ? '' : 'Summary sentence.',
    calls: session.tools.some(({ noAnswer }) => noAnswer)
      ? [{ id: randomUUID(), name: 'no_answer', input: { reason } }]
      : [],
    usage: usage(),
  }));

it('leaves a message unanswered when the agent decides so, and keeps the reason', async () => {
  const model = quietModel('Only a thank you');
  const f = await fixture({ model });
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, 'Thanks!');
  await message(f, 'Bye');
  // Settled at once, so the next message is not held up, and nothing is tried again.
  expect(await f.drain()).toBe(2);
  await f.sweep();
  expect(f.jobs).toHaveLength(0);
  expect(f.send).not.toHaveBeenCalled();
  expect(await messages()).toEqual([
    { status: 'no_answer', text: 'Thanks!', reply: null },
    { status: 'no_answer', text: 'Bye', reply: null },
  ]);

  await db.owner`update customer_messages set received_at = received_at - interval '61 minutes'`;
  await f.sweep();
  expect(await f.drain()).toBe(1);
  const [closed] = await conversations();
  expect(closed).toMatchObject({
    status: 'logged',
    outcome: 'no_answer_needed',
    event_id: expect.any(String),
  });
  const { body } = await f.request(`/v1/customer-conversations/${closed?.id}`, { key: f.adminKey });
  expect(body.transcript).toMatchObject([
    { role: 'customer', text: 'Thanks!', noAnswer: 'Only a thank you' },
    { role: 'customer', text: 'Bye', noAnswer: 'Only a thank you' },
  ]);
});

const media = (type: string, sidValue = `MM${randomUUID().replaceAll('-', '')}`) => ({
  MessageSid: sidValue,
  NumMedia: '1',
  MediaContentType0: type,
  MediaUrl0: `https://api.twilio.com/2010-04-01/Accounts/${twilio.accountSid}/Messages/${sidValue}/Media/ME${randomUUID().replaceAll('-', '')}`,
});

type Shown = { role?: string; text?: string; file?: { mediaType: string } }[];
/** The fake model, keeping what it was shown first for each message. */
function watchedModel() {
  const shown: Shown[] = [];
  const model = vi.fn(async (session: CustomerSession, sent: object[]) => {
    if ((sent as Shown).at(-1)?.role === 'user') shown.push([...sent] as Shown);
    return fakeModel(session, sent);
  });
  return { shown, model };
}

it('shows the agent photos and PDFs, also with the next message, and names other files', async () => {
  const opened: string[] = [];
  const { shown, model } = watchedModel();
  const f = await fixture({
    model,
    file: (address) => {
      opened.push(address);
      return new Response('file bytes');
    },
  });
  await setCustomerNumberWhatsApp(db.owner, line, true);
  const photo = media('image/jpeg');
  await message(f, '', photo);
  await f.drain();
  await message(f, 'Is this the right cream?');
  await message(f, 'My form', media('application/pdf; charset=binary'));
  await message(f, '', media('audio/ogg'));
  // A file it cannot name is still a file, and never opened.
  await message(f, '', { ...media('image/png'), MessageSid: sid() });
  await f.drain();

  const seen = shown.map((sent) =>
    sent
      .filter(({ role }) => role === 'user')
      .map(({ text: words, file }) => [words, file?.mediaType]),
  );
  const first = ['[photo]', 'image/jpeg'];
  const question = ['Is this the right cream?', undefined];
  const form = ['[PDF] My form', 'application/pdf'];
  const voiceNote = ['[voice note]', undefined];
  expect(seen).toEqual([
    [first],
    [first, question],
    [first, question, form],
    [first, question, form, voiceNote],
    [first, question, form, voiceNote, ['[photo]', undefined]],
  ]);
  expect(opened[0]).toBe(
    `https://mms.twiliocdn.com/${photo.MessageSid}/${photo.MediaUrl0.split('/').at(-1)}`,
  );
  expect((await messages()).map(({ status }) => status)).toEqual(Array(5).fill('sent'));
});

it('keeps each file with its own message when two arrive in the same moment', async () => {
  const { shown, model } = watchedModel();
  const f = await fixture({ model, file: (address) => new Response(address) });
  await setCustomerNumberWhatsApp(db.owner, line, true);
  const [photo, form] = [media('image/jpeg'), media('application/pdf')];
  await message(f, 'One', photo);
  await message(f, 'Two', form);
  // Microseconds apart, which a JavaScript date cannot tell apart.
  await db.owner`update customer_messages set received_at = date_trunc('milliseconds', now())
    + case when text = 'One' then interval '100 microseconds' else interval '200 microseconds' end`;
  await f.drain();
  const files = (shown.at(-1) as Array<{ role?: string; file?: { data: Uint8Array } }>)
    .filter(({ role }) => role === 'user')
    .map(({ file }) => Buffer.from(file?.data ?? []).toString());
  expect(files).toEqual([
    expect.stringContaining(photo.MessageSid),
    expect.stringContaining(form.MessageSid),
  ]);
});

it('opens no file from before the messages the model still sees', async () => {
  const opened: string[] = [];
  const { shown, model } = watchedModel();
  const f = await fixture({
    model,
    file: (address) => {
      opened.push(address);
      return new Response('file bytes');
    },
  });
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, '', media('image/jpeg'));
  await f.drain();
  const [first] = await db.owner<{ conversation_id: string; workspace_id: string }[]>`
    select conversation_id, workspace_id from customer_messages`;
  for (let index = 0; index < 24; index++)
    await db.owner`insert into customer_messages
      (workspace_id, conversation_id, provider, provider_message_id, status, text, reply)
      values (${first?.workspace_id ?? null}, ${first?.conversation_id ?? null}, 'twilio',
        ${sid()}, 'sent', ${`Later ${index}`}, 'Fine.')`;
  await message(f, 'And the photo?');
  await f.drain();
  expect(shown).toHaveLength(2);
  expect(opened).toHaveLength(1);
});

it('refuses a silence without a reason', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, 'Hi');
  const [job] = f.jobs as [Job];
  const { token, line: asked } = await f.runtime.claim(job.conversationId, job.admission);
  if (asked?.task !== 'reply') throw new Error('Not a reply');
  for (const reason of [undefined, ' '])
    await expect(
      f.runtime.lineReply(job.conversationId, token, asked.message.id, {
        status: 'no_answer',
        reason,
      }),
    ).rejects.toMatchObject({ status: 400 });
  expect((await messages()).map(({ status }) => status)).toEqual(['processing']);
});

it('still answers when a file cannot be opened or is too large', async () => {
  const answers = [
    () => new Response(null, { status: 403 }),
    () => new Response(new Uint8Array(7_000_001)),
  ];
  const { shown, model } = watchedModel();
  const f = await fixture({ model, file: () => answers.shift()?.() ?? new Response(null) });
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, 'See this', media('image/jpeg'));
  await f.drain();
  expect(shown).toEqual([[{ role: 'user', text: '[photo] See this' }]]);
  await message(f, 'And this', media('image/jpeg'));
  await f.drain();
  expect(shown).toHaveLength(2);
  expect(JSON.stringify(shown)).not.toContain('mediaType');
  expect(f.sent).toHaveLength(2);
});

it('opens a file only for the conversation it was sent in', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, '', media('image/jpeg'));
  const [theirs] = await db.owner<{ id: string }[]>`select id from customer_messages`;
  await message(f, 'Hi', { From: 'whatsapp:+12025550199' });
  const job = f.jobs.at(-1) as Job;
  const { token } = await f.runtime.claim(job.conversationId, job.admission);
  const open = (key: string) =>
    f.runtime.fileLink(job.conversationId, key, theirs?.id ?? '', AbortSignal.timeout(5000));
  await expect(open(token)).rejects.toMatchObject({ status: 404 });
  await expect(open(text.secret)).rejects.toMatchObject({ status: 401 });
});

it('shows typing until the answer is ready, and answers when that fails', async () => {
  const order: string[] = [];
  const f = await fixture({
    typingIntervalMs: 20,
    typing: async () => {
      order.push('typing');
      throw new Error('Twilio is down');
    },
    model: vi.fn(async (...args: Parameters<typeof fakeModel>) => {
      await vi.waitFor(() => expect(order.length).toBeGreaterThan(2));
      return fakeModel(...args);
    }),
    send: async () => void order.push('sent'),
  });
  await setCustomerNumberWhatsApp(db.owner, line, true);
  const MessageSid = sid();
  await message(f, 'Hello', { MessageSid });
  await f.drain();
  expect(new Set(f.typing.mock.calls.map(([shown]) => shown))).toEqual(new Set([MessageSid]));
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(order.filter((step) => step === 'sent')).toHaveLength(1);
  expect(order.at(-1)).toBe('sent');
});

it('shows typing only for the message being answered', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  await message(f, 'Hello');
  await message(f, 'Hi', { From: 'whatsapp:+12025550199' });
  const job = f.jobs.at(-1) as Job;
  const { token, line: work } = await f.runtime.claim(job.conversationId, job.admission);
  if (work?.task !== 'reply') throw new Error('Expected a reply job');
  const [other] = await db.owner<{ id: string }[]>`
    select id from customer_messages where id <> ${work.message.id}`;
  const show = (key: string, id = '') => f.runtime.lineTyping(job.conversationId, key, id);
  await show(token, other?.id);
  await expect(show(text.secret, work.message.id)).rejects.toMatchObject({ status: 401 });
  expect(f.typing).not.toHaveBeenCalled();
  await show(token, work.message.id);
  expect(f.typing).toHaveBeenCalledOnce();
});

it('copies each message once for the WhatsApp page, with the profile name and the file', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  const photo = {
    MessageSid: sid(),
    ProfileName: ' Dana L ',
    NumMedia: '1',
    MediaContentType0: 'image/jpeg',
  };
  const name = 'Dana L';
  // Twilio delivers the same message twice at once.
  await Promise.all([message(f, 'My cream', photo), message(f, 'My cream', photo)]);
  await f.drain();
  // A message without a profile name keeps the one we have.
  await message(f, 'Thanks');
  expect(await copies()).toEqual([
    incoming('My cream', { kind: 'attachment', name }),
    outgoing('sent', { name }),
    incoming('Thanks', { name }),
  ]);
  const seen = (workspace: string) =>
    inWorkspace(f.sql, workspace, async (tx) => {
      const chats = await tx`select 1 from whatsapp_number_chats`;
      return [chats.length, (await tx`select 1 from whatsapp_number_messages`).length];
    });
  expect(await seen(f.workspace.id)).toEqual([1, 3]);
  expect(await seen(randomUUID())).toEqual([0, 0]);
});

it('copies messages nobody answers, and from people who hide their number', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  const hidden = `US.${'1A2B'.repeat(10)}`;
  const from = `whatsapp:${hidden}`;
  expect((await message(f, 'Hello', { From: from, ExternalUserId: from })).status).toBe(200);
  expect(f.jobs).toHaveLength(0);
  expect(await messages()).toEqual([]);
  // A visible number is answered, though WhatsApp sends its ID too.
  await message(f, 'Hi', { ExternalUserId: from });
  expect(await f.drain()).toBe(1);

  await db.owner`update voice_agent_lines set detached_at = now()`;
  await message(f, 'Anyone there?');
  expect(await messages()).toHaveLength(1);
  expect(await copies()).toEqual([
    incoming('Hello', { contact: hidden }),
    incoming('Hi'),
    outgoing('sent'),
    incoming('Anyone there?'),
  ]);
  await setCustomerNumberWhatsApp(db.owner, line, false);
  await message(f, 'Not on WhatsApp');
  expect(await copies()).toHaveLength(4);
  expect((await message(f, 'Hi', { From: 'whatsapp:someone' })).status).toBe(400);
});

it.each(['fails', 'hangs'])('answers exactly once while saving a copy %s', async (problem) => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  const lock =
    problem === 'hangs'
      ? await holdLock(db, (tx) => tx`lock table whatsapp_number_chats in access exclusive mode`)
      : undefined;
  if (!lock) await db.owner`alter table whatsapp_number_chats rename to missing_chats`;
  expect((await message(f, 'Are you open?')).status).toBe(200);
  expect(await f.drain()).toBe(1);
  await f.sweep();
  await lock?.release();
  // The page misses both, and nothing saves them late.
  if (lock) expect(await copies()).toEqual([]);
  expect(f.sent).toEqual([{ from: line, to: customer, body: 'Thanks, noted.' }]);
  expect((await messages()).map(({ status }) => status)).toEqual(['sent']);
});

it('counts a flood past 300 messages an hour without keeping it', async () => {
  const f = await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  const at = new Date();
  const save = (body: string) =>
    saveReceived(f.sql, { to: line, from: customer, sid: sid(), body, at });
  await save('First');
  await db.owner`insert into whatsapp_number_messages
      (workspace_id, chat_id, key, direction, kind, text, sent_at)
    select workspace_id, id, 'flood-' || i, 'in', 'text', 'Flood', ${at}
    from whatsapp_number_chats, generate_series(1, 298) i`;
  await Promise.all([save('A'), save('B'), save('C')]);
  expect(await copies()).toHaveLength(300);
  const [chat] =
    await db.owner`select unsaved_messages, last_inbound_at from whatsapp_number_chats`;
  expect(chat).toEqual({ unsaved_messages: 2, last_inbound_at: at });
});

it('frees a one-connection pool when a copy cannot be saved in time', async () => {
  await fixture();
  await setCustomerNumberWhatsApp(db.owner, line, true);
  const sql = db.connect({ max: 1 });
  let release = () => {};
  const busy = sql.begin(async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
  });
  const at = new Date();
  // The caller goes on after its wait, though the only connection is taken.
  await saveReceived(sql, { to: line, from: customer, sid: sid(), body: 'Late', at });
  expect(Date.now() - at.getTime()).toBeLessThan(4000);
  release();
  await busy;
  await sql`select 1`;
  expect(await copies()).toEqual([]);
});
