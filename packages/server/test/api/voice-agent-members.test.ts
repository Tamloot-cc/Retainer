import { type VoiceAgentDefinition, voiceAgentDefinition } from '@retainer/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Caller } from '../../src/caller.js';
import { RUNTIME_ROLE, type Sql } from '../../src/db/client.js';
import { inWorkspace, lockSchemaShared } from '../../src/db/tx.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { createRecord, readRecord } from '../../src/records/service.js';
import { runSchemaChange } from '../../src/schema-engine/engine.js';
import { CustomerActions } from '../../src/voice-agents/actions.js';
import { CustomerConversations } from '../../src/voice-agents/conversation.js';
import { readCustomerConversation } from '../../src/voice-agents/detail.js';
import { VoiceAgents } from '../../src/voice-agents/service.js';
import { endLostMemberships } from '../../src/workspaces/leaving.js';
import { useTestDatabase } from '../helpers/db.js';
import {
  addMember,
  agentCaller,
  type TestMember,
  workspaceWithMembers,
} from '../helpers/members.js';

/** Voice agents and member fields (docs/specs/member-field.md 11.1). */

const db = useTestDatabase();
const secret = 'voice-agent-members-voice-secret';
let sql: Sql;
let workspaceId: string;
let admin: Caller;
let agents: VoiceAgents;
let conversations: CustomerConversations;
let actions: CustomerActions;
let levi: TestMember;
let cohen: TestMember;
let outsider: TestMember;
let field: (object: string, name: string) => string;
let objectId: (name: string) => string;
let numbers = 0;

beforeAll(async () => {
  sql = db.connect({ role: RUNTIME_ROLE });
  ({ workspaceId } = await workspaceWithMembers(db.owner, { name: 'Clinic', template: 'clinic' }));
  levi = await addMember(db.owner, workspaceId, 'Dr Levi');
  cohen = await addMember(db.owner, workspaceId, 'Dr Cohen');
  outsider = await addMember(db.owner, workspaceId, 'Dr Third');
  admin = { workspaceId, actor: { type: 'user', id: 'owner' }, scopes: ['admin'] };
  await inWorkspace(sql, workspaceId, (tx) =>
    runSchemaChange(tx, {
      ...admin,
      operations: [
        {
          op: 'create_field',
          object: 'patient',
          field: { name: 'doctor', label: 'Doctor', type: 'member' },
        },
        {
          op: 'create_field',
          object: 'appointment',
          field: { name: 'team', label: 'Team', type: 'member', settings: { multiple: true } },
        },
      ],
    }),
  );
  agents = new VoiceAgents(sql, {
    accounts: false,
    speechAvailable: false,
    limits: { callMinutes: 5000, deploymentCallMinutes: 5000, simultaneousCalls: 50 },
    catalog: new ExtensionCatalog().runtime,
    voice: {
      secret,
      origin: 'https://voice.example.test',
      model: { provider: 'fake', model: 'voice' },
    },
  });
  conversations = new CustomerConversations(agents);
  actions = new CustomerActions(conversations);
  const { objects } = await agents.capabilities(admin);
  const object = (name: string) => {
    const found = objects.find((entry) => entry.name === name);
    if (!found) throw new Error(`Missing ${name}`);
    return found;
  };
  objectId = (name) => object(name).id;
  field = (name, of) => {
    const id = object(name).fields.find((entry) => entry.name === of)?.id;
    if (!id) throw new Error(`Missing ${name}.${of}`);
    return id;
  };
});

type Values = Extract<VoiceAgentDefinition['actions'][number], { kind: 'create' }>['values'];

/** Books an appointment with `values`, and reads it and the patient back. */
const draft = (values: Values, extra: unknown[] = []) =>
  voiceAgentDefinition.parse({
    name: 'Front desk',
    language: 'English',
    instructions: 'Book appointments.',
    event: objectId('conversation'),
    voice: { greeting: 'Hello' },
    records: {
      match: [field('patient', 'phones')],
      brief: [field('patient', 'name'), field('patient', 'doctor')],
    },
    actions: [
      {
        kind: 'create',
        name: 'book',
        description: 'Book the appointment',
        channels: ['voice'],
        object: objectId('appointment'),
        values: { [field('appointment', 'title')]: { source: 'fixed', value: 'Visit' }, ...values },
      },
      {
        kind: 'read',
        name: 'lookup',
        description: 'Read an appointment',
        channels: ['voice'],
        object: objectId('appointment'),
        fields: [field('appointment', 'practitioner'), field('appointment', 'team')],
      },
      ...extra,
    ],
    handOver: 'book',
  });

const publish = async (definition: VoiceAgentDefinition) => {
  const proposal = await inWorkspace(sql, workspaceId, async (tx) => {
    await lockSchemaShared(tx, workspaceId);
    return agents.propose(tx, admin, definition);
  });
  await agents.publish(admin, proposal.id, proposal.updatedAt);
  return proposal.id;
};

/** A live call from a new number, whose patient has this doctor. */
async function call(agent: string, doctor?: string) {
  const number = `+1202555${String(1000 + numbers++)}`;
  const patient = await createRecord(sql, admin, 'patient', {
    name: { first: 'Pat' },
    phones: { primary: { number } },
    ...(doctor && { doctor }),
  });
  const open = await conversations.admitPublished(workspaceId, agent, 'voice', number);
  const claim = await conversations.claim(open.id, open.admission, secret);
  let key = 0;
  return {
    id: open.id,
    patient: patient.record.id,
    session: claim.session,
    run: (name: string, input: Record<string, unknown>) =>
      actions.run(open.id, claim.token, name, `k${key++}`, input),
  };
}

const booked = async (conversation: string) => {
  const [row] = await db.owner<{ id: string }[]>`
    select touched_records->>0 as id from customer_action_calls
    where conversation_id = ${conversation} and name = 'book' and result->>'outcome' = 'done'
    order by created_at desc limit 1`;
  return (await readRecord(sql, admin, row?.id as string)).fields;
};

async function leave(member: TestMember) {
  await db.owner.begin(async (tx) => {
    await tx`delete from workspace_members where user_id = ${member.id}`;
    await endLostMemberships(tx as never, [{ workspaceId, userId: member.id }]);
  });
}
const comeBack = (member: TestMember) => db.owner`
  insert into workspace_members (organization_id, workspace_id, user_id, role)
  select organization_id, id, ${member.id}, 'editor' from workspaces where id = ${workspaceId}`;

const listed = (members: TestMember[], argument = 'who') => ({
  source: 'member' as const,
  argument,
  members: members.map(({ id }) => id),
});

it('assigns a fixed practitioner during the call and reads back only their name', async () => {
  const agent = await publish(
    draft({
      // Agents may write an ID in either case.
      [field('appointment', 'practitioner')]: { source: 'fixed', value: levi.id.toUpperCase() },
    }),
  );
  const { id, run, session } = await call(agent, cohen.id);
  // The brief holds the patient's own doctor, by name.
  expect(session.instructions).toContain('Dr Cohen');
  const done = await run('book', {});
  expect(done.outcome).toBe('done');
  expect(await booked(id)).toMatchObject({ practitioner: levi.id });
  const read = await run('lookup', { record: done.output?.record });
  expect(read).toEqual({ outcome: 'done', output: { practitioner: 'Dr Levi', team: [] } });
  const sent = JSON.stringify([session, read]);
  for (const { id, email } of [levi, cohen]) {
    expect(sent).not.toContain(id);
    expect(sent).not.toContain(email);
  }
});

it('assigns the listed member the customer chose, and no one else', async () => {
  const agent = await publish(
    draft({ [field('appointment', 'practitioner')]: listed([levi, cohen]) }),
  );
  const { id, run, session } = await call(agent);
  const book = session.tools.find(({ name }) => name === 'book');
  expect(book?.parameters.properties.who).toEqual({
    type: 'string',
    enum: ['m1', 'm2'],
    description: 'The handle of one of these people: m1 is Dr Levi, m2 is Dr Cohen.',
  });
  expect(book?.description).toContain('Dr Levi, Dr Cohen');
  expect(JSON.stringify(session)).not.toContain(levi.id);
  expect(JSON.stringify(session)).not.toContain(levi.email);

  for (const who of ['m3', outsider.id, levi.id, 'Dr Third', 'me', ['m1', 'm2']])
    expect(await run('book', { who })).toMatchObject({
      outcome: 'refused',
      reason: expect.stringContaining('Offer m1 (Dr Levi) or m2 (Dr Cohen)'),
    });
  expect((await run('book', { who: 'm2' })).outcome).toBe('done');
  expect(await booked(id)).toMatchObject({ practitioner: cohen.id });
  // A person or agent reading the conversation sees who a handle stood for.
  const detail = await readCustomerConversation(sql, admin, id);
  expect(detail.actions.at(-1)).toMatchObject({
    input: { who: 'm2' },
    members: { m2: 'Dr Cohen' },
  });
});

it('fills a field with several members from handles, a fixed set or a record’s one member', async () => {
  const team = field('appointment', 'team');
  const chosen = await call(await publish(draft({ [team]: listed([levi, cohen, outsider]) })));
  expect(
    chosen.session.tools.find(({ name }) => name === 'book')?.parameters.properties.who,
  ).toMatchObject({ type: 'array', items: { enum: ['m1', 'm2', 'm3'] }, maxItems: 3 });
  expect((await chosen.run('book', { who: [] })).outcome).toBe('refused');
  const done = await chosen.run('book', { who: ['m2', 'm1', 'm2'] });
  expect(done.outcome).toBe('done');
  expect(await booked(chosen.id)).toMatchObject({ team: [levi.id, cohen.id].sort() });
  const read = await chosen.run('lookup', { record: done.output?.record });
  expect([read.output?.team].flat().toSorted()).toEqual(['Dr Cohen', 'Dr Levi']);

  const fixed = await call(
    await publish(draft({ [team]: { source: 'fixed', value: [levi.id, outsider.id] } })),
  );
  expect((await fixed.run('book', {})).outcome).toBe('done');
  expect(await booked(fixed.id)).toMatchObject({ team: [levi.id, outsider.id].sort() });

  const own = { source: 'record' as const, argument: 'patient', field: field('patient', 'doctor') };
  const inherits = await publish(
    draft({ [field('appointment', 'practitioner')]: own, [team]: own }),
  );
  const record = await call(inherits, cohen.id);
  expect((await record.run('book', { patient: 'r1' })).outcome).toBe('done');
  expect(await booked(record.id)).toMatchObject({ practitioner: cohen.id, team: [cohen.id] });
});

it('replaces a person’s choice without waiting for review', async () => {
  const doctor = field('patient', 'doctor');
  const definition = draft({}, [
    {
      kind: 'update',
      name: 'switch_doctor',
      description: 'Change the patient’s doctor',
      channels: ['voice'],
      object: objectId('patient'),
      values: { [doctor]: listed([levi, cohen]) },
    },
  ]);
  const check = await agents.check(admin, definition);
  expect(check.warnings).toEqual([]);
  const { run, patient } = await call(await publish(definition), levi.id);
  expect(await run('switch_doctor', { record: 'r1', who: 'm2' })).toEqual({ outcome: 'done' });
  expect((await readRecord(sql, admin, patient)).fields.doctor).toBe(cohen.id);
});

describe('checking', () => {
  const practitioner = () => field('appointment', 'practitioner');
  const problemsOf = async (values: Values) =>
    (await agents.check(admin, draft(values))).problems.map(({ message }) => message);

  it('offers members to list, and shows who a draft can assign', async () => {
    const capabilities = await agents.capabilities(admin);
    expect(capabilities).toMatchObject({
      members: expect.arrayContaining([{ id: levi.id, name: 'Dr Levi', email: levi.email }]),
    });
    const { problems, disclosure } = await agents.check(
      admin,
      draft({ [practitioner()]: listed([levi, cohen]) }),
    );
    expect(problems).toEqual([]);
    expect(disclosure.change[0]).toMatchObject({
      assigns: [{ label: 'Practitioner', members: ['Dr Levi', 'Dr Cohen'] }],
      text: expect.stringContaining('Practitioner (Dr Levi, Dr Cohen)'),
    });
  });

  it('refuses me, emails, names, strangers and bindings that do not fit', async () => {
    for (const value of ['me', levi.email, 'Dr Levi', [levi.id]])
      expect(await problemsOf({ [practitioner()]: { source: 'fixed', value } })).toEqual([
        expect.stringContaining('Give one member ID'),
      ]);
    const stranger = '11111111-1111-4111-8111-111111111111';
    expect(
      await problemsOf({ [practitioner()]: { ...listed([levi]), members: [stranger] } }),
    ).toEqual([expect.stringContaining('is not a current member')]);
    expect(
      await problemsOf({ [practitioner()]: { source: 'caller', argument: 'a', type: 'string' } }),
    ).toEqual([expect.stringContaining('source "member"')]);
    expect(await problemsOf({ [field('appointment', 'title')]: listed([levi]) })).toEqual([
      'The binding type does not match this field',
    ]);
    expect(
      await problemsOf({
        [practitioner()]: listed([levi]),
        [field('appointment', 'team')]: listed([levi]),
      }),
    ).toEqual(['An argument must have one type']);
    expect(() =>
      draft({ [practitioner()]: { ...listed([]), members: Array(21).fill(levi.id) } }),
    ).toThrow();
  });

  it('refuses to publish someone who left, and warns about one who leaves later', async () => {
    const definition = draft({ [practitioner()]: listed([levi, cohen]) });
    const agent = await publish(definition);
    const live = await call(agent);
    const fixedAgent = await publish(
      draft({ [practitioner()]: { source: 'fixed', value: levi.id } }),
    );
    expect((await agents.read(admin, agent)).warnings).toEqual([]);
    await leave(levi);
    try {
      // During a call that began while they were a member.
      expect(await live.run('book', { who: 'm1' })).toEqual({
        outcome: 'refused',
        reason: 'Dr Levi is no longer available. Offer m2 (Dr Cohen), or take a message',
      });
      expect((await live.run('book', { who: 'm2' })).outcome).toBe('done');

      // The agent keeps answering and offers only who is left.
      const next = await call(agent);
      expect(
        next.session.tools.find(({ name }) => name === 'book')?.parameters.properties.who?.enum,
      ).toEqual(['m2']);
      const read = await agents.read(admin, agent);
      expect(read.agent.pause_reason).toBeNull();
      expect(read.warnings).toEqual([
        expect.objectContaining({
          message: expect.stringContaining('Dr Levi no longer has access'),
        }),
      ]);
      expect(read.memberFields).toEqual({
        [practitioner()]: 'Practitioner',
      });
      expect(read.members[levi.id]).toMatchObject({ name: 'Dr Levi', status: 'left' });

      const alone = await call(fixedAgent);
      expect(await alone.run('book', {})).toMatchObject({
        outcome: 'refused',
        reason: expect.stringContaining('Dr Levi is no longer available'),
      });

      expect((await agents.check(admin, definition)).problems).toEqual([
        expect.objectContaining({ message: expect.stringContaining('is not a current member') }),
      ]);
      await expect(publish(definition)).rejects.toMatchObject({ code: 'invalid_voice_agent' });
    } finally {
      await comeBack(levi);
    }
  });
});

it('previews with the same choices and refusals, and writes nothing', async () => {
  const definition = draft({ [field('appointment', 'practitioner')]: listed([levi, cohen]) });
  const tester: Caller = {
    ...admin,
    actor: { type: 'user', id: cohen.id },
    person: { id: cohen.id, name: cohen.name, check: { kind: 'session', token: 'unused' } },
  };
  const count = async () => (await db.owner`select id from records`).length;
  const before = await count();
  const preview = await conversations.preview(tester, definition, 'voice', {});
  const { token } = await conversations.claim(preview.id, preview.admission, secret);
  const run = (name: string, key: string, input: Record<string, unknown>) =>
    actions.run(preview.id, token, name, key, input);
  expect((await run('book', 'a', { who: 'm9' })).outcome).toBe('refused');
  const done = await run('book', 'b', { who: 'm1' });
  expect(done).toMatchObject({ outcome: 'done', example: true });
  expect(await run('lookup', 'c', { record: done.output?.record })).toMatchObject({
    output: { practitioner: 'Dr Levi' },
  });
  expect(await count()).toBe(before);
});
