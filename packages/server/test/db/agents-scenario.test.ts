import { describe, expect, it } from 'vitest';
import { createRecord, readRecord } from '../../src/records/service.js';
import { agentWorld, call, finish, MAIL_PROVIDERS, required, result } from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';

/**
 * The end-to-end scenario of agents-rebuild-step-1 §11, with a scripted model
 * and a mail provider that records what it accepted. Once per adapter.
 */
const db = useTestDatabase();
const DANA = 'dana@example.test';

describe.each(MAIL_PROVIDERS)('an assignment from start to finish (%s)', (provider) => {
  it('sends, waits, reads the reply, writes, asks and finishes', async () => {
    const w = await agentWorld(db, provider);
    const dana = (
      await createRecord(w.sql, w.caller, 'person', {
        name: { first: 'Dana', last: 'Levi' },
        emails: DANA,
      })
    ).record.id;
    const agent = await w.agent();
    const id = await w.start(agent.id, { goal: 'Ask Dana how the visit went.', about: dana });

    // Run 1: an email, a wake-up in three days, and a wait for the reply.
    let wakeupId = '';
    const first = await w.run(id, [
      (turn) => {
        expect(turn.context).toContain('Ask Dana how the visit went.');
        expect(turn.context).toContain('Dana Levi');
        expect(turn.system).toContain('You follow up with patients of the clinic.');
        return call('email_send', { to: [DANA], subject: 'Your visit', text: 'How did it go?' });
      },
      (turn) => {
        expect(result(turn)).toMatchObject({ sent: true });
        return call('wakeup_set', { inMinutes: 3 * 24 * 60, reason: 'No reply from Dana yet.' });
      },
      (turn) => {
        wakeupId = String(result(turn).id);
        return call('wait', { for: 'reply', note: 'Waiting for Dana.' });
      },
    ]);
    expect(first.ended).toEqual({ state: 'waiting', retrying: false });
    expect(w.mail.accepted).toHaveLength(1);
    const sent = required(w.mail.accepted[0]);
    expect(sent).toMatchObject({ to: [DANA], subject: 'Your visit', body: 'How did it go?' });
    expect((await w.job(id)).send_count).toBe(1);
    // Nothing is due until the wake-up.
    expect(await w.claim(id)).toBeUndefined();

    // The reply arrives on the thread the send started.
    const reply = await w.deliver({
      threadId: sent.threadId,
      from: DANA,
      text: 'It went well, thanks!',
    });
    expect(reply).toMatchObject({ owner: id, delivered: true });

    // Run 2: the agent reads the reply, writes a field and asks a member.
    const second = await w.run(id, [
      (turn) => {
        expect(turn.context).toContain('It went well, thanks!');
        expect(turn.context).toContain('How did it go?');
        expect(turn.context).toContain(`Pending wake-up ${wakeupId}`);
        return call('upsert_record', {
          object: 'person',
          id: dana,
          values: { jobTitle: 'Happy patient' },
        });
      },
      (turn) => {
        expect(result(turn).error).toBeUndefined();
        return call('ask', {
          question: 'Should I offer Dana a follow-up visit?',
          options: ['Yes', 'No'],
        });
      },
    ]);
    expect(second.ended).toEqual({ state: 'needs_you', retrying: false });
    const record = await readRecord(w.sql, w.caller, dana);
    expect(JSON.stringify(record)).toContain('Happy patient');

    // The member reads the question from the assignment and answers it.
    const detail = await w.agents.getAssignment(w.caller, id);
    expect(detail.state).toBe('needs_you');
    const question = required(detail.openItems.questions[0]);
    expect(question).toMatchObject({
      question: 'Should I offer Dana a follow-up visit?',
      options: ['Yes', 'No'],
      recipient: { id: w.ada.id, name: 'Ada Admin' },
    });
    expect(detail.openItems.wakeups.map((wake) => wake.id)).toEqual([wakeupId]);
    await w.agents.answer(w.caller, id, question.id, { option: 'No' });

    // Run 3: the answer arrives and the agent finishes.
    const third = await w.run(id, [
      (turn) => {
        expect(turn.context).toContain('answered your question');
        expect(turn.context).toContain('No');
        return finish('Dana is happy. No follow-up visit.');
      },
    ]);
    expect(third.ended).toEqual({ state: 'done', retrying: false });

    const done = await w.agents.getAssignment(w.caller, id);
    expect(done).toMatchObject({
      state: 'done',
      outcome: 'Dana is happy. No follow-up visit.',
      about: { id: dana, label: 'Dana Levi' },
      agentName: 'Follow-up',
    });
    // Finishing cancelled the wake-up and released the thread.
    expect(done.openItems.wakeups).toEqual([]);
    const [wakeup] =
      await w.owner`select cancelled_at,fired_at from assignment_wakeups where id=${wakeupId}`;
    expect(wakeup?.cancelled_at).not.toBeNull();
    expect(wakeup?.fired_at).toBeNull();
    const later = await w.deliver({ threadId: sent.threadId, from: DANA, text: 'One more thing.' });
    expect(later.delivered).toBe(false);

    // The action log, in order, and the runs.
    const log = await w.agents.actions(w.caller, id);
    expect(log.items.map((action) => [action.tool, action.status]).reverse()).toEqual([
      ['email_send', 'done'],
      ['wakeup_set', 'done'],
      ['wait', 'done'],
      ['upsert_record', 'done'],
      ['ask', 'done'],
      ['finish', 'done'],
    ]);
    const runs = await w.agents.runs(w.caller, id);
    expect(
      runs.items
        .map((run) => [run.number, run.state, run.ending?.kind, run.modelAnswers])
        .reverse(),
    ).toEqual([
      [1, 'settled', 'wait', 3],
      [2, 'settled', 'ask', 2],
      [3, 'settled', 'finish', 1],
    ]);
    expect(runs.items.every((run) => run.modelUsd > 0)).toBe(true);
    // Nothing reached the provider twice.
    expect(w.mail.requests).toHaveLength(1);
  });
});
