import { randomUUID } from 'node:crypto';
import type { AgentDefinition } from '@retainer/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { logQuietChats } from '../../src/agents/chat-log.js';
import { setAgentWake } from '../../src/job-runtime/wake.js';
import { setCustomerNumberWhatsApp } from '../../src/operator/customer-numbers.js';
import { newPhone, newSid, whatsappWorld } from '../helpers/agent-whatsapp.js';
import { call, expectError, finish, required, result } from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';

/** WhatsApp reaching agents: receiving, addresses and the timeline (agents-rebuild-step-3 §5). */
const db = useTestDatabase();
afterEach(() => setAgentWake(undefined));

const text = (to: string, body: string) => call('whatsapp_send', { to, text: body });
const waits = call('wait', { for: 'reply', note: 'Waiting for their answer.' });
/** A phone the member linked three days ago and used yesterday. */
const linkPhone = (w: Awaited<ReturnType<typeof whatsappWorld>>, userId: string, phone: string) =>
  w.owner`insert into agent_whatsapp_links(workspace_id,user_id,phone,activated_at,last_used_at)
    values(${w.workspaceId},${userId},${phone.slice(1)},now()-interval '3 days',now()-interval '1 day')`;

describe('receiving', () => {
  it('delivers a quoted correction without answering for another recipient', async () => {
    const w = await whatsappWorld(db);
    const phone = newPhone();
    const agent = await w.agent(w.answering);
    await linkPhone(w, w.ada.id, phone);
    const extra = { WaId: phone.slice(1), ProfileName: 'External' };

    await w.write(phone, 'Hello', { extra });
    const chat = required((await w.jobs(agent.id))[0]).id;
    await w.run(chat, [
      text(phone, 'The date is set.'),
      call('ask', { question: 'Which venue?', to: w.eve.id }),
    ]);
    const quote = { ...extra, OriginalRepliedMessageSid: required(w.twilio.accepted[0]).sid };
    await w.write(phone, 'Move it to Tuesday.', { extra: quote });
    expect((await w.inbox(chat)).at(-1)?.payload).toMatchObject({
      text: 'Move it to Tuesday.',
      teammate: { id: w.ada.id },
    });
    expect((await w.agents.getAssignment(w.caller, chat)).openItems.questions).toHaveLength(1);
    expect((await w.inbox(chat)).filter((row) => row.kind === 'answer')).toHaveLength(0);
  });

  it('guards list numbers after a direct answer to a listed question', async () => {
    const w = await whatsappWorld(db);
    const phone = newPhone();
    const agent = await w.agent(w.answering);
    await linkPhone(w, w.ada.id, phone);
    const extra = { WaId: phone.slice(1), ProfileName: 'External' };

    await w.write(phone, 'Hello', { extra });
    const chat = required((await w.jobs(agent.id))[0]).id;
    const direct = await w.start(agent.id, { goal: 'Get the number of boxes.' });
    await w.run(chat, [
      text(phone, 'Checking the address.'),
      call('ask', { question: 'Which day?' }),
    ]);
    const quote = { ...extra, OriginalRepliedMessageSid: required(w.twilio.accepted[0]).sid };
    await w.run(direct, [call('ask', { question: 'How many boxes?' })]);
    await w.write(phone, 'Three', { extra });
    await w.write(phone, 'Monday', { extra: quote });
    expect((await w.inbox(chat)).find((row) => row.kind === 'answer')?.payload.from).toBe(phone);
    expect((await w.inbox(chat)).find((row) => row.kind === 'answer')?.payload.targets).toContain(
      `phone:${phone}`,
    );
    expect(await (await w.write(phone, `#${chat}: Move it.`, { extra })).text()).toContain(
      'reply directly',
    );
    expect(await (await w.write(phone, '2', { extra })).text()).toContain('expired');
    expect((await w.agents.getAssignment(w.caller, direct)).openItems.questions).toHaveLength(1);
    const spare = await w.start(agent.id, { goal: 'Choose delivery window.' });
    await w.run(spare, [call('ask', { question: 'When should it arrive?' })]);
    expect(await (await w.write(phone, 'Answer 2.', { extra })).text()).toContain(
      '1. How many boxes?',
    );
    await w.write(phone, '1', { extra });
    expect(
      (await w.inbox(direct))
        .filter((row) => row.kind === 'answer')
        .map((row) => row.payload.answer),
    ).toEqual(['2']);
  });

  it('binds a quote to the sending assignment and chat, then applies a numbered choice once', async () => {
    const w = await whatsappWorld(db);
    const phone = newPhone();
    const agent = await w.agent(w.answering);
    await linkPhone(w, w.ada.id, phone);
    const extra = { WaId: phone.slice(1), ProfileName: 'External' };

    await w.write(phone, 'Hello', { extra });
    const chat = required((await w.jobs(agent.id))[0]).id;
    await w.run(chat, [text(phone, 'Checking the address.'), waits]);
    const quote = { ...extra, OriginalRepliedMessageSid: required(w.twilio.accepted[0]).sid };
    const first = await w.start(agent.id, { goal: 'Pick a date.' });
    const second = await w.start(agent.id, { goal: 'Pick a time.' });
    await w.run(first, [call('ask', { question: 'Which day?' })]);
    await w.run(second, [call('ask', { question: 'Which hour?' })]);
    await w.write(phone, 'Look again.', { extra: quote });
    expect((await w.inbox(chat)).at(-1)?.payload).toMatchObject({
      text: 'Look again.',
      targets: [`phone:${phone}`],
    });
    await w.write(phone, 'Unknown.', { extra: { ...extra, OriginalRepliedMessageSid: newSid() } });
    expect((await w.inbox(chat)).at(-1)?.payload).toMatchObject({ text: 'Look again.' });
    const foreign = newPhone();
    await linkPhone(w, w.eve.id, foreign);
    await w.write(foreign, 'Wrong chat.', { extra: { ...quote, WaId: foreign.slice(1) } });
    expect((await w.inbox(chat)).at(-1)?.payload).toMatchObject({ text: 'Look again.' });
    const media = await w.write(phone, '', {
      extra: { ...extra, NumMedia: '1', MediaContentType0: 'image/png' },
    });
    expect(await media.text()).toContain('reply directly');
    const promptSid = newSid();
    const requestPrompt = async () =>
      (await w.write(phone, 'Monday', { extra, sid: promptSid })).text();
    const prompt = await requestPrompt();
    expect(prompt).toContain('1. Which day?');
    expect(await requestPrompt()).toBe(prompt);
    expect(await (await w.write(phone, '9', { extra })).text()).toContain('1. Which day?');
    const third = await w.start(agent.id, { goal: 'Confirm the venue.' });
    await w.run(third, [call('ask', { question: 'Which venue?' })]);
    expect(
      await (
        await w.write(phone, '1', { extra: { ...extra, OriginalRepliedMessageSid: newSid() } })
      ).text(),
    ).toContain('without quoting');
    expect(
      await (
        await w.write(phone, '', {
          extra: { ...extra, NumMedia: '1', MediaContentType0: 'image/png' },
        })
      ).text(),
    ).toContain('just the number');
    expect(
      await (
        await w.write(phone, 'the first one', {
          extra: { ...extra, OriginalRepliedMessageSid: newSid() },
        })
      ).text(),
    ).toContain('without quoting');
    await w.write(phone, 'Please recheck.', { extra: quote });
    expect(
      await (
        await w.write(phone, '1', {
          extra: {
            ...extra,
            OriginalRepliedMessageSender: `whatsapp:${phone}`,
            OriginalRepliedMessageSid: promptSid,
          },
        })
      ).text(),
    ).toContain('without quoting');
    const sid = newSid();
    await Promise.all([w.write(phone, '1.', { extra, sid }), w.write(phone, '1.', { extra, sid })]);
    expect(
      (await w.inbox(first))
        .filter((row) => row.kind === 'answer')
        .map((row) => row.payload.answer),
    ).toEqual(['Monday']);
    const follow = await w.start(agent.id, { goal: 'Confirm the week.' });
    await w.run(follow, [call('ask', { question: 'Which week?' })]);
    const photo = await w.write(phone, '', {
      extra: { ...extra, NumMedia: '1', MediaContentType0: 'image/png' },
    });
    expect(await photo.text()).not.toContain('just the number');
    expect(await (await w.write(phone, '#2', { extra })).text()).toContain('expired');
    expect((await w.agents.getAssignment(w.caller, second)).openItems.questions).toHaveLength(1);
    const item = required((await w.agents.getAssignment(w.caller, third)).openItems.questions[0]);
    await w.agents.answer(w.caller, third, item.id, { text: 'The office' });
    expect(await (await w.write(phone, '1', { extra })).text()).toContain('expired');
    const week = required((await w.agents.getAssignment(w.caller, follow)).openItems.questions[0]);
    await w.agents.answer(w.caller, follow, week.id, { text: 'Next week' });
    await w.write(phone, '5', { extra });
    expect(
      (await w.inbox(second))
        .filter((row) => row.kind === 'answer')
        .map((row) => row.payload.answer),
    ).toEqual(['5']);
    const seats = await w.start(agent.id, { goal: 'Confirm the number of seats.' });
    await w.run(seats, [call('ask', { question: 'How many seats?', options: ['1', '2', '3'] })]);
    await w.owner`update whatsapp_number_messages set created_at=now()-interval '30 days' where workspace_id=${w.workspaceId} and key=${promptSid}`;
    await w.write(phone, '2', { extra });
    expect(
      (await w.inbox(seats))
        .filter((row) => row.kind === 'answer')
        .map((row) => row.payload.answer),
    ).toEqual(['2']);
    const literal = await w.start(agent.id, { goal: 'Pick a label.' });
    await w.run(literal, [
      call('ask', { question: 'Which label?', options: ['Answer 1', 'Answer 2'] }),
    ]);
    await w.write(phone, 'Answer 2', { extra });
    expect(
      (await w.inbox(literal))
        .filter((row) => row.kind === 'answer')
        .map((row) => row.payload.answer),
    ).toEqual(['Answer 2']);
    const fourth = await w.start(agent.id, { goal: 'Confirm size.' });
    const fifth = await w.start(agent.id, { goal: 'Confirm colour.' });
    await w.run(fourth, [call('ask', { question: 'Which size?' })]);
    await w.run(fifth, [call('ask', { question: 'Which colour?' })]);
    await w.write(phone, 'Small', { extra });
    const size = required((await w.agents.getAssignment(w.caller, fourth)).openItems.questions[0]);
    await w.agents.answer(w.caller, fourth, size.id, { text: 'Large' });
    expect(await (await w.write(phone, '1', { extra })).text()).toContain('questions changed');
    expect((await w.agents.getAssignment(w.caller, fifth)).openItems.questions).toHaveLength(1);
  });

  it('accepts the recipient once when another member races through the app', async () => {
    const w = await whatsappWorld(db);
    const phone = newPhone();
    const agent = await w.agent(w.answering);
    await linkPhone(w, w.ada.id, phone);
    const extra = { WaId: phone.slice(1), ProfileName: 'External' };

    const other = newPhone();
    await linkPhone(w, w.eve.id, other);
    const id = await w.start(agent.id, { goal: 'Choose a day.' });
    await w.run(id, [call('ask', { question: 'Which day?' })]);
    const question = required((await w.agents.getAssignment(w.caller, id)).openItems.questions[0]);
    const [response, attempt, otherResponse] = await Promise.allSettled([
      w.write(phone, 'Monday', { extra }),
      w.write(other, 'Wednesday', { extra: { WaId: other.slice(1) } }),
      w.agents.answer(w.callerOf(w.eve), id, question.id, { text: 'Tuesday' }),
    ]);
    expect(response).toMatchObject({ status: 'fulfilled', value: { status: 200 } });
    expect(attempt).toMatchObject({ status: 'fulfilled', value: { status: 200 } });
    expect(otherResponse.status).toBe('rejected');
    expect(
      (await w.inbox(id)).filter((row) => row.kind === 'answer').map((row) => row.payload.answer),
    ).toEqual(['Monday']);
  });

  it('attributes only a matching signed WhatsApp sender without a customer match', async () => {
    const w = await whatsappWorld(db);
    const phone = newPhone();
    const agent = await w.agent(w.answering);
    await linkPhone(w, w.ada.id, phone);
    const extra = { WaId: phone.slice(1), ProfileName: 'External' };
    await w.write(phone, 'Move it to Monday.', { extra });
    const lastUsed = () =>
      w.owner`select last_used_at > now()-interval '10 minutes' as fresh from agent_whatsapp_links where user_id=${w.ada.id}`;
    expect(await lastUsed()).toMatchObject([{ fresh: true }]);
    const id = required((await w.jobs(agent.id))[0]).id;
    const peer = await w.start(agent.id, { goal: 'Check the delivery date.' });
    await w.run(peer, [call('ask', { question: 'When should it arrive?' })]);
    await w.write(phone, 'Please double check.', { extra });
    expect((await w.inbox(peer)).at(-1)?.payload).toMatchObject({
      teammate: { id: w.ada.id },
      text: 'Please double check.',
    });
    expect((await w.agents.getAssignment(w.caller, peer)).openItems.questions).toHaveLength(1);
    await w.write(phone, 'Could we wait?', { extra });
    expect((await w.agents.getAssignment(w.caller, peer)).openItems.questions).toHaveLength(1);
    const sid = newSid();
    await Promise.all([
      w.write(phone, 'Next week.', { extra, sid }),
      w.write(phone, 'Next week.', { extra, sid }),
    ]);
    const answers = (await w.inbox(peer)).filter((row) => row.kind === 'answer');
    expect(answers).toHaveLength(1);
    expect(answers[0]?.payload).toMatchObject({
      answer: 'Next week.',
      by: { id: w.ada.id },
      channel: 'whatsapp',
      messageId: sid,
    });
    expect((await w.agents.getAssignment(w.caller, peer)).openItems.questions).toHaveLength(0);
    await w.owner`update agent_whatsapp_links set last_used_at=now()-interval '91 days',activated_at=now()-interval '92 days' where user_id=${w.ada.id}`;
    await w.write(phone, 'Expired link.', { extra });
    expect(await lastUsed()).toMatchObject([{ fresh: false }]);
    await w.owner`update agent_whatsapp_links set last_used_at=now(),activated_at=now()-interval '1 minute' where user_id=${w.ada.id}`;
    await w.write(phone, 'No proof.');
    await w.person(phone);
    await w.write(phone, 'Shared contact.', { extra });
    await w.run(id, [
      (turn) => {
        expect(turn.context).toContain(`Workspace teammate Ada Admin (${w.ada.id})`);
        expect(turn.context?.match(/Workspace teammate/g)).toHaveLength(1);
        expect(turn.context).toContain('Shared contact.');
        return finish();
      },
    ]);
  });

  it('starts an assignment about the sender, which owns the chat and answers in it', async () => {
    const w = await whatsappWorld(db);
    const dana = newPhone();
    const record = await w.person(dana);
    const agent = await w.agent(w.answering);
    expect((await w.write(dana, 'Are you open on Friday?')).status).toBe(200);
    const [job, ...more] = await w.jobs(agent.id);
    expect(more).toEqual([]);
    const id = required(job).id;
    expect(job?.focus_record_id).toBe(record);
    expect(await w.holder(dana)).toBe(id);
    // The start carries the message, once.
    expect((await w.inbox(id)).map((event) => event.kind)).toEqual(['start']);

    await w.write(dana, 'And on Sunday?');
    const first = await w.run(id, [
      (turn) => {
        expect(turn.context?.match(/Are you open on Friday\?/g)).toHaveLength(1);
        expect(turn.context?.match(/And on Sunday\?/g)).toHaveLength(1);
        expect(turn.context).toContain('Dana Levi');
        expect(turn.context).toContain('free text until');
        return text(dana, 'Yes, both days.');
      },
      (turn) => {
        expect(result(turn)).toMatchObject({ sent: true, status: 'accepted' });
        return waits;
      },
    ]);
    expect(first.ended.state).toBe('waiting');
    expect(w.twilio.accepted).toMatchObject([
      { from: w.line.number, to: dana, body: 'Yes, both days.' },
    ]);
    await w.write(dana, 'Thanks!');
    expect(await w.jobs(agent.id)).toHaveLength(1);
    const next = await w.run(id, [
      (turn) => {
        expect(turn.context).toContain('You wrote to');
        expect(turn.context?.match(/Thanks!/g)).toHaveLength(1);
        return finish();
      },
    ]);
    expect(next.ended.state).toBe('done');
  });

  it('keeps a message it is sent twice once, also when its owner changed', async () => {
    const w = await whatsappWorld(db);
    const from = newPhone();
    const agent = await w.agent(w.answering);
    const sid = newSid();
    await Promise.all([w.write(from, 'Hello', { sid }), w.write(from, 'Hello', { sid })]);
    const [job] = await w.jobs(agent.id);
    expect(await w.messages(from)).toHaveLength(1);
    await w.agents.stop(w.caller, required(job).id);
    expect((await w.write(from, 'Hello', { sid })).status).toBe(200);
    expect(await w.jobs(agent.id)).toHaveLength(1);
    // The next message is new work, which takes the chat over.
    await w.write(from, 'Hello again');
    const [, next] = await w.jobs(agent.id);
    expect(await w.holder(from)).toBe(required(next).id);
  });

  it('refuses a request Twilio did not sign', async () => {
    const w = await whatsappWorld(db);
    const from = newPhone();
    expect((await w.write(from, 'Hello', { token: 'another-token' })).status).toBe(403);
    expect(await w.messages(from)).toEqual([]);
  });

  it('answers Twilio after the wake and not after a run', async () => {
    const w = await whatsappWorld(db);
    const from = newPhone();
    const agent = await w.agent(w.answering);
    const woken: (string | undefined)[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    setAgentWake(async (_workspace, assignment) => {
      woken.push(assignment);
      await held;
    });
    let answered = false;
    const response = w.write(from, 'Hello').then((r) => {
      answered = true;
      return r;
    });
    await expect.poll(() => woken.length).toBe(1);
    const [job] = await w.jobs(agent.id);
    expect(woken).toEqual([required(job).id]);
    expect(answered).toBe(false);
    release();
    expect((await response).status).toBe(200);
    expect(await db.owner`select 1 from job_runs where job_id=${required(job).id}`).toHaveLength(0);
  });

  it('wakes nothing and keeps nothing when it cannot be committed', async () => {
    const w = await whatsappWorld(db);
    const from = newPhone();
    const agent = await w.agent(w.answering);
    const woken: unknown[] = [];
    setAgentWake(async (...what) => void woken.push(what));
    const name = `refuse_${w.workspaceId.replaceAll('-', '')}`;
    await db.owner.unsafe(`create function ${name}() returns trigger language plpgsql as $$
      begin if new.workspace_id='${w.workspaceId}' then raise exception 'no'; end if; return new; end $$;
      create trigger ${name} before insert on job_threads for each row execute function ${name}()`);
    try {
      expect((await w.write(from, 'Hello')).status).toBe(500);
    } finally {
      await db.owner.unsafe(`drop trigger ${name} on job_threads; drop function ${name}()`);
    }
    expect(woken).toEqual([]);
    expect(await w.messages(from)).toEqual([]);
    expect(await w.jobs(agent.id)).toEqual([]);
  });

  it('shows a file as its kind with its caption', async () => {
    const w = await whatsappWorld(db);
    const from = newPhone();
    const agent = await w.agent(w.answering);
    await w.write(from, 'My form', { extra: { NumMedia: '1', MediaContentType0: 'image/jpeg' } });
    const id = required((await w.jobs(agent.id))[0]).id;
    expect((await w.inbox(id))[0]?.payload).toMatchObject({ text: '[photo] My form' });
  });
});

describe('who answers', () => {
  it('is nobody without an owner or a trigger, and the message is kept', async () => {
    const w = await whatsappWorld(db);
    const from = newPhone();
    const agent = await w.agent(w.channel());
    expect((await w.write(from, 'Hello')).status).toBe(200);
    expect(await w.jobs(agent.id)).toEqual([]);
    expect(await w.holder(from)).toBeUndefined();
    expect(await w.messages(from)).toMatchObject([{ direction: 'in', text: 'Hello' }]);
  });

  it('is nobody for a person who hides their number', async () => {
    const w = await whatsappWorld(db);
    const agent = await w.agent(w.answering);
    await w.write('IL.Abc123', 'Hello');
    expect(await w.jobs(agent.id)).toEqual([]);
    expect(await w.messages('IL.Abc123')).toHaveLength(1);
  });

  it('is a paused owner, which reads it when its agent is on again', async () => {
    const w = await whatsappWorld(db);
    const from = newPhone();
    const agent = await w.agent(w.answering);
    await w.write(from, 'Hello');
    const id = required((await w.jobs(agent.id))[0]).id;
    await w.agents.setState(w.caller, agent.id, { state: 'paused' });
    await w.write(from, 'Are you there?');
    expect((await w.inbox(id)).map((event) => event.kind)).toEqual(['start', 'message']);
    expect(await w.claim(id)).toBeUndefined();
    await w.agents.setState(w.caller, agent.id, { state: 'on' });
    await w.run(id, [
      (turn) => {
        expect(turn.context).toContain('Are you there?');
        return finish();
      },
    ]);
  });

  it('is the trigger of a paused agent, whose work begins when it is on again', async () => {
    const w = await whatsappWorld(db);
    const from = newPhone();
    const agent = await w.agent(w.answering);
    await w.agents.setState(w.caller, agent.id, { state: 'paused' });
    await w.write(from, 'Hello');
    const id = required((await w.jobs(agent.id))[0]).id;
    expect(await w.holder(from)).toBe(id);
    expect(await w.claim(id)).toBeUndefined();
    await w.agents.setState(w.caller, agent.id, { state: 'on' });
    expect((await w.run(id, [finish()])).ended.state).toBe('done');
  });

  it('keeps the reason of a start that is refused', async () => {
    const w = await whatsappWorld(db);
    const from = newPhone();
    const agent = await w.agent(w.answering);
    await db.owner`update workspace_members set role='viewer'
      where workspace_id=${w.workspaceId} and user_id=${w.ada.id}`;
    expect((await w.write(from, 'Hello')).status).toBe(200);
    await db.owner`update workspace_members set role='admin'
      where workspace_id=${w.workspaceId} and user_id=${w.ada.id}`;
    expect(await w.jobs(agent.id)).toEqual([]);
    expect(await w.messages(from)).toHaveLength(1);
    const { items } = await w.agents.triggerActivity(w.caller, agent.id);
    expect(items).toMatchObject([
      {
        trigger: { name: 'whatsapp' },
        from,
        assignmentId: null,
        reason: { code: 'member_access_lost' },
      },
    ]);
  });

  it('is no record in particular when two have the number', async () => {
    const w = await whatsappWorld(db);
    const from = newPhone();
    await w.person(from, 'Dana Levi');
    await w.person(from, 'Avi Levi');
    const agent = await w.agent(w.answering);
    await w.write(from, 'Hello');
    const [job] = await w.jobs(agent.id);
    expect(job?.focus_record_id).toBeNull();
    const [start] = await w.inbox(required(job).id);
    expect(start?.payload.records).toHaveLength(2);
  });
});

describe('an address', () => {
  it('has one owner when two assignments write to a person at once', async () => {
    const w = await whatsappWorld(db);
    const to = newPhone();
    const { id: templateId } = await w.template();
    const one = await w.agent(w.channel(), 'Reminders');
    const two = await w.agent(w.channel(), 'Billing');
    const ids = [
      await w.start(one.id, { goal: 'Remind them.' }),
      await w.start(two.id, { goal: 'Collect the payment.' }),
    ];
    const send = call('whatsapp_template_send', { to, templateId, variables: { 1: 'Dana' } });
    const outcomes: { error?: { code: string; owner?: unknown } }[] = [];
    await Promise.all(
      ids.map((id) =>
        w.run(id, [
          send,
          (turn) => {
            outcomes.push(result(turn));
            return finish();
          },
        ]),
      ),
    );
    expect(w.twilio.accepted).toHaveLength(1);
    const refused = required(outcomes.find((outcome) => outcome.error)).error;
    expect(refused).toMatchObject({
      code: 'address_owned',
      owner: {
        assignmentId: await w.holder(to),
        agent: expect.stringMatching(/Reminders|Billing/),
      },
    });
  });

  it('has one owner when the person writes as an assignment writes to them', async () => {
    const w = await whatsappWorld(db);
    const to = newPhone();
    const { id: templateId } = await w.template();
    const answering = await w.agent(w.answering, 'Front desk');
    const reminders = await w.agent(w.channel(), 'Reminders');
    const id = await w.start(reminders.id);
    const outcomes: unknown[] = [];
    await Promise.all([
      w
        .run(id, [
          call('whatsapp_template_send', { to, templateId, variables: { 1: 'Dana' } }),
          (turn) => {
            outcomes.push(result(turn));
            return waits;
          },
        ])
        .catch(() => undefined),
      w.write(to, 'Hello'),
    ]);
    const owner = await w.holder(to);
    const started = await w.jobs(answering.id);
    // Either the reminder went out first and the message is its answer, or the front desk has it.
    if (w.twilio.accepted.length) {
      expect(owner).toBe(id);
      expect(started).toEqual([]);
      expect((await w.inbox(id)).map((event) => event.kind)).toContain('message');
    } else {
      expect(owner).toBe(required(started[0]).id);
      expect(outcomes[0]).toMatchObject({ error: { code: 'address_owned' } });
    }
  });

  it('is told about between two agents, and a message passes from one to the other', async () => {
    const w = await whatsappWorld(db);
    const dana = newPhone();
    await w.person(dana);
    const front = await w.agent(w.answering, 'Front desk');
    await w.write(dana, 'Hello');
    const owner = required((await w.jobs(front.id))[0]).id;
    const billing = await w.agent(w.channel(), 'Billing');
    const id = await w.start(billing.id, { goal: 'Collect the payment.' });
    await w
      .run(id, [
        text(dana, 'Please pay.'),
        (turn) => {
          expectError(turn, 'address_owned');
          expect(result(turn).error).toMatchObject({ owner: { assignmentId: owner } });
          return call('assignment_message', { assignmentId: owner, text: 'They still owe 200.' });
        },
        (turn) => {
          expect(result(turn)).toEqual({ delivered: true });
          return waits;
        },
      ])
      .catch((error: Error) => expect(error.message).toMatch(/ended|asked/));
    await w.run(owner, [
      (turn) => {
        expect(turn.context).toContain('They still owe 200.');
        expect(turn.context).toContain('agent Billing');
        return finish();
      },
    ]);
  });
});

describe('a parent of two children', () => {
  it('is written to by the assignment of one, and hears the other through it', async () => {
    const w = await whatsappWorld(db);
    const parent = newPhone();
    const { id: templateId } = await w.template();
    const [noa, avi] = [await w.person(parent, 'Noa Levi'), await w.person(parent, 'Avi Levi')];
    const agent = await w.agent(w.channel(), 'Reminders');
    const first = await w.start(agent.id, { about: noa, goal: 'Remind about Noa.' });
    const second = await w.start(agent.id, { about: avi, goal: 'Remind about Avi.' });
    const send = call('whatsapp_template_send', {
      to: parent,
      templateId,
      variables: { 1: 'Dana' },
    });
    await w.run(first, [send, waits]);
    await w.run(second, [
      send,
      (turn) => {
        expectError(turn, 'address_owned');
        return call('assignment_message', { assignmentId: first, text: 'Avi is due too.' });
      },
      finish(),
    ]);
    await w.run(first, [
      (turn) => {
        expect(turn.context).toContain('Avi is due too.');
        return waits;
      },
    ]);
    // Free once the first is over.
    await w.agents.stop(w.caller, first);
    const third = await w.start(agent.id, { about: avi });
    await w.run(third, [send, waits]);
    expect(await w.holder(parent)).toBe(third);
  });
});

describe('the timeline', () => {
  const quiet = (phone: string) =>
    db.owner`update whatsapp_number_chats set log_at=clock_timestamp()-interval '1 second'
      where contact=${phone}`;
  const events = (workspaceId: string) =>
    db.owner<{ id: string; body: string; thread_id: string; label: string | null }[]>`
      select b.event_id as id,b.body,b.thread_id,r.label from event_bodies b
        join records r on r.id=b.event_id
      where b.workspace_id=${workspaceId} order by b.occurred_at,b.event_id`;

  it('logs a quiet chat once, also when two workers do it and nobody answered', async () => {
    const w = await whatsappWorld(db);
    const from = newPhone();
    await w.person(from);
    await w.write(from, 'Hello');
    await w.write(from, 'Anyone?');
    expect(await logQuietChats(w.sql, w.workspaceId)).toBe(0);
    await quiet(from);
    const logged = await Promise.all([
      logQuietChats(w.sql, w.workspaceId),
      logQuietChats(w.sql, w.workspaceId),
    ]);
    expect(logged.sort()).toEqual([0, 1]);
    const [event, ...more] = await events(w.workspaceId);
    expect(more).toEqual([]);
    expect(event?.body).toContain('Dana Levi: Hello');
    expect(event?.body).toContain('Anyone?');

    // What is said later is the next event of the same conversation.
    await w.write(from, 'Never mind');
    await quiet(from);
    await logQuietChats(w.sql, w.workspaceId);
    const both = await events(w.workspaceId);
    expect(both).toHaveLength(2);
    expect(new Set(both.map((entry) => entry.thread_id)).size).toBe(1);
    expect(both[1]?.body).not.toContain('Anyone?');
  });

  it('waits for a chat that somebody wrote in again', async () => {
    const w = await whatsappWorld(db);
    const from = newPhone();
    await w.write(from, 'Hello');
    await quiet(from);
    await w.write(from, 'One more thing');
    expect(await logQuietChats(w.sql, w.workspaceId)).toBe(0);
    expect(await events(w.workspaceId)).toEqual([]);
  });
});

describe('what a definition can name', () => {
  it('refuses a number that cannot be used, and says how to go on', async () => {
    const w = await whatsappWorld(db);
    const save = (definition: Partial<AgentDefinition>) => w.agent(definition);
    const refused = (code: string, message: string) =>
      expect.objectContaining({ code, message: expect.stringContaining(message) });
    await expect(save({ tools: ['whatsapp_send'], channels: {} })).rejects.toEqual(
      refused('whatsapp_number_required', 'Set channels.whatsapp'),
    );
    await expect(save(w.channel(randomUUID()))).rejects.toEqual(
      refused('channel_unavailable', 'no number with this ID'),
    );
    await db.owner`update customer_numbers set whatsapp=false where id=${w.line.id}`;
    await expect(save(w.channel())).rejects.toEqual(
      refused('channel_unavailable', `turned off on ${w.line.number}`),
    );
    expect(await w.agents.capabilities(w.caller)).toMatchObject({
      numbers: [{ id: w.line.id, whatsapp: false }],
      missing: [expect.stringContaining('None of the numbers has WhatsApp on')],
    });
  });

  it('says what a workspace without a number or a conversation type still needs', async () => {
    const w = await whatsappWorld(db);
    await db.owner`update workspaces set workspace_bindings=null where id=${w.workspaceId}`;
    await expect(w.agent(w.channel())).rejects.toMatchObject({
      code: 'conversation_type_required',
    });
    await db.owner`delete from customer_numbers where id=${w.line.id}`;
    const { missing } = await w.agents.capabilities(w.caller);
    expect(missing).toEqual([
      expect.stringContaining('no phone number'),
      expect.stringContaining('No conversation event type'),
    ]);
  });
});

describe('a number that moves', () => {
  it('leaves a message that comes again with the workspace that has it', async () => {
    const [a, b] = [await whatsappWorld(db), await whatsappWorld(db)];
    const other = await b.agent(b.channel(), 'Other');
    const from = newPhone();
    const sid = newSid();
    expect((await a.write(from, 'My results?', { sid })).status).toBe(200);
    await db.owner`update customer_numbers set unassigned_at=now(),unassigned_by=assigned_by
      where id=${a.line.id}`;
    const [moved] = await db.owner<{ id: string }[]>`insert into customer_numbers
        (workspace_id,number,provider,provider_id,assigned_by,whatsapp)
      select ${b.workspaceId},number,provider,provider_id,assigned_by,true
        from customer_numbers where id=${a.line.id} returning id`;
    await b.agents.saveVersion(b.caller, other.id, {
      definition: b.definition({
        ...b.answering,
        channels: { whatsapp: { numberId: required(moved).id } },
      }),
    });
    expect((await a.write(from, 'My results?', { sid })).status).toBe(200);
    expect(await b.messages(from)).toEqual([]);
    expect(await b.jobs(other.id)).toEqual([]);
    // A new one is the new workspace's.
    await a.write(from, 'Hello');
    expect(await b.messages(from)).toMatchObject([{ text: 'Hello' }]);
    expect(await b.jobs(other.id)).toHaveLength(1);
  });

  it('is found by its ID however that is written', async () => {
    const w = await whatsappWorld(db);
    const upper = { whatsapp: { numberId: w.line.id.toUpperCase() } };
    const agent = await w.agent({ ...w.answering, channels: upper });
    const from = newPhone();
    await w.write(from, 'Hi');
    const [job] = await w.jobs(agent.id);
    expect(await w.holder(from)).toBe(required(job).id);
    const { id: templateId } = await w.template();
    const second = await w.start(agent.id);
    await w.run(second, [
      call('whatsapp_template_send', { to: from, templateId, variables: { 1: 'Dana' } }),
      (turn) => {
        expectError(turn, 'address_owned');
        return finish();
      },
    ]);
  });

  it('is checked again when an agent is turned on or goes on after a pause', async () => {
    const w = await whatsappWorld(db);
    const turn = (whatsapp: boolean) =>
      setCustomerNumberWhatsApp(db.owner, w.line.number, whatsapp);
    const draft = await w.agents.create(w.caller, {
      name: 'Draft',
      definition: w.definition(w.answering),
    });
    const on = await w.agent(w.channel(), 'On');
    await w.agents.setState(w.caller, on.id, { state: 'paused' });
    await turn(false);
    for (const [id, state] of [
      [draft.id, 'draft'],
      [on.id, 'paused'],
    ] as const) {
      await expect(w.agents.setState(w.caller, id, { state: 'on' })).rejects.toMatchObject({
        code: 'channel_unavailable',
      });
      expect((await w.agents.get(w.caller, id)).state).toBe(state);
    }
    await turn(true);
    expect((await w.agents.setState(w.caller, on.id, { state: 'on' })).state).toBe('on');
  });

  it('is no longer an address of an assignment whose agent left it', async () => {
    const w = await whatsappWorld(db);
    const agent = await w.agent(w.answering);
    await w.write(newPhone(), 'Hi');
    const id = required((await w.jobs(agent.id))[0]).id;
    expect((await w.agents.getAssignment(w.caller, id)).addresses).toHaveLength(1);
    const next = await w.addNumber();
    await w.agents.saveVersion(w.caller, agent.id, {
      definition: w.definition(w.channel(next.id)),
    });
    expect((await w.agents.getAssignment(w.caller, id)).addresses).toEqual([]);
    await w.run(id, [
      call('wait', { for: 'reply', note: 'Waiting.' }),
      (turn) => {
        expectError(turn, 'wait_without_wake');
        return finish();
      },
    ]);
  });
});

it('passes messages between two agents that write to each other at once', async () => {
  const w = await whatsappWorld(db);
  const ids = [
    await w.start((await w.agent({}, 'One')).id),
    await w.start((await w.agent({}, 'Two')).id),
  ] as [string, string];
  for (let round = 0; round < 5; round++) {
    const sends = await Promise.all(
      ids.map(async (id, index) => {
        await w.agents.messageAssignment(w.caller, id, {
          text: 'Go on.',
          idempotencyKey: `round-${round}`,
        });
        const session = required(await w.claim(id));
        await session.open();
        const saved = await session.save({
          calls: [
            {
              tool: 'assignment_message',
              input: { assignmentId: required(ids[1 - index]), text: `Round ${round}` },
            },
          ],
        });
        if (saved.ended) throw new Error('the answer was not saved');
        return { session, actionId: required(saved.calls[0]).actionId };
      }),
    );
    const results = await Promise.all(
      sends.map(({ session, actionId }) => w.runtime.carry(session.lease, actionId)),
    );
    expect(results.map(({ output }) => output)).toEqual([{ delivered: true }, { delivered: true }]);
    for (const { session } of sends) await w.engine.fail(session.lease, 'run_no_ending');
    await db.owner`update job_runs set state='failed' where job_id=any(${ids}::uuid[])
      and state in ('leased','retry_due')`;
    await db.owner`update jobs set retry_after=null,failing_since=null,next_run_at=clock_timestamp()
      where id=any(${ids}::uuid[])`;
  }
  for (const id of ids)
    expect((await w.inbox(id)).filter(({ kind }) => kind === 'peer')).toHaveLength(5);
}, 60_000);
