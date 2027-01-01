import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { recordingOptions } from '../../src/api/app.js';
import { inWorkspace, type Tx } from '../../src/db/tx.js';
import { routeJobDelivery } from '../../src/job-runtime/delivery.js';
import { storeLateTranscript } from '../../src/recordings/log.js';
import type { RecordingRow } from '../../src/recordings/types.js';
import { readRecord } from '../../src/records/service.js';
import { lockPhoneBudget } from '../../src/voice-agent-runtime/phone-lock.js';
import { RecordingMaintenance } from '../../src/worker/recordings.js';
import { callTo, phoneWorld } from '../helpers/agent-calls.js';
import { newCallSid, newPhone } from '../helpers/agent-whatsapp.js';
import { call, expectError, finish, required, result } from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';
import { sha256, startByteService } from '../helpers/recordings.js';

/** 24 kHz stereo, as the voice runtime keeps a call. */
function wavHeader(length: number) {
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(length + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(24_000, 24);
  header.writeUInt32LE(96_000, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(length, 40);
  return header;
}

/** An agent's phone calls, out and in (agents-rebuild-step-3 §6.1 to §6.3, §6.5). */
const db = useTestDatabase();
const waits = call('wait', { for: 'reply', note: 'Waiting for them.' });
const onCall = call('wait', { for: 'call', note: 'They are on the phone.' });
const rests = [
  call('wakeup_set', { inMinutes: 60, reason: 'Look again.' }),
  call('wait', { for: 'wakeup', note: 'Resting.' }),
];
type World = Awaited<ReturnType<typeof phoneWorld>>;
/** An assignment that owns this person's address, after a call that ended. */
async function owned(w: World, options: Parameters<World['dialed']>[0] = {}) {
  const placed = await w.dialed(options);
  await (await w.pickUp().claim()).finish();
  return placed;
}

describe('a call an agent places', () => {
  it('ends the run, rings, and wakes the assignment with what was said', async () => {
    const w = await phoneWorld(db);
    const { id, to, ended } = await w.dialed();
    expect(ended).toMatchObject({ state: 'waiting' });
    expect(w.twilio.placed).toEqual([
      expect.objectContaining({ from: w.line.number, to, maxSeconds: 600 }),
    ]);
    expect(await w.actions(id)).toMatchObject([{ kind: 'call', status: 'done' }]);
    expect((await w.job(id)).send_count).toBe(1);
    // Nothing runs while it lasts.
    expect(await w.claim(id)).toBeUndefined();

    const speaker = await w.pickUp().claim();
    expect(speaker.session.opening).toMatchObject({ greeting: 'Hi, it is the clinic.' });
    expect(speaker.session.instructions).toContain('Offer Tuesday at ten.');
    expect(speaker.session.instructions).toContain('Speak warmly and briefly.');
    // Only what ends a call that a mailbox answered.
    expect(speaker.session.tools.map(({ name }) => name)).toEqual(['voicemail']);
    const { outcome, eventId } = await speaker.finish();
    expect(outcome).toBe('answered');
    expect(await w.onCall(id)).toBe(false);
    const [event] = await w.callEvents(id);
    expect(event).toMatchObject({
      callId: speaker.id,
      direction: 'outbound',
      from: w.line.number,
      to,
      outcome: 'answered',
      reason: null,
      summary: 'They spoke.',
      truncated: false,
      eventId,
    });
    expect(eventId).toEqual(expect.any(String));
    // The same finish again is the same answer.
    expect(await speaker.finish()).toEqual({ outcome, eventId });
    expect(await w.callEvents(id)).toHaveLength(1);

    const next = await w.run(id, [finish()]);
    expect(next.turns[0]?.context).toContain('They: Hello. Tuesday works.');
    expect(next.turns[0]?.context).toContain(`Your call to ${to}: answered`);
    const logged = await w.owner`select b.body,r.label from event_bodies b
      join records r on r.id=b.event_id where b.event_id=${required(eventId)}`;
    expect(logged[0]?.body).toContain('Tuesday works');
    // Not a voice agent's conversation, which the page would offer to edit.
    const shown = (await readRecord(w.sql, w.caller, required(eventId))).event;
    expect(shown).toMatchObject({ channel: 'phone-agent', content: true });
    expect(shown).not.toHaveProperty('conversation');
  });

  it.each([
    ['busy', 'busy'],
    ['no-answer', 'no_answer'],
    ['failed', 'failed'],
    ['canceled', 'canceled'],
  ])('tells of a call that ended as %s', async (status, outcome) => {
    const w = await phoneWorld(db);
    const { id } = await w.dialed();
    expect((await w.reportCall(status)).status).toBe(204);
    expect((await w.reportCall(status)).status).toBe(204);
    expect(await w.callEvents(id)).toMatchObject([{ outcome, transcript: [] }]);
    const next = await w.run(id, rests);
    expect(next.turns[0]?.context).toContain('Nothing was said.');
  });

  it('hangs up on a mailbox and keeps nothing of it', async () => {
    const w = await phoneWorld(db);
    const { id } = await w.dialed({ definition: w.calling({ tools: ['upsert_record'] }) });
    const speaker = await w.pickUp().claim();
    expect((await w.detect('machine_start')).status).toBe(204);
    // The stream may go on for a moment, but nothing is done on it any more.
    expect(
      await speaker.act('upsert_record', { object: 'task', values: { title: 'Heard a beep' } }),
    ).toMatchObject({ outcome: 'refused' });
    expect(await w.actions(id)).toHaveLength(1);
    expect(w.twilio.ended).toEqual([w.twilio.placed[0]?.sid]);
    expect((await speaker.finish()).outcome).toBe('voicemail');
    expect(await w.callEvents(id)).toMatchObject([
      { outcome: 'voicemail', transcript: [], summary: null },
    ]);
  });

  it('is refused by Twilio, and the model is told in the same run', async () => {
    const w = await phoneWorld(db);
    const to = newPhone();
    const id = await w.start((await w.agent(w.calling())).id);
    w.twilio.mode = 'refuse';
    await w.run(id, [
      callTo(to),
      (turn) => {
        expectError(turn, 'twilio_21211');
        return finish();
      },
    ]);
    expect(await w.phoneCalls(id)).toEqual([]);
    expect(await w.callEvents(id)).toEqual([]);
    expect(await w.onCall(id)).toBe(false);
  });

  it.each(['refuse', 'accept'] as const)(
    'is asked for twice while Twilio decides to %s it',
    async (mode) => {
      const w = await phoneWorld(db);
      const id = await w.start((await w.agent(w.calling())).id);
      const session = required(await w.claim(id));
      await session.open();
      const saved = await session.save(callTo(newPhone()));
      if (saved.ended) throw new Error('not saved');
      const { actionId } = required(saved.calls[0]);
      let answer = () => {};
      const asked = new Promise<void>((resolve) => {
        w.twilio.gate = () => {
          resolve();
          return new Promise<void>((go) => {
            answer = go;
          });
        };
      });
      w.twilio.mode = mode;
      const first = w.runtime.carry(session.lease, actionId);
      await asked;
      const again = w.runtime.carry(session.lease, actionId);
      // Long enough for the second to have looked at it.
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect((await w.job(id)).state).toBe('running');
      answer();
      const both = await Promise.allSettled([first, again]);
      expect(w.twilio.requests).toBe(1);
      if (mode === 'accept') {
        // One settles the run. The other hears that, or that the run is over.
        expect(both.some((one) => one.status === 'fulfilled' && one.value.ended)).toBe(true);
        for (const one of both)
          if (one.status === 'rejected') expect(one.reason).toMatchObject({ code: 'stale_lease' });
        expect((await w.job(id)).state).toBe('waiting');
        return;
      }
      // Both are told, and the run goes on to the model.
      for (const one of both)
        expect(one.status === 'fulfilled' && one.value).toMatchObject({
          output: { error: { code: 'twilio_21211' } },
        });
      expect((await w.job(id)).state).toBe('running');
    },
  );

  it('is proved by its stream when the answer of Twilio was lost', async () => {
    const w = await phoneWorld(db);
    w.twilio.mode = 'lose';
    const { id, ended } = await w.dialed();
    expect(ended).toMatchObject({ state: 'waiting' });
    expect(await w.actions(id)).toMatchObject([
      { status: 'unknown', error_code: 'dispatch_unconfirmed' },
    ]);
    const speaker = await w.pickUp().claim();
    // Nobody can say meanwhile that it did not happen.
    expect(await w.actions(id)).toMatchObject([{ status: 'done' }]);
    await speaker.finish();
    expect(await w.actions(id)).toMatchObject([{ status: 'done' }]);
    expect(await w.callEvents(id)).toMatchObject([{ outcome: 'answered', reason: null }]);
    expect((await w.inbox(id)).map(({ kind }) => kind)).toEqual(['start', 'call']);
  });

  it('stays unknown when nothing proves it, and is never placed again', async () => {
    const w = await phoneWorld(db);
    w.twilio.mode = 'lose';
    const { id } = await w.dialed();
    const [placed] = await w.phoneCalls(id);
    await w.expire(required(placed).id);
    expect(await w.callEvents(id)).toEqual([]);
    await w.lapse(required(placed).id);
    await w.sweep();
    await w.sweep();
    expect(await w.callEvents(id)).toMatchObject([
      { outcome: 'failed', reason: 'dispatch_unconfirmed' },
    ]);
    expect(await w.actions(id)).toMatchObject([{ status: 'unknown' }]);
    const next = await w.run(id, rests);
    expect(next.turns[0]?.context).toContain('It is not known whether their phone rang.');
    expect(w.twilio.requests).toBe(1);
  });

  it('can end before Twilio answers the dial', async () => {
    const w = await phoneWorld(db);
    w.twilio.beforeCall = () => w.reportCall('busy');
    const { id } = await w.dialed();
    expect(await w.callEvents(id)).toMatchObject([{ outcome: 'busy' }]);
    expect(await w.actions(id)).toMatchObject([{ status: 'done' }]);
    // The event is due for the next run, whichever ended first.
    await w.run(id, [finish()]);
    expect((await w.inbox(id)).every(({ consumed }) => consumed)).toBe(true);
  });

  it('is settled by its evidence when the worker that dialed died', async () => {
    const w = await phoneWorld(db);
    const id = await w.start((await w.agent(w.calling())).id);
    const session = required(await w.claim(id));
    await session.open();
    const saved = await session.save(callTo(newPhone()));
    if (saved.ended) throw new Error('not saved');
    // Twilio placed it, and the worker never heard so.
    let died!: () => void;
    const dead = new Promise<void>((resolve) => {
      died = resolve;
    });
    w.twilio.beforeCall = async () => {
      died();
      await new Promise(() => {});
    };
    void w.runtime.carry(session.lease, required(saved.calls[0]).actionId).catch(() => {});
    await dead;
    await w.owner`update job_runs set lease_until=clock_timestamp()-interval '1 second',
      effects_until=clock_timestamp()-interval '1 second' where id=${session.lease.runId}`;
    expect(await w.claim(id)).toBeUndefined();
    await (await w.pickUp().claim()).finish();
    expect(await w.actions(id)).toMatchObject([{ status: 'done' }]);
    // The run that dialed is taken up only to end as the wait it was. The next one reads the call.
    expect(await required(await w.claim(id)).open()).toBeDefined();
    const next = await w.run(id, [finish()]);
    expect(next.turns[0]?.context).toContain('Tuesday works');
    expect(w.twilio.requests).toBe(1);
  });

  it('has to be alone in its answer, and to be a number', async () => {
    const w = await phoneWorld(db);
    const id = await w.start((await w.agent(w.calling())).id);
    await w.run(id, [
      { calls: [...callTo(newPhone()).calls, ...callTo(newPhone()).calls] },
      callTo('not a number'),
      (turn) => {
        expect(result(turn).error).toBeDefined();
        return finish();
      },
    ]);
    expect(w.twilio.requests).toBe(0);
  });

  it('ends once, whoever says so first', async () => {
    const w = await phoneWorld(db);
    const { id } = await w.dialed();
    const speaker = await w.pickUp().claim();
    await w.owner`update customer_conversations set deadline=now()-interval '61 seconds'
      where id=${speaker.id}`;
    const answers = await Promise.allSettled([
      w.sweep(),
      w.reportCall('completed'),
      speaker.tryFinish(),
      w.expire(speaker.id),
      w.reportCall('completed'),
    ]);
    expect(answers.every(({ status }) => status === 'fulfilled')).toBe(true);
    expect(await w.callEvents(id)).toHaveLength(1);
    expect(await w.onCall(id)).toBe(false);
  });

  it('does not end on a status callback while its transcript is on its way', async () => {
    const w = await phoneWorld(db);
    const { id } = await w.dialed();
    const speaker = await w.pickUp().claim();
    await w.reportCall('completed');
    expect(await w.callEvents(id)).toEqual([]);
    expect((await speaker.finish()).outcome).toBe('answered');
    expect(await w.callEvents(id)).toMatchObject([{ outcome: 'answered' }]);
  });

  it('ends as failed a minute after the time limit of a lost stream', async () => {
    const w = await phoneWorld(db);
    const { id } = await w.dialed();
    const speaker = await w.pickUp().claim();
    await w.lapse(speaker.id);
    await w.sweep();
    expect(await w.callEvents(id)).toMatchObject([{ outcome: 'failed', reason: 'stream_lost' }]);
    expect((await speaker.tryFinish()).status).toBe(401);
  });

  it('is hung up when the assignment is stopped', async () => {
    const w = await phoneWorld(db);
    const { id } = await w.dialed();
    const speaker = w.pickUp();
    await w.agents.stop(w.caller, id);
    expect(w.twilio.ended).toEqual([w.twilio.placed[0]?.sid]);
    expect((await speaker.tryClaim()).status).toBe(401);
    await w.reportCall('completed');
    expect(await w.onCall(id)).toBe(false);
    expect(await w.phoneCalls(id)).toMatchObject([{ status: 'ended', outcome: 'canceled' }]);
  });
});

describe('a call that comes in', () => {
  it('starts an assignment, which hears of it once it is over', async () => {
    const w = await phoneWorld(db);
    const agent = await w.agent(w.answers());
    const from = newPhone();
    const sid = newCallSid();
    const speaker = required(await w.ring(from, { sid }));
    // Twilio asks again and gets the same call.
    expect(await w.ring(from, { sid })).toMatchObject({
      id: speaker.id,
      admission: speaker.admission,
    });
    const [job] = await w.jobs(agent.id);
    const id = required(job).id;
    expect(await w.claim(id)).toBeUndefined();
    await speaker.claim();
    expect(speaker.session.opening).toMatchObject({ greeting: 'Hello, this is the clinic.' });
    await speaker.finish();
    expect((await w.inbox(id)).map(({ kind }) => kind)).toEqual(['start', 'call']);
    expect(await w.callEvents(id)).toMatchObject([
      { direction: 'inbound', from, to: w.line.number, outcome: 'answered', actionId: null },
    ]);
    const next = await w.run(id, [waits]);
    expect(next.turns[0]?.context).toContain(`A phone call from ${from}`);
    // They call again, and it is the same assignment.
    await required(await w.ring(from)).claim();
    expect(await w.jobs(agent.id)).toHaveLength(1);
    expect(await w.onCall(id)).toBe(true);
  });

  it('is told where things stand when the person has a live assignment', async () => {
    const w = await phoneWorld(db);
    const to = newPhone();
    await w.person(to, 'Dana Levi');
    const { id } = await owned(w, { to });
    await w.run(id, [
      call('call_brief_update', { text: 'Dana wants Tuesday. Confirm ten in the morning.' }),
      call('wakeup_set', { inMinutes: 60, reason: 'Look again.' }),
      call('ask', { question: 'Is Tuesday at ten free?', options: ['Yes', 'No'] }),
    ]);
    const { agentId: planId, openItems } = await w.agents.getAssignment(w.caller, id);
    await w.agents.answer(w.caller, id, required(openItems.questions[0]).id, { option: 'Yes' });
    for (const [body, isMember] of [
      ['Offer Thursday.', true],
      ['Offer Saturday.', false],
    ] as const) {
      await inWorkspace(w.sql, w.workspaceId, (tx) =>
        routeJobDelivery(tx, w.workspaceId, {
          planId,
          sourceKind: 'whatsapp_message',
          sourceScope: 'sample',
          sourceId: body,
          kind: 'message',
          payload: {
            channel: 'whatsapp',
            text: body,
            ...(isMember ? { teammate: { id: w.ada.id, name: 'Team' } } : {}),
          },
          jobIds: [id],
        }),
      );
    }
    await w.owner`update jobs set conversation_summary=${w.owner.json({
      text: 'Only morning appointments.',
      count: 3,
      digest: 'a'.repeat(64),
      through: new Date().toISOString(),
    })} where id=${id}`;
    const speaker = await required(await w.ring(to)).claim();
    expect(speaker.session.instructions).toContain('Offer Thursday.');
    expect(speaker.session.instructions).not.toContain('Offer Saturday.');
    expect(speaker.session.instructions).toContain('Only morning appointments.');
    expect(speaker.session.instructions).toContain('Confirm ten in the morning.');
    expect(speaker.session.instructions).toContain('Is Tuesday at ten free?');
    expect(speaker.session.instructions).toMatch(/Yes/);
    // Every time is said in the workspace's own zone, never as UTC to convert.
    expect(speaker.session.instructions).toMatch(/"Look again\.","at":"\w+day \d{4}-\d\d-\d\d /);
    expect(speaker.session.instructions).toContain('Dana');
  });

  it('tells the voice about every record with the number, and is about the only one', async () => {
    const w = await phoneWorld(db);
    const agent = await w.agent(w.answers());
    const [one, two] = [newPhone(), newPhone()];
    const noa = await w.person(one, 'Noa Single');
    const shared = [await w.person(two, 'Rina Double'), await w.person(two, 'Tal Double')];
    const told = async (from?: string) =>
      (await required(await w.ring(from)).claim()).session.instructions;
    const about = async () => required((await w.jobs(agent.id)).at(-1)).focus_record_id;
    expect(await told(one)).toContain('Noa');
    expect(await about()).toBe(noa);
    const both = await told(two);
    for (const id of shared) {
      expect(both).toContain(`"id":"${id}"`);
      expect(both).toContain(`"of":"${id}"`);
    }
    expect(both).toMatch(/Rina.*Tal/s);
    expect(both).toContain('decide from what they say which one it is');
    // Retainer does not choose between them.
    expect(await about()).toBeNull();
    expect(both).not.toContain('otherRecordsWithThisNumber');
    const [many, last] = [newPhone(), newPhone()];
    for (let n = 0; n < 32; n++) await w.person(many, `Many ${n}`);
    await w.person(last, 'Only One');
    expect(await told(many)).toContain('{"otherRecordsWithThisNumber":2}');
    expect(await told(last)).not.toContain('"of":');
    expect(await told(newPhone())).not.toMatch(/Noa|Rina|Tal/);
  });

  it('from a hidden number starts an assignment that cannot call back', async () => {
    const w = await phoneWorld(db);
    const agent = await w.agent(w.answers());
    const speaker = await required(await w.ring('anonymous')).claim();
    await speaker.finish();
    const [job] = await w.jobs(agent.id);
    const id = required(job).id;
    expect(await w.callEvents(id)).toMatchObject([{ from: null, outcome: 'answered' }]);
    expect((await w.agents.getAssignment(w.caller, id)).addresses).toEqual([]);
  });

  it('answers even when what is known of the person cannot be read in time', async () => {
    const w = await phoneWorld(db);
    const to = newPhone();
    const { id } = await owned(w, { to });
    await w.run(id, [call('call_brief_update', { text: 'Where things stand.' }), waits]);
    const speaker = required(await w.ring(to));
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const lock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holding = w.owner.begin(async (tx) => {
      await tx`lock table job_questions in access exclusive mode`;
      locked();
      await held;
    });
    await lock;
    try {
      await speaker.claim();
      expect(speaker.session.opening).toMatchObject({ greeting: 'Hello, this is the clinic.' });
    } finally {
      release();
      await holding;
    }
  });

  it('hears unavailable with nobody to answer, and is kept as missed', async () => {
    const w = await phoneWorld(db);
    await w.agent(w.calling());
    const from = newPhone();
    expect(await w.ring(from)).toBeNull();
    const calls = await w.owner`select status,outcome,job_id,event_id from customer_conversations
      where caller_number=${from}`;
    expect(calls).toMatchObject([
      { status: 'ended', outcome: 'missed', job_id: null, event_id: expect.any(String) },
    ]);
  });

  it('hears unavailable while the owner is on the line, which is told of it after', async () => {
    const w = await phoneWorld(db);
    const { id, to } = await w.dialed();
    const speaker = await w.pickUp().claim();
    expect(await w.ring(to)).toBeNull();
    await speaker.finish();
    expect(await w.callEvents(id)).toMatchObject([
      { direction: 'inbound', outcome: 'missed' },
      { direction: 'outbound', outcome: 'answered' },
    ]);
  });

  it('waits for a paused agent, as the call of its owner or as a start', async () => {
    const w = await phoneWorld(db);
    const agent = await w.agent(w.answers());
    const known = newPhone();
    await (await required(await w.ring(known)).claim()).finish();
    const [first] = await w.jobs(agent.id);
    await w.run(required(first).id, [waits]);
    await w.agents.setState(w.caller, agent.id, { state: 'paused' });
    expect(await w.ring(known)).toBeNull();
    const stranger = newPhone();
    expect(await w.ring(stranger)).toBeNull();
    const jobs = await w.jobs(agent.id);
    expect(jobs).toHaveLength(2);
    for (const { id } of jobs) {
      expect((await w.callEvents(id)).at(-1)).toMatchObject({ outcome: 'missed' });
      expect(await w.claim(id)).toBeUndefined();
    }
    await w.agents.setState(w.caller, agent.id, { state: 'on' });
    for (const { id } of jobs) await w.run(id, [waits]);
  });

  it('that nobody picked up ends as missed when its admission does', async () => {
    const w = await phoneWorld(db);
    const agent = await w.agent(w.answers());
    const speaker = required(await w.ring(newPhone()));
    await w.lapse(speaker.id);
    await w.sweep();
    const id = required((await w.jobs(agent.id))[0]).id;
    expect(await w.callEvents(id)).toMatchObject([{ outcome: 'missed' }]);
    expect((await speaker.tryClaim()).status).toBe(401);
  });

  it('is refused to a forged webhook, a wrong secret and another call', async () => {
    const w = await phoneWorld(db);
    await w.agent(w.answers());
    const forged = await w.post(
      '/agents/hooks/twilio/call',
      { CallSid: newCallSid(), Direction: 'inbound', To: w.line.number, From: newPhone() },
      'another token',
    );
    expect(forged.status).toBe(403);
    const speaker = required(await w.ring(newPhone()));
    const other = required(await w.ring(newPhone()));
    const claim = (body: object, token: string) =>
      w.app.request(`/v1/voice-agents/runtime/conversations/${speaker.id}/claim`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await claim({ admission: speaker.admission }, 'wrong')).status).toBe(401);
    // Too long, and in pieces: refused at once, whoever's call it is.
    const long = await w.app.request(
      new Request(`http://localhost/v1/voice-agents/runtime/conversations/${speaker.id}/claim`, {
        method: 'POST',
        headers: { authorization: 'Bearer any', 'content-type': 'application/json' },
        body: new ReadableStream({
          pull: (controller) => controller.enqueue(new TextEncoder().encode('a'.repeat(700))),
        }),
        duplex: 'half',
      } as RequestInit),
    );
    expect(long.status).toBe(413);
    await speaker.claim();
    expect((await speaker.tryClaim()).status).toBe(401);
    other.token = speaker.token;
    expect((await other.tryFinish()).status).toBe(401);
  });

  it('that two people make at once are two assignments, and one person makes twice is one', async () => {
    const w = await phoneWorld(db);
    const agent = await w.agent(w.answers());
    const [a, b] = [newPhone(), newPhone()];
    const rings = await Promise.all([w.ring(a), w.ring(a), w.ring(b)]);
    expect(rings.filter(Boolean)).toHaveLength(2);
    expect(await w.jobs(agent.id)).toHaveLength(2);
  });
});

describe('a call to an assignment that is there already', () => {
  it('acts for the member of the version in use, not of the last run', async () => {
    const w = await phoneWorld(db);
    const definition = w.answers({ tools: ['upsert_record'] });
    const agent = await w.agent(definition);
    const from = newPhone();
    await (await required(await w.ring(from)).claim()).finish();
    const id = required((await w.jobs(agent.id))[0]).id;
    await w.agents.saveVersion(w.callerOf(w.eve), agent.id, {
      definition: w.definition(definition),
    });
    await w.owner`delete from workspace_members where workspace_id=${w.workspaceId}
      and user_id=${w.ada.id}`;
    const speaker = await required(await w.ring(from)).claim();
    expect(await w.jobs(agent.id)).toHaveLength(1);
    expect(
      await speaker.act('upsert_record', { object: 'task', values: { title: 'Call back' } }),
    ).toMatchObject({ outcome: 'done' });
    const [line] = await w.owner<{ member: string }[]>`
      select authority->>'principalUserId' as member from job_runs
      where job_id=${id} and kind='call' order by number desc limit 1`;
    expect(line?.member).toBe(w.eve.id);
    await speaker.finish();
  });

  it('is missed once the member it acts for has left', async () => {
    const w = await phoneWorld(db);
    const agent = await w.agent(w.answers());
    const from = newPhone();
    await (await required(await w.ring(from)).claim()).finish();
    const id = required((await w.jobs(agent.id))[0]).id;
    await w.owner`delete from workspace_members where workspace_id=${w.workspaceId}
      and user_id=${w.ada.id}`;
    expect(await w.ring(from)).toBeNull();
    expect((await w.callEvents(id)).at(-1)).toMatchObject({ outcome: 'missed' });
  });

  it('keeps the address that a refused message had taken', async () => {
    const w = await phoneWorld(db);
    const to = newPhone();
    const { id: templateId } = await w.template();
    const both = { channels: { ...w.channel().channels, phone: w.phone() } };
    const id = await w.start((await w.agent({ ...w.channel(), ...both })).id);
    w.twilio.mode = 'refuse';
    w.twilio.gate = async () => {
      await required(await w.ring(to)).claim();
    };
    await w.run(id, [
      call('whatsapp_template_send', { to, templateId, variables: { 1: 'Dana' } }),
      (turn) => {
        expectError(turn, 'twilio_21211');
        return onCall;
      },
    ]);
    expect(
      await w.owner`select provider from job_threads where job_id=${id}
      and provider_thread_id=${to}`,
    ).toEqual([{ provider: 'phone' }]);
  });

  it('is one of six in an hour, whichever numbers they call', async () => {
    const w = await phoneWorld(db);
    const second = await w.addNumber();
    await w.agent(w.answers());
    await w.agent(w.answers({ numberId: second.id }));
    const from = newPhone();
    for (let made = 0; made < 5; made++)
      await (await required(await w.ring(from)).claim()).finish();
    // Both get as far as the budget before either is counted.
    const rings = await w.owner.begin(async (tx) => {
      await lockPhoneBudget(tx as unknown as Tx);
      const both = Promise.all([w.ring(from), w.ring(from, { to: second.number })]);
      await expect
        .poll(
          async () =>
            (
              await db.owner`select 1 from pg_locks where locktype='advisory' and not granted
                and database=(select oid from pg_database where datname=current_database())`
            ).length,
        )
        .toBe(2);
      return { both };
    });
    expect((await rings.both).filter(Boolean)).toHaveLength(1);
  });
});

describe('the gap between messages', () => {
  it('does not hold back a call back or a message to somebody who just called', async () => {
    const w = await phoneWorld(db);
    const definition = w.answers();
    const agent = await w.agent({ ...definition, sendGapHours: 48 });
    const from = newPhone();
    await w.person(from);
    await (await required(await w.ring(from)).claim()).finish();
    const id = required((await w.jobs(agent.id))[0]).id;
    await w.run(id, [callTo(from)]);
    expect(w.twilio.placed).toHaveLength(1);
    await (await w.pickUp().claim()).finish();
    // They spoke, but this time the agent called them: it waits before the next one.
    await (await required(await w.ring(from)).claim()).finish();
    await w.run(id, [callTo(from)]);
    expect(w.twilio.placed).toHaveLength(2);
  });
});

describe('a call during a run', () => {
  /** An assignment in the middle of a run as its person calls. */
  async function during(changes: Parameters<World['agent']>[0] = {}) {
    const w = await phoneWorld(db);
    const { id, to } = await owned(w, { definition: changes });
    const session = required(await w.claim(id));
    await session.open();
    return { w, id, to, session };
  }

  it('is told to the run, which can only wait for it', async () => {
    const { w, id, to, session } = await during();
    expect(await session.answer(onCall)).toBeUndefined();
    expectError(required(session.turns.at(-1)), 'wait_without_wake');
    const speaker = await required(await w.ring(to)).claim();
    // The next step tells of it, outside the inbox.
    expect(await session.answer(call('notes_update', { text: 'Nearly done.' }))).toBeUndefined();
    expect(session.turns.at(-1)?.events).toContain('[live call]');
    expect(session.turns.at(-1)?.events).toContain(to);
    await w.agents.messageAssignment(w.caller, id, { text: 'Hi', idempotencyKey: randomUUID() });
    expect(await session.answer(finish())).toBeUndefined();
    expect(result(required(session.turns.at(-1))).error).toBeDefined();
    expect(await session.answer(callTo(to))).toBeUndefined();
    expectError(required(session.turns.at(-1)), 'call_in_progress');
    expect(await session.answer(onCall)).toMatchObject({
      state: 'waiting',
    });
    expect((await w.inbox(id)).at(-1)).toMatchObject({ kind: 'note', consumed: false });
    await speaker.finish();
    const next = await w.run(id, [finish()]);
    expect(next.turns[0]?.context).toContain('Tuesday works');
    expect(next.turns[0]?.context).toContain('A note from');
  });

  it('keeps a finish that was already saved from closing the assignment', async () => {
    const { w, id, to, session } = await during();
    const saved = await session.save(finish());
    if (saved.ended) throw new Error('ended early');
    const speaker = await required(await w.ring(to)).claim();
    const carried = await w.runtime.carry(session.lease, required(saved.calls[0]).actionId);
    expect(carried).toMatchObject({ output: { error: { code: 'call_in_progress' } } });
    session.number++;
    expect(await session.answer(onCall)).toMatchObject({ state: 'waiting' });
    await speaker.finish();
    await w.run(id, [finish()]);
    expect((await w.job(id)).state).toBe('done');
  });

  it.each([
    ['a question', { kind: 'ask' as const, question: 'Which day?' }],
    ['a finish', { kind: 'finish' as const, outcome: 'All done.' }],
  ])('that comes in just before the run settles %s keeps it open', async (_name, ending) => {
    const { w, id, to, session } = await during();
    const speaker = await required(await w.ring(to)).claim();
    // Past the look at the ending, which came before the ring.
    await expect(
      w.engine.settle(session.lease, { ending, notes: {}, log: 'Over.', changed: true }),
    ).rejects.toMatchObject({ code: 'call_in_progress' });
    expect(await w.owner`select 1 from job_questions where job_id=${id}`).toHaveLength(0);
    expect(await session.answer(onCall)).toMatchObject({ state: 'waiting' });
    await speaker.finish();
  });

  it('keeps the line open when the last budget answer fails during an incoming call', async () => {
    const { w, id, to, session } = await during({
      limits: { days: 30, runs: 20, sends: 5, modelUsd: 0.005 },
    });
    await w.owner`update job_runs set model_usd=0.006 where id=${session.lease.runId}`;
    expect(await session.answer(call('notes_update', { text: 'Take over' }))).toBeUndefined();
    const speaker = await required(await w.ring(to)).claim();
    expect(await w.engine.fail(session.lease, 'model_failed')).toMatchObject({
      state: 'waiting',
      retrying: false,
    });
    await speaker.finish();
    await w.engine.tick(w.workspaceId);
    expect((await w.run(id, [])).ended.state).toBe('waiting');
    expect((await w.job(id)).state_reason).toBe('model_budget');
  });

  it('puts off the retry of a run that failed', async () => {
    const { w, id, to, session } = await during();
    await w.engine.fail(session.lease, 'agent_failed', 'the model did not answer');
    await w.owner`update job_runs set available_at=now() where id=${session.lease.runId}`;
    const speaker = await required(await w.ring(to)).claim();
    expect(await w.claim(id)).toBeUndefined();
    await speaker.finish();
    const next = await w.run(id, [finish()]);
    expect(next.turns[0]?.context).toContain('Tuesday works');
  });

  it('that its last run placed is read by one more, and by no other after it', async () => {
    const w = await phoneWorld(db);
    const definition = { ...w.calling(), limits: { ...w.definition().limits, runs: 1 } };
    const { id, to } = await w.dialed({ definition });
    await (await w.pickUp().claim()).finish();
    const next = await w.run(id, [callTo(to)]);
    expect(next.turns[0]?.context).toContain('Tuesday works');
    expect(next.turns[0]?.context).toContain('last run');
    await (await w.pickUp().claim()).finish();
    expect(await w.claim(id)).toBeUndefined();
    expect(await w.job(id)).toMatchObject({ state: 'expired' });
  });

  it('that is placed on its last day is read by one more, and by no other after it', async () => {
    const w = await phoneWorld(db);
    const definition = { ...w.calling(), limits: { ...w.definition().limits, runs: 20 } };
    const { id, to } = await w.dialed({ definition });
    await (await w.pickUp().claim()).finish();
    await w.owner`update jobs set expires_at=now()-interval '1 minute' where id=${id}`;
    // Its last run calls again, and so does the one that reads that call.
    for (let last = 1; last <= 2; last++) {
      await w.engine.tick(w.workspaceId);
      const next = await w.run(id, [callTo(to)]);
      expect(next.turns[0]?.context).toContain('last day');
      await w.reportCall('no-answer');
    }
    await w.engine.tick(w.workspaceId);
    expect(await w.claim(id)).toBeUndefined();
    expect(await w.job(id)).toMatchObject({ state: 'expired', state_reason: 'time_limit' });
    expect(w.twilio.requests).toBe(3);
  });

  it('that ends before the last run that placed it does is read by one more', async () => {
    const w = await phoneWorld(db);
    w.twilio.beforeCall = async () => {
      w.twilio.beforeCall = undefined;
      await w.reportCall('busy');
    };
    const definition = { ...w.calling(), limits: { ...w.definition().limits, runs: 1 } };
    const { id } = await w.dialed({ definition });
    const next = await w.run(id, [finish()]);
    expect(next.turns[0]?.context).toContain('busy');
    expect((await w.job(id)).state).toBe('done');
  });

  it.each(['runs', 'days'])(
    'that ends just before its last of the %s settles is read',
    async (last) => {
      const w = await phoneWorld(db);
      const { id, to } = await owned(w, {
        definition: { limits: { ...w.definition().limits, runs: last === 'runs' ? 2 : 5 } },
      });
      if (last === 'days') {
        await w.owner`update jobs set expires_at=now()-interval '1 minute' where id=${id}`;
        await w.engine.tick(w.workspaceId);
      }
      const session = required(await w.claim(id));
      await session.open();
      await (await required(await w.ring(to)).claim()).finish();
      // Past the look at the ending, which came during the call.
      expect(
        await w.engine.settle(session.lease, {
          ending: { kind: 'wait' },
          notes: {},
          log: 'They are on the phone.',
          changed: false,
        }),
      ).toMatchObject({ state: 'running' });
      await w.engine.tick(w.workspaceId);
      const next = await w.run(id, [finish()]);
      expect(next.turns[0]?.context).toContain('Tuesday works');
      expect((await w.job(id)).state).toBe('done');
    },
  );

  it('that comes in during its last run is read by one more', async () => {
    const { w, id, to, session } = await during({
      limits: { days: 30, runs: 2, sends: 5, modelUsd: 5 },
    });
    const speaker = await required(await w.ring(to)).claim();
    expect(await session.answer(onCall)).toMatchObject({ state: 'waiting' });
    await speaker.finish();
    const next = await w.run(id, [finish()]);
    expect(next.turns[0]?.context).toContain('Tuesday works');
    expect((await w.job(id)).state).toBe('done');
  });

  it.each([1, 3])('outlasts a failed last run, at try %i, which then goes on', async (attempt) => {
    const w = await phoneWorld(db);
    const { id, to } = await owned(w);
    await w.owner`update jobs set expires_at=now()-interval '1 minute' where id=${id}`;
    await w.engine.tick(w.workspaceId);
    const session = required(await w.claim(id));
    await session.open();
    const speaker = await required(await w.ring(to)).claim();
    // Its worker died, and the call goes on for longer than the run may be retried.
    await w.owner`update job_runs set attempt=${attempt},lease_until=now()-interval '2 minutes',
      retry_until=now()-interval '1 minute' where id=${session.lease.runId}`;
    await w.engine.tick(w.workspaceId);
    await speaker.finish();
    await w.engine.tick(w.workspaceId);
    const last = await w.run(id, [finish()]);
    expect(last.turns[0]?.context).toContain('Tuesday works');
    expect((await w.job(id)).state).toBe('done');
  });

  it('puts off the last day of the assignment', async () => {
    const w = await phoneWorld(db);
    const { id } = await w.dialed();
    const speaker = await w.pickUp().claim();
    await w.owner`update jobs set expires_at=now()-interval '1 minute' where id=${id}`;
    await w.engine.tick(w.workspaceId);
    expect(await w.claim(id)).toBeUndefined();
    expect((await w.inbox(id)).map(({ kind }) => kind)).not.toContain('expiry');
    await speaker.finish();
    await w.engine.tick(w.workspaceId);
    const last = await w.run(id, [finish()]);
    expect(last.turns[0]?.context).toContain('last day');
    expect(last.turns[0]?.context).toContain('Tuesday works');
  });

  it('that comes in during the last run gives the assignment another', async () => {
    const w = await phoneWorld(db);
    const { id, to } = await owned(w);
    await w.owner`update jobs set expires_at=now()-interval '1 minute' where id=${id}`;
    await w.engine.tick(w.workspaceId);
    const session = required(await w.claim(id));
    await session.open();
    const speaker = await required(await w.ring(to)).claim();
    expect(await session.answer(onCall)).toMatchObject({ state: 'waiting' });
    await speaker.finish();
    await w.engine.tick(w.workspaceId);
    const last = await w.run(id, [finish()]);
    expect(last.turns[0]?.context).toContain('Tuesday works');
    expect((await w.job(id)).state).toBe('done');
  });

  it('holds what an unknown result holds, across the channels', async () => {
    const w = await phoneWorld(db);
    const template = await w.template({ body: 'Hello there', variables: [] });
    const to = newPhone();
    w.twilio.mode = 'lose';
    const { id } = await w.dialed({
      to,
      definition: {
        ...w.calling(),
        tools: ['whatsapp_template_send', 'phone_call'],
        channels: { ...w.calling().channels, whatsapp: { numberId: w.line.id } },
      },
    });
    const [placed] = await w.phoneCalls(id);
    await w.lapse(required(placed).id);
    await w.sweep();
    w.twilio.mode = 'accept';
    await w.run(id, [
      call('whatsapp_template_send', { to, templateId: template.id, variables: {} }),
      (turn) => {
        expectError(turn, 'effect_unresolved');
        return callTo(to);
      },
      (turn) => {
        expectError(turn, 'effect_unresolved');
        return waits;
      },
    ]);
    expect(w.twilio.requests).toBe(1);
  });
});

describe('the recording of a call', () => {
  it('joins the event of the call, for as long as the agent records', async () => {
    const bytes = await startByteService();
    try {
      const w = await phoneWorld(db, undefined, {
        fileStorage: bytes.storage,
        recordings: recordingOptions(),
      });
      await w.owner`insert into recording_settings (workspace_id,enabled) values (${w.workspaceId},true)
        on conflict (workspace_id) do update set enabled=true`;
      const agent = await w.agent(w.answers());
      const speaker = await required(await w.ring(newPhone())).claim();
      expect(speaker.session.recording).toBe(true);
      const audio = Buffer.concat([wavHeader(19_200), Buffer.alloc(19_200)]);
      const part = { index: 0, bytes: audio.length, sha256: sha256(audio) };
      const kept = await speaker.post('recording/parts', part);
      expect(kept.status, await kept.clone().text()).toBe(200);
      const { url, headers } = (await kept.json()) as {
        url: string;
        headers: Record<string, string>;
      };
      const put = await fetch(url, { method: 'PUT', headers, body: Uint8Array.from(audio) });
      expect(put.ok).toBe(true);
      const sealed = await speaker.post('recording/seal', { parts: [part], durationMs: 200 });
      expect(sealed.status, await sealed.clone().text()).toBe(200);
      const { eventId } = await speaker.finish();
      expect(eventId).toEqual(expect.any(String));
      const maintenance = new RecordingMaintenance(
        w.sql,
        db.connect({ role: 'retainer_executor', max: 1 }),
        bytes.storage,
        {
          transcriber: {
            deleteOrphaned: async () => ({ deleted: 0, failed: 0 }),
            deleteDue: async () => ({ deleted: 0, failed: 0 }),
            step: async (workspace, row) => {
              await inWorkspace(w.sql, workspace, async (tx) => {
                const [updated] = await tx<RecordingRow[]>`update recordings set transcript='ready',
                    turns='[{"speaker":"speaker_0","startMs":0,"text":"Hello"}]',
                    due_at=now(),lease_until=null where id=${row.id} returning *`;
                if (updated?.status === 'done')
                  await storeLateTranscript(tx, workspace, updated, true);
              });
            },
          },
        },
      );
      expect((await maintenance.tick()).errors).toBe(0);
      const [recording] = await w.owner`select source,status,event_id from recordings
        where id=${speaker.id}`;
      expect(recording).toMatchObject({ source: 'call', status: 'done', event_id: eventId });
      // A call the agent does not record has no address to send audio to.
      await w.agents.saveVersion(w.caller, agent.id, {
        definition: w.definition(w.answers({ record: false })),
      });
      const silent = await required(await w.ring(newPhone())).claim();
      expect(silent.session.recording).toBeFalsy();
      expect((await silent.post('recording/parts', part)).status).toBe(401);
    } finally {
      await bytes.close();
    }
  });
});

describe('what members and their agents read of calls', () => {
  it('has the standing brief, the live call, the calls of runs and actions, and the number', async () => {
    const w = await phoneWorld(db);
    const { id, to } = await w.dialed();
    const speaker = await w.pickUp().claim();
    const during = await w.agents.getAssignment(w.caller, id);
    expect(during.liveCall).toMatchObject({
      id: speaker.id,
      direction: 'outbound',
      person: to,
      state: 'open',
      outcome: null,
    });
    expect(during.addresses).toMatchObject([{ channel: 'phone', person: to }]);
    const { eventId } = await speaker.finish();
    await w.run(id, [call('call_brief_update', { text: 'They want Tuesday.' }), waits]);
    const after = await w.agents.getAssignment(w.caller, id);
    expect(after).toMatchObject({ liveCall: null, callBrief: 'They want Tuesday.' });
    const { items: runs } = await w.agents.runs(w.caller, id);
    expect(runs.map(({ kind }) => kind)).toEqual(['run', 'call', 'run']);
    expect(runs[1]?.call).toMatchObject({ id: speaker.id, outcome: 'answered', eventId });
    const { items: actions } = await w.agents.actions(w.caller, id);
    expect(actions.find(({ tool }) => tool === 'phone_call')?.call).toMatchObject({
      id: speaker.id,
      outcome: 'answered',
    });
    expect((await w.agents.capabilities(w.caller)).voices).toEqual(['marin', 'cedar']);
  });

  it('has who called in the activity of the trigger', async () => {
    const w = await phoneWorld(db);
    const agent = await w.agent(w.answers());
    const from = newPhone();
    await w.ring(from);
    const { items } = await w.agents.triggerActivity(w.caller, agent.id);
    expect(items).toMatchObject([{ from }]);
    expect((await w.agents.get(w.caller, agent.id)).triggers).toMatchObject([{ name: 'calls' }]);
  });

  it('lets the agent read the earlier part of a long call', async () => {
    const w = await phoneWorld(db);
    const { id } = await w.dialed();
    const speaker = await w.pickUp().claim();
    const line = (n: number) => ({
      role: 'customer' as const,
      text: `line ${n} ${'x'.repeat(990)}`,
      at: new Date().toISOString(),
    });
    await speaker.finish({ transcript: Array.from({ length: 70 }, (_, n) => line(n)) });
    let read = '';
    await w.run(id, [
      (turn) => {
        expect(turn.context).toContain('line 69 ');
        expect(turn.context).not.toContain('line 5 ');
        expect(turn.context).toContain(`callId ${speaker.id} and before "30000"`);
        return call('history_read', { callId: speaker.id, before: '30000' });
      },
      (turn) => {
        const { transcript, before } = result(turn) as { transcript: string; before: string };
        read = transcript;
        expect(before).toBe('60000');
        return call('history_read', { callId: speaker.id, before });
      },
      (turn) => {
        expect(result(turn).before).toBeNull();
        expect(`${result(turn).transcript}${read}`).toContain('line 0 ');
        expect(`${result(turn).transcript}${read}`).toHaveLength(
          70 * 'They: '.length +
            69 +
            Array.from({ length: 70 }, (_, n) => line(n).text).join('').length -
            30_000,
        );
        return call('history_read', { callId: randomUUID() });
      },
      (turn) => {
        expectError(turn, 'call_not_found');
        return finish();
      },
    ]);
  });

  it('logs the call without an event for the timeline when that fails, and still tells of it', async () => {
    const w = await phoneWorld(db);
    const { id } = await w.dialed();
    const speaker = await w.pickUp().claim();
    await w.owner.unsafe(`create or replace function refuse_events() returns trigger language plpgsql
      as $$ begin raise exception 'no'; end $$`);
    await w.owner.unsafe(
      'create trigger refuse_events before insert on records for each row execute function refuse_events()',
    );
    try {
      expect(await speaker.finish()).toEqual({ outcome: 'answered', eventId: null });
    } finally {
      await w.owner.unsafe('drop trigger refuse_events on records');
    }
    expect(await w.callEvents(id)).toMatchObject([{ outcome: 'answered', eventId: null }]);
  });
});
