import { randomUUID } from 'node:crypto';
import { type CustomerAgentDefinition, customerAgentDefinition } from '@retainer/shared';
import { expect, it } from 'vitest';
import type { Caller } from '../../src/caller.js';
import { CustomerActions } from '../../src/customer-agents/actions.js';
import { CustomerConversations } from '../../src/customer-agents/conversation.js';
import { CustomerAgents } from '../../src/customer-agents/service.js';
import { inWorkspace, lockSchemaShared } from '../../src/db/tx.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';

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

async function fixture() {
  const t = startTestApp(db, { customerAgents: { voice, text } });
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
