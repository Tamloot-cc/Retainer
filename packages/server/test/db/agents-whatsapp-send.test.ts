import { describe, expect, it } from 'vitest';
import { logQuietChats } from '../../src/agents/chat-log.js';
import { inWorkspace } from '../../src/db/tx.js';
import { routeJobDelivery } from '../../src/job-runtime/delivery.js';
import { setCustomerNumberWhatsApp } from '../../src/operator/customer-numbers.js';
import { changeWhatsAppTemplate } from '../../src/operator/whatsapp-templates.js';
import { patchRecord } from '../../src/records/service.js';
import { codeWorld } from '../helpers/agent-code.js';
import { type FakeText, newPhone, whatsappWorld } from '../helpers/agent-whatsapp.js';
import { call, expectError, finish, required, result } from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';

/** An agent's WhatsApp messages on their way out (agents-rebuild-step-3 §5.4, §5.5, §7). */
const db = useTestDatabase();
const text = (to: string, body = 'Hello from the clinic.') =>
  call('whatsapp_send', { to, text: body });
const waits = call('wait', { for: 'reply', note: 'Waiting for their answer.' });
const never = () => new Promise<never>(() => {});

/** A world with an assignment that a person's message started. */
async function chat(changes: Parameters<World['agent']>[0] = {}) {
  const w = await whatsappWorld(db);
  const from = newPhone();
  const agent = await w.agent({ ...w.answering, ...changes });
  await w.write(from, 'Hello');
  const id = required((await w.jobs(agent.id))[0]).id;
  const lastWrote = (ago: string) => db.owner`update whatsapp_number_chats
    set last_inbound_at=clock_timestamp()-${ago}::interval where contact=${from}`;
  const send = async () =>
    required((await w.actions(id)).filter((action) => action.kind === 'whatsapp').at(-1));
  /** Ready to run, with nothing left of the pause. */
  const open = async () => {
    await db.owner`update job_inbox set received_at=received_at-interval '1 minute' where job_id=${id}`;
    await db.owner`update jobs set next_run_at=clock_timestamp() where id=${id} and next_run_at is not null`;
    const session = required(await w.claim(id));
    return { session, ended: await session.open() };
  };
  /** As if the worker of the live run had died. */
  const die = () => db.owner`update job_runs set lease_until=clock_timestamp()-interval '1 second',
    effects_until=clock_timestamp()-interval '1 second' where job_id=${id} and state='leased'`;
  return { ...w, from, agentId: agent.id, id, lastWrote, send, open, die };
}
type World = Awaited<ReturnType<typeof whatsappWorld>>;

describe('free text', () => {
  it('goes out until 23 hours after the person last wrote, and not a minute later', async () => {
    const w = await chat();
    await w.lastWrote('22 hours 59 minutes');
    await w.run(w.id, [
      text(w.from),
      async (turn) => {
        expect(result(turn)).toMatchObject({ sent: true });
        await w.lastWrote('23 hours 1 minute');
        return text(w.from);
      },
      (turn) => {
        expectError(turn, 'whatsapp_window_closed');
        expect(result(turn).error).toMatchObject({
          closedAt: expect.any(String),
          templates: [],
          message: expect.stringContaining('has none'),
        });
        return finish();
      },
    ]);
    expect(w.twilio.accepted).toHaveLength(1);
  });

  it('is refused when the window closes between the decision and the send', async () => {
    const w = await chat();
    const { session } = await w.open();
    const saved = await session.save(text(w.from));
    if (saved.ended) throw new Error('the answer was not saved');
    await w.lastWrote('24 hours');
    const { output } = await w.runtime.carry(session.lease, required(saved.calls[0]).actionId);
    expect(output).toMatchObject({ error: { code: 'whatsapp_window_closed' } });
    expect(w.twilio.requests).toBe(0);
    expect(await w.holder(w.from)).toBe(w.id);
  });

  it('is refused for a person who never wrote, with the templates there are', async () => {
    const w = await whatsappWorld(db);
    const to = newPhone();
    const template = await w.template();
    const id = await w.start((await w.agent(w.channel())).id);
    await w.run(id, [
      text(to),
      (turn) => {
        expectError(turn, 'whatsapp_window_closed');
        expect(result(turn).error).toMatchObject({
          closedAt: null,
          templates: [{ id: template.id, name: 'visit_reminder' }],
        });
        return finish();
      },
    ]);
    // A refused first send claims nothing and leaves no empty chat.
    expect(await w.holder(to)).toBeUndefined();
    expect(await db.owner`select 1 from whatsapp_number_chats where contact=${to}`).toHaveLength(0);
  });

  it('is refused when it is too long', async () => {
    const w = await chat();
    await w.run(w.id, [
      text(w.from, 'a'.repeat(1601)),
      (turn) => {
        expectError(turn, 'invalid_input');
        return finish();
      },
    ]);
    expect(w.twilio.requests).toBe(0);
  });

  it('answers a person who wrote without waiting for the gap between messages', async () => {
    const w = await chat({ sendGapHours: 48 });
    await w.run(w.id, [text(w.from), waits]);
    expect(w.twilio.accepted).toHaveLength(1);
    await w.write(w.from, 'And tomorrow?');
    await w.run(w.id, [text(w.from, 'Also open.'), waits]);
    expect(w.twilio.accepted).toHaveLength(2);
  });

  it('is refused once the number has no WhatsApp, and other tools go on', async () => {
    const w = await chat();
    await db.owner`update customer_numbers set whatsapp=false where id=${w.line.id}`;
    await w.run(w.id, [
      text(w.from),
      (turn) => {
        expectError(turn, 'channel_unavailable');
        expect(result(turn).error?.message).toContain(w.line.number);
        return call('query_records', { object: 'person' });
      },
      (turn) => {
        expect(result(turn).error).toBeUndefined();
        return finish();
      },
    ]);
  });
});

describe('a template', () => {
  it('goes to a person who never wrote, and its answer comes back to the assignment', async () => {
    const w = await whatsappWorld(db);
    const to = newPhone();
    const template = await w.template();
    const id = await w.start((await w.agent(w.channel())).id);
    const { turns } = await w.run(id, [
      call('whatsapp_info', { to }),
      (turn) => {
        expect(result(turn)).toMatchObject({
          number: w.line.number,
          templates: [{ id: template.id, body: 'Hello {{1}}, see you soon.' }],
          chat: { freeTextUntil: null, owner: null },
        });
        return call('whatsapp_template_send', {
          to,
          templateId: template.id,
          variables: { 1: 'Dana' },
        });
      },
      (turn) => {
        expect(result(turn)).toMatchObject({ sent: true });
        return waits;
      },
    ]);
    expect(turns).toHaveLength(3);
    expect(w.twilio.accepted).toMatchObject([
      { to, template: { sid: template.sid, variables: { 1: 'Dana' } } },
    ]);
    expect(await w.messages(to)).toMatchObject([
      { direction: 'out', status: 'sent', text: 'Hello Dana, see you soon.' },
    ]);
    await w.write(to, 'See you!');
    expect((await w.inbox(id)).at(-1)).toMatchObject({
      kind: 'message',
      payload: { channel: 'whatsapp', text: 'See you!' },
    });
  });

  it('takes the key of a page to the person and leaves it out of the log', async () => {
    const w = await whatsappWorld(db);
    const [to, key] = [newPhone(), 'k'.repeat(43)];
    const template = await w.template({
      body: 'Hello {{1}}: https://pages.test/p/{{2}}',
      variables: ['1', '2'],
    });
    const id = await w.start((await w.agent(w.channel())).id);
    const variables = { 1: 'Dana', 2: key };
    await w.run(id, [
      call('whatsapp_template_send', { to, templateId: template.id, variables }),
      waits,
    ]);
    expect(w.twilio.accepted).toMatchObject([{ to, template: { variables } }]);
    const log = JSON.stringify(await w.agents.actions(w.caller, id));
    expect(log).toContain('Dana');
    expect(log).not.toContain(key);
  });

  it('is refused with the reason when it cannot be sent', async () => {
    const w = await whatsappWorld(db);
    const to = newPhone();
    const good = await w.template();
    const changed = await w.template({ name: 'changed' });
    w.twilio.approved.set(changed.sid, { ...changed.content, body: 'Something else {{1}}' });
    const unapproved = await w.template({ name: 'unapproved' });
    w.twilio.approved.delete(unapproved.sid);
    const id = await w.start((await w.agent(w.channel())).id);
    const send = (templateId: string, variables: Record<string, string> = { 1: 'Dana' }) =>
      call('whatsapp_template_send', { to, templateId, variables });
    await w.run(id, [
      send(good.id, {}),
      (turn) => {
        expectError(turn, 'whatsapp_invalid_variables');
        expect(result(turn).error).toMatchObject({ variables: ['1'] });
        return send(w.id());
      },
      (turn) => {
        expect(result(turn).error).toMatchObject({
          code: 'whatsapp_template_unavailable',
          reason: 'missing',
        });
        return send(changed.id);
      },
      (turn) => {
        expect(result(turn).error).toMatchObject({
          code: 'whatsapp_template_unavailable',
          reason: 'changed',
        });
        return send(unapproved.id);
      },
      (turn) => {
        expect(result(turn).error).toMatchObject({
          code: 'whatsapp_template_unavailable',
          reason: 'not approved',
        });
        return finish();
      },
    ]);
    expect(w.twilio.requests).toBe(0);
  });
});

describe('a message that corrects the last one', () => {
  it('stops an answer that was decided before it, and the run answers both', async () => {
    const w = await chat();
    const { session } = await w.open();
    const saved = await session.save(text(w.from, 'Friday it is.'));
    if (saved.ended) throw new Error('the answer was not saved');
    await w.write(w.from, 'Sorry, Sunday!');
    const { output } = await w.runtime.carry(session.lease, required(saved.calls[0]).actionId);
    expect(output).toMatchObject({ error: { code: 'unread_events' } });
    const next = await w.runtime.next(session.lease, session.seq);
    expect(next).toMatchObject({ events: expect.stringContaining('Sorry, Sunday!') });
    session.seq = (next as { seq: string }).seq;
    session.number++;
    expect(await session.answer(text(w.from, 'Sunday it is.'))).toBeUndefined();
    expect(w.twilio.accepted.map(({ body }) => body)).toEqual(['Sunday it is.']);
  });

  it('stops it also when another worker carries the answer on', async () => {
    const w = await chat();
    const { session } = await w.open();
    await session.save(text(w.from, 'Friday it is.'));
    await w.die();
    await w.write(w.from, 'Sorry, Sunday!');
    const next = await w.open();
    expect(next.ended).toBeUndefined();
    expect(await w.send()).toMatchObject({ status: 'failed', error_code: 'unread_events' });
    expect(w.twilio.requests).toBe(0);
  });

  it('keeps the run open when it comes during the ending', async () => {
    const w = await chat();
    const { session } = await w.open();
    const saved = await session.save(finish());
    if (saved.ended) throw new Error('the answer was not saved');
    await w.write(w.from, 'One more thing');
    const carried = await w.runtime.carry(session.lease, required(saved.calls[0]).actionId);
    expect(carried.ended).toBeUndefined();
    expect(carried.output).toMatchObject({ error: { code: 'unread_events' } });
  });

  it('stops a message of a function that began before it', async () => {
    const w = await whatsappWorld(db, (options) => codeWorld(db, options));
    const from = newPhone();
    const agent = await w.codeAgent(
      `export const tools = {
        answer: tool({
          description: 'Answer the person.',
          input: { type: 'object', properties: {}, additionalProperties: false },
          async run(_input, ctx) {
            await ctx.query_records('look', { object: 'person' });
            return ctx.whatsapp_send('send', { to: '${from}', text: 'Friday it is.' });
          },
        }),
      };`,
      w.answering,
    );
    w.work();
    await w.write(from, 'Friday?');
    const id = required((await w.jobs(agent.id))[0]).id;
    let corrected = false;
    w.hooks.before = (step) => {
      if (corrected || step.step !== 'send') return undefined;
      corrected = true;
      return w.write(from, 'Sorry, Sunday!');
    };
    await w.run(id, [
      call('answer', {}),
      (turn) => {
        expect(result(turn).error).toMatchObject({ code: 'unread_events' });
        expect(turn.events).toContain('Sorry, Sunday!');
        return call('answer', {});
      },
      (turn) => {
        expect(result(turn)).toMatchObject({ sent: true, messageId: expect.stringMatching(/^SM/) });
        return finish();
      },
    ]);
    expect(w.twilio.accepted).toHaveLength(1);
    expect(w.errors).toEqual([]);
  }, 60_000);
});

describe('a routine that waited its turn', () => {
  /** An assignment whose model is running when something for its routine arrives. */
  async function waiting() {
    const w = await whatsappWorld(db, (options) => codeWorld(db, options));
    const from = newPhone();
    const agent = await w.codeAgent(
      `export const routines = {
        async confirm(_event: RoutineEvent, ctx: Ctx) {
          await ctx.whatsapp_send('send', { to: '${from}', text: 'Your visit is confirmed.' });
        },
      };`,
      w.answering,
    );
    w.work();
    await w.write(from, 'Hello');
    const id = required((await w.jobs(agent.id))[0]).id;
    await db.owner`update job_inbox set received_at=received_at-interval '1 minute' where job_id=${id}`;
    await w.skipPause(id);
    const session = required(await w.claim(id));
    await session.open();
    await inWorkspace(w.sql, w.workspaceId, (tx) =>
      routeJobDelivery(tx, w.workspaceId, {
        planId: agent.id,
        sourceKind: 'record_event',
        sourceScope: id,
        sourceId: 'one',
        kind: 'event',
        payload: {
          routine: 'confirm',
          trigger: { name: 'booked' },
          at: new Date().toISOString(),
        },
        jobIds: [id],
      }),
    );
    const routine = async () => required(await required(await w.claim(id)).open());
    const sent = () => w.twilio.accepted.map(({ body }) => body);
    return { ...w, from, session, routine, sent };
  }

  it('sends after the model read and answered a later message', async () => {
    const w = await waiting();
    await w.write(w.from, 'Is it still on?');
    // The message is told with the results of this step.
    await w.session.answer(call('query_records', { object: 'person' }));
    expect(w.session.turns.at(-1)?.events).toContain('Is it still on?');
    await w.session.answer(text(w.from, 'Yes it is.'));
    expect(await w.session.answer(waits)).toBeDefined();
    await w.routine();
    expect(w.sent()).toEqual(['Yes it is.', 'Your visit is confirmed.']);
  }, 60_000);

  it('does not send over a message nobody read', async () => {
    const w = await waiting();
    expect(await w.session.answer(waits)).toBeDefined();
    await w.write(w.from, 'Is it still on?');
    await w.routine();
    expect(w.sent()).toEqual([]);
  }, 60_000);
});

describe('a new version that leaves the number', () => {
  it.each(['without WhatsApp', 'on another number'])(
    'stops a send that an older run decided: %s',
    async (change) => {
      const w = await chat();
      const { session } = await w.open();
      const saved = await session.save(text(w.from));
      if (saved.ended) throw new Error('the answer was not saved');
      const next = change === 'without WhatsApp' ? {} : w.channel((await w.addNumber()).id);
      await w.agents.saveVersion(w.caller, w.agentId, { definition: w.definition(next) });
      const { output } = await w.runtime.carry(session.lease, required(saved.calls[0]).actionId);
      expect(output).toMatchObject({ error: { code: 'channel_unavailable' } });
      expect(w.twilio.requests).toBe(0);
    },
  );
});

describe('the result', () => {
  it('is saved from the callback when that comes before the answer', async () => {
    const w = await chat();
    w.twilio.before = (sent) => w.report(sent, 'delivered');
    await w.run(w.id, [text(w.from), waits]);
    const action = await w.send();
    expect(action).toMatchObject({ status: 'done', result: { status: 'delivered' } });
    expect(await w.messages(w.from)).toMatchObject([{}, { direction: 'out', status: 'sent' }]);
    // Delivered and read wake nobody, and a late "sent" changes nothing.
    const [sent] = w.twilio.accepted as [FakeText];
    await w.report(sent, 'read');
    await w.report(sent, 'sent');
    expect(await w.send()).toMatchObject({ result: { status: 'read' } });
    expect(await w.claim(w.id)).toBeUndefined();
    const { items } = await w.agents.actions(w.caller, w.id);
    expect(items.find(({ tool }) => tool === 'whatsapp_send')).toMatchObject({
      delivery: { status: 'read', reason: null },
    });
  });

  it('wakes the assignment once when the message is not delivered', async () => {
    const w = await chat();
    await w.run(w.id, [text(w.from), waits]);
    const [sent] = w.twilio.accepted as [FakeText];
    const answers = await Promise.all([
      w.report(sent, 'undelivered', '63016'),
      w.report(sent, 'failed', '63016'),
    ]);
    expect(answers.map(({ status }) => status)).toEqual([204, 204]);
    const failures = (await w.inbox(w.id)).filter(({ kind }) => kind === 'whatsapp_failure');
    expect(failures).toMatchObject([{ payload: { to: w.from, reason: 'twilio_63016' } }]);
    await w.run(w.id, [
      (turn) => {
        expect(turn.context).toContain('was not delivered');
        return finish();
      },
    ]);
    expect(await w.messages(w.from)).toMatchObject([{}, { status: 'failed' }]);
  });

  it('is only the error of the tool when Twilio refuses it, and the address is free', async () => {
    const w = await whatsappWorld(db);
    const to = newPhone();
    const { id: templateId } = await w.template();
    const id = await w.start((await w.agent(w.channel())).id);
    w.twilio.mode = 'refuse';
    await w.run(id, [
      call('whatsapp_template_send', { to, templateId, variables: { 1: 'Dana' } }),
      (turn) => {
        expect(result(turn).error).toMatchObject({ code: 'twilio_21211' });
        return finish();
      },
    ]);
    expect((await w.inbox(id)).map(({ kind }) => kind)).toEqual(['start']);
    expect(await w.holder(to)).toBeUndefined();
  });

  it('keeps an address it had before when a later message is refused', async () => {
    const w = await chat();
    w.twilio.mode = 'refuse';
    await w.run(w.id, [text(w.from), waits]);
    expect(await w.holder(w.from)).toBe(w.id);
  });

  it('is unknown when it is lost, holds the person on every channel, and is settled by the callback', async () => {
    const w = await chat({});
    await w.person(w.from);
    w.twilio.mode = 'lose';
    await w.run(w.id, [
      text(w.from),
      (turn) => {
        expect(result(turn).error).toMatchObject({ code: expect.any(String) });
        w.twilio.mode = 'accept';
        return text(w.from, 'Did you get that?');
      },
      (turn) => {
        expectError(turn, 'effect_unresolved');
        return waits;
      },
    ]);
    const [sent, ...more] = w.twilio.accepted as [FakeText];
    expect(more).toEqual([]);
    expect(await w.messages(w.from)).toMatchObject([{}, { status: 'uncertain' }]);
    expect((await w.report(sent, 'delivered')).status).toBe(204);
    expect(await w.messages(w.from)).toMatchObject([{}, { status: 'sent' }]);
    await w.write(w.from, 'Got it');
    await w.run(w.id, [text(w.from, 'Great.'), finish()]);
    expect(w.twilio.accepted).toHaveLength(2);
  });

  it('holds an email to the same person while it is unknown', async () => {
    const w = await whatsappWorld(db);
    const to = newPhone();
    const email = 'dana@example.com';
    const dana = await w.person(to);
    await patchRecord(w.sql, w.caller, dana, { values: { emails: email } });
    const { id: templateId } = await w.template();
    const both = w.channel();
    const agent = await w.agent({
      tools: [...required(both.tools), 'email_send'],
      channels: { ...both.channels, ...w.definition().channels },
    });
    const id = await w.start(agent.id);
    w.twilio.mode = 'lose';
    const mail = call('email_send', { to: [email], subject: 'Your visit', text: 'Hello.' });
    await w.run(id, [
      call('whatsapp_template_send', { to, templateId, variables: { 1: 'Dana' } }),
      mail,
      (turn) => {
        expectError(turn, 'effect_unresolved');
        return waits;
      },
    ]);
    expect(w.mail.requests).toEqual([]);
    // The report settles it, which wakes the assignment, and the email may go.
    await w.report(w.twilio.accepted[0] as FakeText, 'delivered');
    await w.run(id, [mail, finish()]);
    expect(w.mail.requests).toHaveLength(1);
  });

  it('is unknown for a template whose worker died, too', async () => {
    const w = await whatsappWorld(db);
    const to = newPhone();
    const { id: templateId } = await w.template();
    const id = await w.start((await w.agent(w.channel())).id);
    w.twilio.before = never;
    const session = required(await w.claim(id));
    await session.open();
    const saved = await session.save(
      call('whatsapp_template_send', { to, templateId, variables: { 1: 'Dana' } }),
    );
    if (saved.ended) throw new Error('the answer was not saved');
    void w.runtime.carry(session.lease, required(saved.calls[0]).actionId).catch(() => {});
    await expect.poll(() => w.twilio.accepted.length).toBe(1);
    await db.owner`update job_runs set lease_until=clock_timestamp()-interval '1 second',
      effects_until=clock_timestamp()-interval '1 second' where job_id=${id}`;
    const next = required(await w.claim(id));
    await next.open();
    expect(next.turns[0]?.context).toContain('UNKNOWN result');
    expect(w.twilio.accepted).toHaveLength(1);
    expect(await w.holder(to)).toBe(id);
  });

  for (const [when, sent] of [
    ['before Twilio accepts', 0],
    ['after Twilio accepts', 1],
  ] as const)
    it(`is unknown when the worker dies ${when}, and is not sent again`, async () => {
      const w = await chat();
      if (sent) w.twilio.before = never;
      else w.twilio.gate = never;
      const { session } = await w.open();
      const saved = await session.save(text(w.from));
      if (saved.ended) throw new Error('the answer was not saved');
      void w.runtime.carry(session.lease, required(saved.calls[0]).actionId).catch(() => {});
      await expect.poll(async () => (await w.send()).dispatch_state).toBe('submitted');
      await w.die();
      w.twilio.gate = undefined;
      w.twilio.before = undefined;
      const next = await w.open();
      expect(next.ended).toBeUndefined();
      expect(next.session.turns[0]?.context).toContain('UNKNOWN result');
      expect(w.twilio.accepted).toHaveLength(sent);
      expect(await w.job(w.id)).toMatchObject({ send_count: 1 });
    });
});

describe('typing', () => {
  it('is shown for the message a run answers', async () => {
    const w = await chat();
    const { session } = await w.open();
    expect(session.load).toMatchObject({ typing: true });
    await w.runtime.typing(session.lease);
    const [start] = await w.inbox(w.id);
    expect(w.twilio.typed).toEqual([start?.payload.messageId]);
  });
});

describe('a grant and an operator', () => {
  /** Holds the chat, so the grant has read what it may send and waits. */
  async function held(
    change: (w: Awaited<ReturnType<typeof whatsappWorld>>, sid: string) => Promise<unknown>,
  ) {
    const w = await whatsappWorld(db);
    const to = newPhone();
    const { id: templateId, sid } = await w.template();
    const id = await w.start((await w.agent(w.channel())).id);
    await db.owner`insert into whatsapp_number_chats(workspace_id,number,contact,last_message_at)
      values(${w.workspaceId},${w.line.number},${to},now())`;
    const session = required(await w.claim(id));
    await session.open();
    const saved = await session.save(
      call('whatsapp_template_send', { to, templateId, variables: { 1: 'Dana' } }),
    );
    if (saved.ended) throw new Error('the answer was not saved');
    const actionId = required(saved.calls[0]).actionId;
    const order: string[] = [];
    let carried: Promise<unknown> | undefined;
    let changed: Promise<unknown> | undefined;
    const waiting = (count: number) =>
      expect
        .poll(
          async () =>
            (
              await db.owner`select 1 from pg_stat_activity
                where datname=current_database() and wait_event_type='Lock'`
            ).length,
        )
        .toBe(count);
    w.twilio.before = async () => order.push('sent');
    await db.owner.begin(async (tx) => {
      await tx`select 1 from whatsapp_number_chats where contact=${to} for update`;
      carried = w.runtime.carry(session.lease, actionId);
      await waiting(1);
      changed = change(w, sid).then(() => order.push('changed'));
      await waiting(2);
    });
    await Promise.all([carried, changed]);
    return { w, order };
  }

  it('finish one after the other when WhatsApp is turned off', async () => {
    const { w } = await held((w) => setCustomerNumberWhatsApp(db.owner, w.line.number, false));
    // The change waited for a grant that was already under way.
    expect(w.twilio.accepted).toHaveLength(1);
  });

  it('finish one after the other when the template is removed', async () => {
    const { w } = await held((w, sid) =>
      changeWhatsAppTemplate(db.owner, w.workspaceId, { remove: sid }),
    );
    expect(w.twilio.accepted).toHaveLength(1);
  });
});

describe('an unknown send that somebody settles', () => {
  async function lost() {
    const w = await whatsappWorld(db);
    const to = newPhone();
    const { id: templateId } = await w.template();
    const agent = await w.agent(w.channel());
    const id = await w.start(agent.id);
    w.twilio.mode = 'lose';
    await w.run(id, [
      call('whatsapp_template_send', { to, templateId, variables: { 1: 'Dana' } }),
      call('wakeup_set', { inMinutes: 60, reason: 'Look again.' }),
      call('wait', { for: 'wakeup', note: 'Waiting.' }),
    ]);
    const [action] = await db.owner<{ id: string }[]>`select id from job_actions
      where job_id=${id} and kind='whatsapp'`;
    expect(await w.messages(to)).toMatchObject([{ status: 'uncertain' }]);
    return { w, to, id, agent, actionId: required(action).id };
  }

  it('as never sent: the chat says so and the address is free', async () => {
    const { w, to, id, actionId } = await lost();
    await w.agents.resolveAction(w.caller, id, actionId, { outcome: 'not_done' });
    expect(await w.messages(to)).toMatchObject([{ status: 'failed' }]);
    expect(await w.holder(to)).toBeUndefined();
  });

  it('as sent: the chat says so, at the time it was sent', async () => {
    const { w, to, id, actionId } = await lost();
    const sentAt = () =>
      db.owner`select sent_at from whatsapp_number_messages where key=${actionId}`;
    const before = await sentAt();
    await w.agents.resolveAction(w.caller, id, actionId, { outcome: 'done' });
    expect(await w.messages(to)).toMatchObject([{ status: 'sent' }]);
    expect(await sentAt()).toEqual(before);
    expect(await w.holder(to)).toBe(id);
  });

  it('by the assignment itself', async () => {
    const { w, to, id, actionId } = await lost();
    await w.agents.messageAssignment(w.caller, id, { text: 'It never came.', idempotencyKey: 'a' });
    await w.run(id, [
      call('action_resolve', { actionId, outcome: 'not_done', evidence: 'A member said so.' }),
      finish(),
    ]);
    expect(await w.messages(to)).toMatchObject([{ status: 'failed' }]);
    expect(await w.holder(to)).toBeUndefined();
  });

  it('while the person writes', async () => {
    const { w, to, id, actionId } = await lost();
    await Promise.all([
      w.agents.resolveAction(w.caller, id, actionId, { outcome: 'not_done' }),
      w.write(to, 'What was that?'),
    ]);
    const received = (await w.inbox(id)).filter(({ kind }) => kind === 'message');
    // Whichever came first: the message is the assignment's exactly when the address still was.
    expect(received).toHaveLength((await w.holder(to)) ? 1 : 0);
    expect(await w.messages(to)).toHaveLength(2);
  });
});

it('tells the assignment when the lost message of a function was not delivered', async () => {
  const w = await whatsappWorld(db, (options) => codeWorld(db, options));
  const from = newPhone();
  const agent = await w.codeAgent(
    `export const tools = {
      answer: tool({
        description: 'Answer the person.',
        input: { type: 'object', properties: {}, additionalProperties: false },
        async run(_input, ctx) {
          await ctx.whatsapp_send('send', { to: '${from}', text: 'Friday it is.' });
          return { answered: true };
        },
      }),
    };`,
    w.answering,
  );
  w.work();
  await w.write(from, 'Friday?');
  const id = required((await w.jobs(agent.id))[0]).id;
  w.twilio.mode = 'lose';
  await w.run(id, [
    call('answer', {}),
    call('wakeup_set', { inMinutes: 60, reason: 'Look again.' }),
    call('wait', { for: 'wakeup', note: 'Waiting.' }),
  ]);
  const [sent] = w.twilio.accepted as [FakeText];
  await w.report(sent, 'undelivered', '63016');
  await w.report(sent, 'failed', '63016');
  const failures = (await w.inbox(id)).filter(({ kind }) => kind === 'whatsapp_failure');
  expect(failures).toMatchObject([{ payload: { to: from, reason: 'twilio_63016' } }]);
}, 60_000);

it('gives code typed results, and the text of an earlier conversation', async () => {
  const w = await whatsappWorld(db, (options) => codeWorld(db, options));
  const from = newPhone();
  await w.write(from, 'I moved to Haifa.');
  await db.owner`update whatsapp_number_chats set log_at=clock_timestamp()-interval '1 second'
    where contact=${from}`;
  await logQuietChats(w.sql, w.workspaceId);
  const [event] = await db.owner<{ id: string }[]>`select event_id as id from event_bodies
    where workspace_id=${w.workspaceId}`;
  // Each line only compiles when the results have their types.
  const agent = await w.codeAgent(
    `export const tools = {
      answer: tool({
        description: 'Answer the person.',
        input: { type: 'object', properties: {}, additionalProperties: false },
        async run(_input, ctx) {
          const earlier = await ctx.get_event_content('read', { event: '${required(event).id}' });
          const { chat } = await ctx.whatsapp_info('look', { to: '${from}' });
          const sent = await ctx.whatsapp_send('send', { to: '${from}', text: 'Noted.' });
          return {
            text: earlier.parts[0].text,
            open: !!chat?.freeTextUntil,
            messageId: 'sent' in sent ? (sent.messageId ?? null) : null,
          };
        },
      }),
    };`,
    { ...w.answering, tools: [...(w.answering.tools ?? []), 'get_event_content'] },
  );
  w.work();
  await w.write(from, 'Got it?');
  const id = required((await w.jobs(agent.id))[0]).id;
  await w.run(id, [
    call('get_event_content', { event: required(event).id }),
    (turn) => {
      expect(JSON.stringify(result(turn))).toContain('I moved to Haifa.');
      return call('answer', {});
    },
    (turn) => {
      expect(result(turn)).toMatchObject({
        text: expect.stringContaining('I moved to Haifa.'),
        open: true,
        messageId: expect.stringMatching(/^SM/),
      });
      return finish();
    },
  ]);
}, 60_000);

it('tells code who started the work, whose chat it is and what was said, as fields', async () => {
  const w = await whatsappWorld(db, (options) => codeWorld(db, options));
  const from = newPhone();
  const person = await w.person(from);
  // Each line only compiles when the results have their types.
  const agent = await w.codeAgent(
    `const none = { type: 'object', properties: {}, additionalProperties: false } as const;
    export const tools = {
      answer: tool({
        description: 'Answer the person.',
        input: none,
        async run(_input, ctx) {
          await ctx.whatsapp_send('send', { to: '${from}', text: 'Noted.' });
          return { noted: true };
        },
      }),
      more: tool({
        description: 'Starts more work.',
        input: none,
        run: (_input, ctx) => ctx.assignment_start('more', { goal: 'Check.', about: '${person}', key: 'record' }),
      }),
      facts: tool({
        description: 'Reads the facts.',
        input: none,
        async run(_input, ctx) {
          const { chat } = await ctx.whatsapp_info('look', { to: '${from}' });
          const { items } = await ctx.history_read('past', {});
          const mine = await ctx.history_read('mine', { tools: ['answer'] });
          const sends = await ctx.history_read('sends', { tools: ['whatsapp_send'] });
          return {
            startedBy: ctx.assignment.startedBy,
            owner: chat?.owner ?? null,
            sends: sends.items.map((x) => x.kind === 'action' ? x.status : x.kind),
            events: items.flatMap((x) => x.kind === 'event' ? [{ event: x.event, channel: x.channel, direction: x.direction, number: x.number, teammate: x.teammate, trigger: x.trigger, text: x.text }] : []),
            messages: items.flatMap((x) => x.kind === 'message' ? [{ channel: x.channel, number: x.number, from: x.from, status: x.status, text: x.text }] : []),
            mine: mine.items.map((x) => x.kind === 'action' ? { tool: x.tool, status: x.status, input: x.input, result: x.result } : x.kind),
          };
        },
      }),
    };`,
    w.answering,
  );
  w.work();
  await w.write(from, 'Hello');
  const chat = required((await w.jobs(agent.id))[0]).id;
  const trigger = { kind: 'trigger', trigger: expect.any(String) };
  await w.run(chat, [
    call('answer', {}),
    call('facts', {}),
    (turn) => {
      expect(result(turn)).toEqual({
        startedBy: trigger,
        owner: {
          assignmentId: chat,
          agent: agent.name,
          goal: expect.any(String),
          about: person,
          startedBy: trigger,
          you: true,
        },
        events: [
          {
            event: 'start',
            channel: 'whatsapp',
            direction: 'in',
            number: from,
            teammate: false,
            trigger: expect.any(String),
            text: 'Hello',
          },
        ],
        messages: [
          { channel: 'whatsapp', number: from, from: 'you', status: 'sent', text: 'Noted.' },
          { channel: 'whatsapp', number: from, from: 'them', status: null, text: 'Hello' },
        ],
        mine: [{ tool: 'answer', status: 'done', input: {}, result: { noted: true } }],
        // The code of `answer` sent it.
        sends: ['done'],
      });
      return call('wait', { for: 'reply', note: 'Waiting.' });
    },
  ]);
  // Work a member started about the same person, next to the chat that someone else's message opened.
  const member = { kind: 'member', trigger: null };
  const started = await w.start(agent.id, { goal: 'Any words at all.', about: person });
  await w.run(started, [
    call('facts', {}),
    (turn) => {
      expect(result(turn)).toMatchObject({
        startedBy: member,
        owner: { assignmentId: chat, about: person, startedBy: trigger, you: false },
        events: [{ event: 'start', channel: null, number: null, trigger: null }],
        mine: [],
      });
      return call('more', {});
    },
    finish(),
  ]);
  const more = required((await w.jobs(agent.id)).find(({ id }) => id !== chat && id !== started));
  await w.run(more.id, [
    call('facts', {}),
    (turn) => {
      expect(result(turn)).toMatchObject({ startedBy: { kind: 'assignment', trigger: null } });
      return finish();
    },
  ]);
}, 60_000);
