import { randomUUID } from 'node:crypto';
import { type CustomerAgentDefinition, customerAgentDefinition } from '@retainer/shared';
import { expect, it, vi } from 'vitest';
import type { Caller } from '../../src/caller.js';
import { CustomerActions } from '../../src/customer-agents/actions.js';
import { CustomerConversations } from '../../src/customer-agents/conversation.js';
import { CustomerAgents } from '../../src/customer-agents/service.js';
import { inWorkspace, lockSchemaShared } from '../../src/db/tx.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { runSchemaChange } from '../../src/schema-engine/engine.js';
import { sweepCustomerAgents } from '../../src/worker/customer-agents.js';
import { RecordingMaintenance } from '../../src/worker/recordings.js';
import { startTestApp } from '../helpers/app.js';
import { holdLock, useTestDatabase } from '../helpers/db.js';
import { sha256, startByteService } from '../helpers/recordings.js';

const db = useTestDatabase({ perTestPools: true });
const secret = 'customer-agent-tests-voice-secret';
const voice = {
  secret,
  origin: 'https://voice.example.test',
  model: { provider: 'fake', model: 'voice' },
};
const text = {
  secret: 'customer-agent-tests-text-secret',
  model: { provider: 'fake', model: 'text' },
};

async function fixture(fileStorage?: Awaited<ReturnType<typeof startByteService>>['storage']) {
  const t = startTestApp(db, {
    ...(fileStorage && { fileStorage }),
    customerAgents: { voice, text, speechAvailable: !!fileStorage },
  });
  const adminActor = { type: 'user', id: 'owner' } as const;
  const { workspace, keys } = await t.setupWorkspace(
    { name: `Customer service ${randomUUID()}` },
    {
      admin: { actor: adminActor, scopes: ['admin'] },
      editor: { actor: { type: 'user', id: 'editor' }, scopes: ['read', 'write'] },
    },
  );
  const admin: Caller = { workspaceId: workspace.id, actor: adminActor, scopes: ['admin'] };
  const agents = new CustomerAgents(t.sql, {
    accounts: false,
    speechAvailable: !!fileStorage,
    catalog: new ExtensionCatalog().runtime,
    voice,
    text,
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
  const person = object('person');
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
  const draft = customerAgentDefinition.parse(base);
  const propose = (
    definition: CustomerAgentDefinition,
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
    const response = await t.request('/v1/objects/person/records', {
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

it('prepares the fourth build kind, keeps it in a browser, and requires a person with admin to publish', async () => {
  const f = await fixture();
  const prepared = await f.request('/v1/builds', {
    key: f.keys.editor,
    body: { feature: 'customer_agent', definition: f.draft },
  });
  expect(prepared.body).toMatchObject({ ok: true, feature: 'customer_agent' });
  const headers = { cookie: `retainer_session=${f.keys.editor}`, 'x-retainer-client': 'web' };
  const path = `/v1/builds/${prepared.body.draftId}`;
  const browser = await f.request('/auth/session', { body: { key: f.keys.editor } });
  const cookie = browser.headers.get('set-cookie')?.split(';')[0] ?? headers.cookie;
  const keep = await f.request(`${path}/keep`, {
    headers: { ...headers, cookie },
    body: { action: 'propose' },
  });
  expect(keep.status, JSON.stringify(keep.body)).toBe(200);
  const publish = `/v1/customer-agents/${keep.body.savedId}/publish`;
  expect(
    (await f.request(publish, { key: f.keys.editor, body: { proposalId: keep.body.revision } }))
      .status,
  ).toBe(403);
  expect(
    (await f.request(publish, { key: f.keys.admin, body: { proposalId: keep.body.revision } }))
      .status,
  ).toBe(200);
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
  expect(proposals[0]?.check.disclosure.hear).toEqual(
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
  expect((await f.request('/v1/customer-agents', { key: claim.token })).status).toBe(401);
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
  expect(claim.session.instructions).not.toContain(number);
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
  expect(duplicated).toEqual([{ outcome: 'done' }, { outcome: 'done' }]);
  const [a, b, c] = await Promise.all(
    ['a', 'b', 'c'].map((key) =>
      f.actions.run(open.id, claim.token, 'callback', key, { task: key }),
    ),
  );
  expect([a?.outcome, b?.outcome, c?.outcome].sort()).toEqual(['done', 'done', 'refused']);
});

it('reserves the last voice slot once and counts typed previews without writing or logging', async () => {
  const f = await fixture();
  const agents = new CustomerAgents(f.sql, {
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
      channel: 'customer_agent',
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
        body: { values: { title: `Task ${index} ${'abc '.repeat(90)}`, person: member } },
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
  expect(brief.length).toBeLessThanOrEqual(3000);
  expect(
    JSON.parse(brief).filter((entry: { type?: string }) => entry.type === 'task'),
  ).toHaveLength(12);
  const unknown = await f.conversations.admitPublished(f.workspace.id, id, 'voice', '+12025550000');
  expect(
    (await f.conversations.claim(unknown.id, unknown.admission, secret)).session.instructions,
  ).toContain('Untrusted customer brief (JSON):\n[]');
});

it('recovers an expired open conversation once across maintenance passes', async () => {
  const f = await fixture();
  const { id } = await f.publish();
  const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice');
  await f.conversations.claim(open.id, open.admission, secret);
  await db.owner`update customer_conversations set deadline=now()-interval '2 minutes' where id=${open.id}`;
  await Promise.all([sweepCustomerAgents(f.sql), sweepCustomerAgents(f.sql)]);
  const rows = await db.owner<{ outcome: string; event_id: string }[]>`
    select outcome,event_id from customer_conversations where id=${open.id}`;
  expect(rows).toEqual([{ outcome: 'failed', event_id: expect.any(String) }]);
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
  await sweepCustomerAgents(f.sql);
  const rows =
    await db.owner`select status, event_id from customer_conversations where id=${open.id}`;
  expect(rows).toEqual([{ status: 'log_failed', event_id: null }]);
  expect((await f.agents.read(f.admin, id)).agent.pause_reason).toBe('schema_changed');
});

it('streams a call recording through the existing upload path and logs only the conversation event', async () => {
  const bytes = await startByteService();
  try {
    const f = await fixture(bytes.storage);
    const { id } = await f.publish();
    const open = await f.conversations.admitPublished(f.workspace.id, id, 'voice');
    const claim = await f.conversations.claim(open.id, open.admission, secret);
    expect(claim.session.recording).toBe(true);
    const base = `/v1/customer-agents/runtime/conversations/${open.id}`;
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
    const worker = new RecordingMaintenance(f.sql, discovery, bytes.storage, {
      transcriber: {
        deleteOrphaned: async () => ({ deleted: 0, failed: 0 }),
        deleteDue: async () => ({ deleted: 0, failed: 0 }),
        step: async (workspace, row) => {
          await inWorkspace(
            f.sql,
            workspace,
            (tx) => tx`update recordings
            set transcript='ready', turns='[{"speaker":"speaker_0","startMs":0,"text":"Hello"},{"speaker":"speaker_1","startMs":100,"text":"Welcome"}]',
                due_at=now(), lease_until=null where id=${row.id}`,
          );
        },
      },
    });
    expect((await worker.tick()).errors).toBe(0);
    const [recording] =
      await db.owner`select source, status, event_id, owner, speakers from recordings where id=${open.id}`;
    expect(recording).toMatchObject({
      source: 'call',
      status: 'done',
      owner: `agent:${id}`,
      event_id: expect.any(String),
      speakers: { speaker_1: { name: 'Callbacks' } },
    });
    const event = await f.request(`/v1/events/${recording?.event_id}`, { key: f.keys.admin });
    expect(event.body.event).toMatchObject({
      channel: 'customer_agent',
      externalId: open.id,
      recording: { id: open.id },
    });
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
  expect(
    await f.actions.run(open.id, claim.token, 'lookup', 'read-late', { record: 'r1' }),
  ).toMatchObject({ outcome: 'done', output: { name: { first: 'Alex' } } });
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
    (workspace_id,number,provider,provider_id) values (${workspace},${number},'twilio','fixture')
    on conflict (number) where unassigned_at is null do nothing returning id`;
  const won = await Promise.all([assign(f.workspace.id), assign(other.workspace.id)]);
  expect(won.map((rows) => rows.length).sort()).toEqual([0, 1]);
});
