import type { AgentDefinition } from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import { inWorkspace } from '../../src/db/tx.js';
import { routeJobDelivery } from '../../src/job-runtime/delivery.js';
import { callTo, phoneWorld } from '../helpers/agent-calls.js';
import { codeWorld } from '../helpers/agent-code.js';
import { newPhone } from '../helpers/agent-whatsapp.js';
import { call, finish, required, result } from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';

/** What an agent's voice does during a call (agents-rebuild-step-3 §6.4). */
const db = useTestDatabase();
const tool = (name: string, body: string) => `
  ${name}: tool({
    description: 'Does ${name}.',
    input: { type: 'object', properties: { n: { type: 'integer' } }, additionalProperties: false },
    async run(_input, ctx) { ${body} },
  }),`;
/** A step the server holds for a while, since code has no timers. */
const PAUSE = `await ctx.query_records('pause', { object: 'person' });`;
const held = (ms: number) => (step: { step: string }) =>
  step.step === 'pause' ? new Promise((resolve) => setTimeout(resolve, ms)) : undefined;
const task = (step: string) =>
  `await ctx.upsert_record('${step}', { object: 'task', values: { title: '${step}' } });`;

/** An agent with code whose voice may use these tools, on a call it has just answered. */
async function onTheLine(
  tools: string,
  phone: string[],
  options: { lineWait?: number; more?: Partial<AgentDefinition>; broken?: boolean } = {},
) {
  const w = await phoneWorld(db, (world) =>
    codeWorld(db, { ...world, lineWait: options.lineWait ?? 8000 }),
  );
  const agent = await w.codeAgent(`export const tools = {${tools}\n};`, {
    ...w.answers({ tools: phone }),
    ...options.more,
  });
  w.hooks.before = held(1500);
  // A broken sandbox runs nothing until the test starts a worker of its own.
  const stop = w.work(
    options.broken
      ? w.make({
          runner: {
            executable: {} as never,
            apiOrigin: w.origin,
            invoke: async () => ({ status: 'failed', code: 'sandbox_unavailable' }),
          },
        })
      : undefined,
  );
  const from = newPhone();
  const speaker = await required(await w.ring(from)).claim();
  const id = required((await w.jobs(agent.id))[0]).id;
  const titles = async () =>
    (
      await w.owner<{ label: string }[]>`select r.label from records r join object_types o
        on o.id=r.object_type_id where r.workspace_id=${w.workspaceId} and o.name_singular='task'
        order by r.label`
    ).map(({ label }) => label);
  return { w, agent, from, speaker, id, titles, stop };
}

describe('the built-in tools', () => {
  it('are only those the phone names, and a repeated write commits once', async () => {
    const w = await phoneWorld(db);
    const agent = await w.agent({
      ...w.answers({
        tools: ['upsert_record', 'query_records'],
        toolInstructions: 'Save a task only on request.',
      }),
      tools: ['search'],
    });
    const speaker = await required(await w.ring(newPhone())).claim();
    const id = required((await w.jobs(agent.id))[0]).id;
    expect(speaker.session.tools.map(({ name, effect }) => [name, effect])).toEqual([
      ['query_records', 'read'],
      ['upsert_record', 'write'],
    ]);
    expect(speaker.session.instructions).not.toContain('Save a task only on request.');
    expect(speaker.session.backendInstructions).toContain('Save a task only on request.');
    expect(speaker.session.backendInstructions).not.toContain('Speak warmly and briefly.');
    const write = { object: 'task', values: { title: 'Call back' } };
    const answers = await Promise.all([
      speaker.act('upsert_record', write, 'one'),
      speaker.act('upsert_record', write, 'one'),
      speaker.act('upsert_record', write, 'one'),
    ]);
    for (const answer of answers) expect(answer).toMatchObject({ outcome: 'done' });
    expect(answers[1]).toEqual(answers[0]);
    expect(await w.actions(id)).toHaveLength(1);
    // The same key for something else is a mistake of the caller.
    expect(
      (await speaker.tryAct('upsert_record', { ...write, object: 'person' }, 'one')).status,
    ).toBe(409);
    for (const name of ['search', 'whatsapp_send', 'finish', 'no_such_tool'])
      expect(await speaker.act(name, {})).toMatchObject({ outcome: 'refused' });
    await speaker.finish();
    const [event] = await w.callEvents(id);
    expect(event?.actions).toEqual(
      expect.arrayContaining([
        { actionId: expect.any(String), tool: 'upsert_record', status: 'done' },
      ]),
    );
    expect((await speaker.tryAct('upsert_record', write)).status).toBe(401);
    // They are not the next run's to go on with, and it was no run of the assignment.
    const next = await w.run(id, [finish()]);
    expect(next.load).toMatchObject({ nextNumber: 1 });
    expect(next.turns[0]?.context).toContain('Your voice did: upsert_record');
    expect((await w.agents.getAssignment(w.caller, id)).limits.runsUsed).toBe(1);
  });

  it('stop at a pause, and go on with the version of the call after a new one', async () => {
    const w = await phoneWorld(db);
    const agent = await w.agent(w.answers({ tools: ['upsert_record'] }));
    const speaker = await required(await w.ring(newPhone())).claim();
    const write = (title: string) =>
      speaker.act('upsert_record', { object: 'task', values: { title } });
    await w.agents.saveVersion(w.caller, agent.id, {
      definition: w.definition(w.answers({ tools: [] })),
    });
    expect(await write('Under the old version')).toMatchObject({ outcome: 'done' });
    const saved = { object: 'task', values: { title: 'Saved' } };
    const before = await speaker.act('upsert_record', saved, 'saved');
    await w.agents.setState(w.caller, agent.id, { state: 'paused' });
    expect(await write('Paused')).toMatchObject({ outcome: 'refused' });
    // What was done before is still told as done.
    expect(await speaker.act('upsert_record', saved, 'saved')).toEqual(before);
    await w.agents.setState(w.caller, agent.id, { state: 'on' });
    expect(await write('Back on')).toMatchObject({ outcome: 'done' });
  });

  it('are refused when the definition names what a call cannot do', async () => {
    const w = await phoneWorld(db);
    for (const name of ['email_send', 'phone_call', 'finish', 'missing_tool'])
      await expect(w.agent(w.answers({ tools: [name] }))).rejects.toMatchObject({
        code: 'invalid_input',
      });
    await expect(w.agent(w.answers({ voice: 'nobody' }))).rejects.toMatchObject({
      code: 'voice_unavailable',
    });
    await expect(
      w.agent(w.answers({ numberId: '01a2c0db-7263-763d-bd19-d590ec63b7d2' })),
    ).rejects.toMatchObject({ code: 'channel_unavailable' });
  });
});

describe('a function', () => {
  it('that is quick answers in the call', async () => {
    const { w, id, speaker, titles } = await onTheLine(
      tool('book', `${task('Booked')} return { booked: true };`),
      ['book'],
    );
    const ans = await speaker.act('book', {});
    expect(ans).toEqual({ outcome: 'done', output: { booked: true } });
    await speaker.finish();
    expect(await titles()).toEqual(['Booked']);
    const next = await w.run(id, [finish()]);
    expect(next.turns[0]?.context).toContain('Your voice did: book');
    expect(w.errors).toEqual([]);
  }, 60_000);

  it('reads who is calling, and every record with their number', async () => {
    const { w, from, speaker } = await onTheLine(
      tool('who', 'return { contacts: ctx.assignment.contacts };'),
      ['who'],
    );
    const records: unknown[] = [];
    const who = () => speaker.act('who', {});
    const expected = () => ({
      outcome: 'done',
      output: { contacts: [{ channel: 'phone', number: from, records, total: records.length }] },
    });
    expect(await who()).toEqual(expected());
    // Two who share the number, saved since the call began.
    for (const label of ['Rina Double', 'Tal Double'])
      records.push({ id: await w.person(from, label), object: 'person', label });
    expect(await who()).toEqual(expected());
  }, 60_000);

  it('cannot take the name of the tool that hangs up on a mailbox', async () => {
    await expect(onTheLine(tool('voicemail', 'return 1;'), ['voicemail'])).rejects.toMatchObject({
      code: 'invalid_input',
      message: expect.stringContaining('hangs up on a mailbox'),
    });
  });

  it('that is slow is told as unknown, and its result is an event', async () => {
    const { w, id, speaker, titles } = await onTheLine(
      tool('book', `${PAUSE} ${task('Booked')} return { booked: true };`),
      ['book'],
      { lineWait: 300 },
    );
    expect(await speaker.act('book', {}, 'slow')).toMatchObject({ outcome: 'unknown' });
    expect(await w.actions(id)).toMatchObject([{ kind: 'function', status: 'pending' }]);
    await w.waitFor(async () => expect((await w.actions(id))[0]).toMatchObject({ status: 'done' }));
    expect(await speaker.act('book', {}, 'slow')).toMatchObject({ outcome: 'done' });
    await speaker.finish();
    expect(await titles()).toEqual(['Booked']);
    expect((await w.inbox(id)).map(({ kind }) => kind)).toContain('resolved');
    expect(w.errors).toEqual([]);
  }, 60_000);

  it('that did a part before a pause is told as unknown, also when asked again', async () => {
    const { w, agent, speaker, titles } = await onTheLine(
      tool('book', `${task('Booked')} ${PAUSE} ${task('Confirmed')}`),
      ['book'],
    );
    const asked = speaker.act('book', {}, 'one');
    await expect.poll(titles).toEqual(['Booked']);
    await w.agents.setState(w.caller, agent.id, { state: 'paused' });
    expect(await asked).toMatchObject({ outcome: 'unknown' });
    expect(await speaker.act('book', {}, 'one')).toMatchObject({ outcome: 'unknown' });
    expect(await titles()).toEqual(['Booked']);
    expect(await speaker.act('book', {}, 'two')).toMatchObject({ outcome: 'refused' });
  });

  it('that outlasts the call is continued once, with its saved steps', async () => {
    const { w, id, speaker, titles } = await onTheLine(
      tool('book', `${task('One')} ${PAUSE} ${task('Two')} return { booked: true };`),
      ['book'],
      { lineWait: 300 },
    );
    expect(await speaker.act('book', {})).toMatchObject({ outcome: 'unknown' });
    await w.waitFor(async () => expect(await titles()).toEqual(['One']));
    await speaker.finish();
    const next = await w.run(id, [
      (turn) => {
        expect(turn.context).toContain('book');
        return finish();
      },
    ]);
    expect(next.ended.state).toBe('done');
    expect(await titles()).toEqual(['One', 'Two']);
    const actions = await w.actions(id);
    expect(actions.filter(({ kind }) => kind === 'function')).toMatchObject([{ status: 'done' }]);
    expect(actions.filter(({ step }) => step === 'One')).toHaveLength(1);
  }, 60_000);

  it('leaves the call as it is when the sandbox fails', async () => {
    const { w, id, speaker, titles, stop } = await onTheLine(
      tool('book', `${task('One')} return { booked: true };`),
      ['book', 'upsert_record'],
      { lineWait: 1500, broken: true },
    );
    expect(await speaker.act('book', {})).toMatchObject({ outcome: 'unknown' });
    // The person still talks: no run starts, and the voice's other tools work.
    expect(await w.onCall(id)).toBe(true);
    expect(await w.claim(id)).toBeUndefined();
    expect(
      await speaker.act('upsert_record', { object: 'task', values: { title: 'Zero' } }),
    ).toMatchObject({ outcome: 'done' });
    await stop();
    w.work();
    await speaker.finish();
    const next = await w.run(id, [finish()]);
    expect(next.turns[0]?.context).toContain('Tuesday works');
    expect(next.ended.state).toBe('done');
    expect(await titles()).toEqual(['One', 'Zero']);
  }, 60_000);

  it('cannot send while the person is on the line', async () => {
    const w = await phoneWorld(db, (world) => codeWorld(db, world));
    const from = newPhone();
    const agent = await w.codeAgent(
      `export const tools = {${tool('write', `return ctx.whatsapp_send('send', { to: '${from}', text: 'Hi' });`)}\n};`,
      {
        ...w.answers({ tools: ['write'] }),
        tools: ['whatsapp_send'],
        channels: {
          ...w.answers({ tools: ['write'] }).channels,
          whatsapp: { numberId: w.line.id },
        },
      },
    );
    w.work();
    await w.write(from, 'Hello');
    const speaker = await required(await w.ring(from)).claim();
    const answer = await speaker.act('write', {});
    expect(answer.outcome).toBe('refused');
    const [job] = await w.jobs(agent.id);
    expect((await w.actions(required(job).id)).find(({ step }) => step === 'send')).toMatchObject({
      status: 'failed',
      error_code: 'call_in_progress',
    });
    expect(w.twilio.accepted).toEqual([]);
  }, 60_000);

  it('of a run that is going on keeps to that run, and the voice to its own', async () => {
    const { w, id, from, speaker, titles } = await onTheLine(
      tool('slow', `${task('Run')} ${PAUSE} return { by: 'run' };`) +
        tool('quick', `${task('Voice')} return { by: 'voice' };`),
      ['quick', 'slow'],
    );
    await speaker.finish();
    const session = required(await w.claim(id));
    await session.open();
    const answering = session.answer(call('slow', {}));
    await w.waitFor(async () => expect(await titles()).toEqual(['Run']));
    const again = await required(await w.ring(from)).claim();
    expect(await again.act('quick', {})).toMatchObject({
      outcome: 'done',
      output: { by: 'voice' },
    });
    await answering;
    expect(result(required(session.turns.at(-1)))).toMatchObject({ by: 'run' });
    expect(session.turns.at(-1)?.events).toContain('[live call]');
    expect(
      await session.answer(call('wait', { for: 'call', note: 'They are on the phone.' })),
    ).toMatchObject({ state: 'waiting' });
    await again.finish();
    const next = await w.run(id, [finish()]);
    // What the voice decided is told as the call's, never replayed as the run's own.
    expect(next.turns[0]?.context).not.toContain('What you already did in this run');
    expect(await titles()).toEqual(['Run', 'Voice']);
  }, 60_000);

  it('that a call left half done is carried on before a run that was going on may end', async () => {
    const { w, id, from, speaker, titles } = await onTheLine(
      tool('book', `${task('One')} ${PAUSE} ${task('Two')} return { booked: true };`),
      ['book'],
      { lineWait: 300 },
    );
    await speaker.finish();
    const session = required(await w.claim(id));
    await session.open();
    const again = await required(await w.ring(from)).claim();
    expect(await again.act('book', {})).toMatchObject({ outcome: 'unknown' });
    await w.waitFor(async () => expect(await titles()).toEqual(['One']));
    await again.finish();
    // The run reads of the call, and has nothing more to do itself.
    let ended = await session.answer(finish());
    expect(ended).toBeUndefined();
    ended = await session.answer(finish());
    if (!ended) {
      // It was refused while the function could go on, and then told how that ended.
      expect(session.turns.at(-1)?.events).toContain('book');
      ended = await session.answer(finish());
    }
    expect(ended).toMatchObject({ state: 'done' });
    expect(await titles()).toEqual(['One', 'Two']);
  }, 60_000);

  it('holds the assignment until it is known when its worker is lost', async () => {
    const { w, id, speaker } = await onTheLine(
      tool('book', `${task('One')} return { booked: true };`),
      ['book'],
      { lineWait: 300 },
    );
    await speaker.act('book', {});
    await w.lapse(speaker.id);
    await w.sweep();
    expect(await w.callEvents(id)).toMatchObject([{ outcome: 'failed', reason: 'stream_lost' }]);
    await w.run(id, [finish()]);
    expect((await w.job(id)).state).toBe('done');
  }, 60_000);
});

describe('a routine', () => {
  it('does not take the run that is left to read a call', async () => {
    const w = await phoneWorld(db, (world) => codeWorld(db, world));
    const agent = await w.codeAgent(
      `export const routines = {
        async tidy(_event: RoutineEvent, ctx: Ctx) { ${task('Tidied')} },
      };`,
      { ...w.calling(), limits: { ...w.definition().limits, runs: 1 } },
    );
    w.work();
    const id = await w.start(agent.id);
    await w.run(id, [callTo(newPhone())]);
    const speaker = await w.pickUp().claim();
    // Somebody edits the record while the agent talks, so the routine is asked for first.
    await inWorkspace(w.sql, w.workspaceId, (tx) =>
      routeJobDelivery(tx, w.workspaceId, {
        planId: agent.id,
        sourceKind: 'record_event',
        sourceScope: id,
        sourceId: 'a change',
        kind: 'event',
        payload: { trigger: { name: 'changes' }, routine: 'tidy', at: new Date().toISOString() },
        jobIds: [id],
      }),
    );
    await speaker.finish();
    const next = await w.run(id, [finish()]);
    expect(next.turns[0]?.context).toContain('Tuesday works');
  }, 60_000);

  it('that ends during a call waits for it', async () => {
    const w = await phoneWorld(db, (world) => codeWorld(db, world));
    const from = newPhone();
    const agent = await w.codeAgent(
      `export const routines = {
        async tidy(_event: RoutineEvent, ctx: Ctx) { ${PAUSE} ${task('Tidied')} },
      };`,
      w.answers(),
    );
    w.work();
    await (await required(await w.ring(from)).claim()).finish();
    const id = required((await w.jobs(agent.id))[0]).id;
    await w.run(id, [call('wait', { for: 'reply', note: 'Waiting.' })]);
    await inWorkspace(w.sql, w.workspaceId, (tx) =>
      routeJobDelivery(tx, w.workspaceId, {
        planId: agent.id,
        sourceKind: 'record_event',
        sourceScope: id,
        sourceId: 'a change',
        kind: 'event',
        payload: { trigger: { name: 'changes' }, routine: 'tidy', at: new Date().toISOString() },
        jobIds: [id],
      }),
    );
    let ringing: ReturnType<typeof w.ring> | undefined;
    w.hooks.before = (step) => {
      if (step.step === 'pause') ringing = w.ring(from);
      return ringing;
    };
    const session = required(await w.claim(id));
    expect(await session.open()).toMatchObject({ state: 'waiting' });
    const speaker = await required(required(await ringing)).claim();
    expect((await w.job(id)).state).toBe('waiting');
    await speaker.finish();
    const next = await w.run(id, [finish()]);
    expect(next.turns[0]?.context).toContain('Tuesday works');
  }, 60_000);
});
