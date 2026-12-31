import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { phoneWorld } from '../helpers/agent-calls.js';
import { newPhone } from '../helpers/agent-whatsapp.js';
import { agentWorld, call, finish, required } from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';

/** What a member reads of an agent (docs/specs/agents-rebuild-step-4.md §6). */
vi.stubEnv('RETAINER_AGENTS', 'true');
const db = useTestDatabase();

describe.concurrent('conversations', () => {
  it('gives each owner of a chat its own part, before the chat is on the timeline', async () => {
    const w = await phoneWorld(db);
    const from = newPhone();
    const dana = await w.person(from);
    const agent = await w.agent(w.answering);
    await w.write(from, 'Is Tuesday free?');
    const first = required((await w.assignments(agent.id))[0]).id;
    await w.run(first, [
      call('whatsapp_send', { to: from, text: 'It is.' }),
      () => finish('Answered.'),
    ]);
    await w.report(required(w.twilio.accepted.at(-1)), 'delivered');
    await w.write(from, 'And Sunday?');
    const second = required((await w.assignments(agent.id))[1]).id;
    // A message to a number whose agent is off reaches nobody, and is no conversation of an agent.
    const other = await w.addNumber();
    await w.write(from, 'Hello?', { to: other.number });

    const { items } = await w.agents.conversations(w.caller, agent.id);
    expect(items).toMatchObject([
      {
        channel: 'whatsapp',
        person: { address: from },
        excerpt: 'And Sunday?',
        direction: 'in',
        assignment: { id: second },
        record: { id: dana, label: 'Dana Levi' },
        eventId: null,
      },
      { excerpt: 'It is.', direction: 'out', state: 'delivered', assignment: { id: first } },
    ]);
    const read = async (key: string) =>
      (await w.agents.conversation(w.caller, agent.id, key)).items.map(({ text }) => text);
    expect(await read(required(items[0]).key)).toEqual(['And Sunday?']);
    expect(await read(required(items[1]).key)).toEqual(['Is Tuesday free?', 'It is.']);
    const page = await w.agents.conversations(w.caller, agent.id, { limit: 1 });
    const next = await w.agents.conversations(w.caller, agent.id, {
      limit: 1,
      cursor: required(page.nextCursor),
    });
    expect([...page.items, ...next.items]).toEqual(items);
    expect(next.nextCursor).toBeNull();
    for (const filter of [{ assignment: first }, { channel: 'whatsapp' as const }])
      expect((await w.agents.conversations(w.caller, agent.id, filter)).items.length).toBe(
        'assignment' in filter ? 1 : 2,
      );
    expect((await w.agents.conversations(w.caller, agent.id, { channel: 'phone' })).items).toEqual(
      [],
    );
    const stranger = await w.agent({ tools: ['query_records'], channels: {} }, 'Other');
    await expect(
      w.agents.conversation(w.caller, stranger.id, required(items[0]).key),
    ).rejects.toMatchObject({ status: 404 });
    await expect(w.agents.conversation(w.caller, agent.id, 'x')).rejects.toMatchObject({
      status: 404,
    });
  }, 60_000);

  it('pages through every turn of a long call, once it is over', async () => {
    const w = await phoneWorld(db);
    const from = newPhone();
    const agent = await w.agent(w.answers());
    const speaker = required(await w.ring(from));
    await speaker.claim();
    const [job] = await w.assignments(agent.id);
    const id = required(job).id;
    expect((await w.agents.conversations(w.caller, agent.id)).items).toMatchObject([
      { channel: 'phone', state: 'open', direction: 'in' },
    ]);
    expect((await w.agents.listAssignments(w.caller, { agent: agent.id })).items).toMatchObject([
      { id, onCall: { person: from, since: expect.any(String) } },
    ]);
    const transcript = Array.from({ length: 180 }, (_, index) => ({
      role: index % 2 ? ('customer' as const) : ('agent' as const),
      text: `Turn ${index}. ${'word '.repeat(120)}`,
      at: new Date(Date.now() - (180 - index) * 1000).toISOString(),
    }));
    await speaker.finish({ transcript });
    const [item] = (await w.agents.conversations(w.caller, agent.id)).items;
    expect(item).toMatchObject({
      channel: 'phone',
      state: 'answered',
      excerpt: 'They spoke.',
      person: { address: from },
    });
    const texts: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await w.agents.conversation(w.caller, agent.id, required(item).key, {
        limit: 50,
        cursor,
      });
      texts.unshift(...page.items.map(({ text }) => text));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(texts).toEqual(transcript.map(({ text }) => text));
    expect((await w.agents.listAssignments(w.caller, { agent: agent.id })).items).toMatchObject([
      { onCall: null },
    ]);
  }, 60_000);
});

describe.concurrent('where work stands', () => {
  it('is counted for the agent and said of the assignment', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent();
    const asking = await w.start(agent.id);
    await w.run(asking, [
      () => call('ask', { question: 'Offer Tuesday?', options: ['Yes', 'No'], to: w.eve.id }),
    ]);
    const sleeping = await w.start(agent.id);
    await w.run(sleeping, [
      () => call('wakeup_set', { inMinutes: 600, reason: 'Ask again.' }),
      () => call('wait', { for: 'wakeup', note: 'Nobody answered.' }),
    ]);
    const lost = await w.start(agent.id);
    w.mail.mode = 'lose';
    await w.run(lost, [
      () => call('email_send', { to: ['dana@example.com'], subject: 'Hi', text: 'Hello.' }),
      () => finish('Sent, I think.'),
    ]);
    const eve = w.callerOf(w.eve);
    const mine = (await w.agents.list(eve)).items[0];
    expect(mine).toMatchObject({ questionsForYou: 1, unknownResults: 1, failing: 0 });
    expect((await w.agents.list(w.caller)).items).toMatchObject([{ questionsForYou: 0 }]);

    const about = async (attention: 'mine' | 'unknown' | 'failed', caller = eve) =>
      (await w.agents.listAssignments(caller, { agent: agent.id, attention })).items.map(
        ({ id }) => id,
      );
    expect(await about('mine')).toEqual([asking]);
    expect(await about('mine', w.caller)).toEqual([]);
    expect(await about('unknown')).toEqual([lost]);
    expect(await about('failed')).toEqual([]);
    // A worker that died in a step of its own leaves nothing to settle: it is asked again.
    const [step] =
      await db.owner`update assignment_actions set status='pending',dispatch_state='submitted',
      finished_at=null,result=null where assignment_id=${sleeping} and operation='wakeup_set' returning id`;
    expect(step).toBeDefined();
    expect(await about('unknown')).toEqual([lost]);
    expect((await w.agents.getAssignment(eve, sleeping)).openItems.unknownActions).toEqual([]);

    expect(await w.agents.getAssignment(eve, asking)).toMatchObject({
      url: expect.stringMatching(
        new RegExp(`/app/w/[^/]+/agents/${agent.id}\\?assignment=${asking}$`),
      ),
      flags: { question: true, unknownResult: false, failing: false },
      lastEnding: { kind: 'ask' },
      actions: ['message', 'stop', 'answer'],
      openItems: { questions: [{ yours: true, recipient: { name: 'Eve Editor' } }] },
    });
    expect(await w.agents.getAssignment(w.caller, asking)).toMatchObject({
      actions: ['message', 'stop'],
      questionsForYou: [],
      openItems: { questions: [{ yours: false }] },
    });
    expect(await w.agents.getAssignment(eve, sleeping)).toMatchObject({
      lastEnding: { kind: 'wait', waitsFor: 'wakeup' },
      nextWake: { at: expect.any(String), reason: 'Ask again.' },
    });
    // Its work is over and nobody knows whether the email left. A member can still say.
    const open = await w.agents.getAssignment(eve, lost);
    expect(open.actions).toContain('resolve_action');
    expect(open.openItems.unknownActions).toMatchObject([
      {
        tool: 'email_send',
        target: { kind: 'email', value: 'dana@example.com' },
        outcomes: ['done', 'not_done'],
      },
    ]);
    await w.agents.resolveAction(eve, lost, required(open.openItems.unknownActions[0]).id, {
      outcome: 'done',
    });
    expect(await about('unknown')).toEqual([]);

    const question = required((await w.agents.getAssignment(eve, asking)).questionsForYou[0]);
    await w.agents.answer(eve, asking, question.id, { option: 'Yes' });
    await w.agents.messageAssignment(w.caller, asking, {
      text: 'She moved to Sunday.',
      idempotencyKey: randomUUID(),
    });
    expect(await w.agents.getAssignment(eve, asking)).toMatchObject({
      answers: [{ question: 'Offer Tuesday?', answer: 'Yes', recipient: { name: 'Eve Editor' } }],
      messages: [{ text: 'She moved to Sunday.', by: { name: 'Ada Admin' }, read: false }],
      flags: { question: false },
    });
    expect(await about('mine')).toEqual([]);
  }, 60_000);

  it('offers a member who only reads nothing to do, and lists versions newest first', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent();
    const id = await w.start(agent.id);
    const viewer = { ...w.callerOf(w.eve), scopes: ['read' as const] };
    expect((await w.agents.get(viewer, agent.id)).actions).toEqual([]);
    expect((await w.agents.getAssignment(viewer, id)).actions).toEqual([]);
    await w.agents.saveVersion(w.callerOf(w.eve), agent.id, {
      definition: w.definition({ sendGapHours: 24 }),
    });
    const versions = await w.agents.versions(viewer, agent.id);
    expect(versions).toMatchObject({
      items: [
        { number: 2, active: true, pending: false, createdBy: { name: 'Eve Editor' } },
        { number: 1, active: false, check: 'passed', createdBy: { name: 'Ada Admin' } },
      ],
      nextCursor: null,
    });
    const page = await w.agents.versions(viewer, agent.id, { limit: 1 });
    expect(
      (await w.agents.versions(viewer, agent.id, { limit: 1, cursor: required(page.nextCursor) }))
        .items,
    ).toEqual([versions.items[1]]);
  }, 60_000);
});
