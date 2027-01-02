import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { localTools } from '../../src/agents/local-tools.js';
import { jobModelWorker } from '../../src/agents/model-actions.js';
import { jobRules } from '../../src/agents/rules.js';
import { RUN_ANSWERS } from '../../src/agents/run.js';
import type { Caller } from '../../src/caller.js';
import type { Sql } from '../../src/db/client.js';
import { inWorkspace } from '../../src/db/tx.js';
import { AppError } from '../../src/errors.js';
import {
  reserveJobAction,
  resolveJobAction,
  submitJobAction,
} from '../../src/job-runtime/actions.js';
import { lockJobConfiguration, lockPlanRouting } from '../../src/job-runtime/delivery.js';
import { abandonDispatches, lockJob } from '../../src/job-runtime/state.js';
import type { JobRun } from '../../src/job-runtime/types.js';
import { cancelWatch } from '../../src/job-runtime/watches.js';
import { createRecord, deleteRecord, mergeRecord, patchRecord } from '../../src/records/service.js';
import { getSchema } from '../../src/schema/compiled.js';
import {
  type AgentWorld,
  agentWorld,
  call,
  expectError,
  finish,
  MAIL_PROVIDERS,
  type ModelTurn,
  required,
  result,
} from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';
import { addMember } from '../helpers/members.js';

/**
 * What a run guarantees (agents-rebuild-step-1 §11), with a scripted model
 * and a mail provider that records what it accepted. The five crash cases
 * are in agent-crash-recovery.test.ts, where each worker is its own process.
 */
vi.stubEnv('RETAINER_AGENTS', 'true');
const db = useTestDatabase();
const DANA = 'dana@example.test';
const DANA_HOME = 'dana.home@example.test';

const dana = async (w: AgentWorld, emails: unknown = DANA) =>
  (await createRecord(w.sql, w.caller, 'person', { name: { first: 'Dana', last: 'Levi' }, emails }))
    .record.id;
const updateRecord = (sql: Sql, caller: Caller, id: string, values: Record<string, unknown>) =>
  patchRecord(sql, caller, id, { values });
const send = (text: string, to = DANA) =>
  call('email_send', { to: [to], subject: 'Your visit', text });
const waitFor = (what: 'wakeup' | 'watch' | 'reply' | 'answer') =>
  call('wait', { for: what, note: `Waiting for a ${what}.` });
const code = (error: unknown) => (error instanceof AppError ? error.code : String(error));

/** A worker that died: its lease is over, and the assignment is due again. */
const loseWorker = (w: AgentWorld, runId: string) =>
  w.owner`update job_runs set lease_until=clock_timestamp()-interval '1 second',
    effects_until=clock_timestamp()-interval '1 second' where id=${runId}`;

it('recovers a committed batch prefix and only applies outstanding items', async () => {
  const w = await agentWorld(db);
  const agent = await w.agent({ tools: ['upsert_records'] });
  const id = await w.start(agent.id, { goal: 'Recover a batch.' });
  const first = required(await w.claim(id));
  await first.open();
  const answer = call('upsert_records', {
    items: ['First', 'Second'].map((title) => ({
      object: 'person',
      values: { name: { first: title } },
    })),
  });
  const saved = await first.save(answer);
  if (saved.ended) throw new Error('missing batch');
  const actionId = required(saved.calls[0]).actionId;
  const one = await createRecord(w.sql, w.caller, 'person', { name: { first: 'First' } });
  // A worker lost after the first transaction, before it returned the item to the loop.
  await w.owner`update job_actions set result=${w.owner.json({ results: [{ id: one.id }] })} where id=${actionId}`;
  await loseWorker(w, first.lease.runId);
  const [checkpoint] = await w.actions(id);
  expect(checkpoint?.result).toEqual({ results: [{ id: one.id }] });
  const second = required(await w.claim(id));
  await second.open();
  const [action] = await w.actions(id);
  expect(action).toMatchObject({
    status: 'done',
    result: { results: [{ id: one.id }, { id: expect.any(String) }] },
  });
  const ids = (required(action).result as { results: { id: string }[] }).results.map(
    (item) => item.id,
  );
  expect(new Set(ids).size).toBe(2);
  expect(
    await w.owner`select id from records where workspace_id=${w.workspaceId} and id=any(${ids}::uuid[])`,
  ).toHaveLength(2);
});

it('records a provider-only answer once and shows its evidence to a replacement', async () => {
  const w = await agentWorld(db);
  const agent = await w.agent({ tools: ['web_search', 'web_fetch'] });
  const id = await w.start(agent.id, { goal: 'Find Acme.' });
  const first = required(await w.claim(id));
  await first.open();
  if (!('tools' in first.load)) throw new Error('missing tools');
  const step = {
    number: 1,
    seq: first.load.seq,
    calls: [],
    web: [
      {
        name: 'web_search' as const,
        input: { query: 'Acme' },
        output: 'Public result in Portland',
      },
    ],
    usage: { webSearches: 2 },
  };
  expect(await w.runtime.save(first.lease, step)).toEqual({ calls: [] });
  expect(await w.runtime.save(first.lease, step)).toEqual({ calls: [] });
  expect(await w.actions(id)).toMatchObject([{ tool: 'web_search', status: 'done' }]);
  const [run] =
    await w.owner`select model_usd::float as cost,model_answers as answers from job_runs where id=${first.lease.runId}`;
  expect(run).toMatchObject({ cost: 0.02, answers: 1 });
  await w.owner`update job_runs set lease_until=clock_timestamp()-interval '1 second' where id=${first.lease.runId}`;
  const next = required(await w.claim(id));
  await next.open();
  expect(next.turns[0]?.context).toContain('Public result in Portland');
  expect(await w.actions(id)).toHaveLength(1);
});

it('renews a short lease only for its current worker and recovers before the effects deadline', async () => {
  const w = await agentWorld(db);
  const agent = await w.agent();
  const id = await w.start(agent.id, { goal: 'Check recovery.' });
  const first = required(await w.claim(id));
  const shorten = () =>
    w.owner`update job_runs set lease_until=clock_timestamp()+interval '10 seconds' where id=${first.lease.runId}`;
  await shorten();
  await w.runtime.heartbeat(first.lease);
  const [row] =
    await w.owner`select lease_until>now()+interval '100 seconds' and lease_until<=now()+interval '121 seconds' as live,effects_until>now()+interval '13 minutes' as long from job_runs where id=${first.lease.runId}`;
  expect(row).toMatchObject({ live: true, long: true });
  await w.owner`update job_runs set lease_until=clock_timestamp()-interval '1 second' where id=${first.lease.runId}`;
  const [replacement, stale] = await Promise.allSettled([
    w.claim(id),
    w.runtime.heartbeat(first.lease),
  ]);
  expect(stale.status).toBe('rejected');
  if (replacement.status === 'rejected') throw replacement.reason;
  const current = required(replacement.value);
  expect(current.lease.fence).not.toBe(first.lease.fence);
  await w.runtime.heartbeat(current.lease);
  await expect(w.runtime.heartbeat(first.lease)).rejects.toThrow();
});

it('reads a settled report once across retries and filters by agent', async () => {
  const w = await agentWorld(db, MAIL_PROVIDERS[0]);
  const agent = await w.agent();
  const other = await w.agent();
  const id = await w.start(agent.id, { goal: 'Report changes.' });
  const session = required(await w.claim(id));
  await session.open();
  const report = call('post_update', {
    text: `Three new leads. https://example.test/p/${'x'.repeat(43)}`,
  });
  const saved = await session.save(report);
  if (saved.ended) throw new Error('report was not reserved');
  const action = required(saved.calls[0]).actionId;
  expect(await session.save(report)).toMatchObject({ calls: [{ actionId: action }] });
  await w.runtime.carry(session.lease, action);
  await w.runtime.carry(session.lease, action);
  const page = await w.agents.updates(w.caller, { agent: agent.id });
  expect(page.items).toEqual([
    expect.objectContaining({
      text: 'Three new leads. https://example.test/p/…',
      assignmentId: id,
      agentId: agent.id,
    }),
  ]);
  expect((await w.agents.updates(w.caller, { agent: other.id })).items).toEqual([]);
  expect((await w.agents.updates(w.caller)).items).toEqual(page.items);
});

/** Starts an assignment about Dana and sends her one email, which she may answer. */
async function withThread(w: AgentWorld, agentId?: string) {
  const person = await dana(w);
  const agent = agentId ?? (await w.agent()).id;
  const id = await w.start(agent, { about: person });
  await w.run(id, [send('How did it go?'), waitFor('reply')]);
  const sent = required(w.mail.accepted.at(-1));
  return { id, person, agent, threadId: sent.threadId };
}

describe.each(MAIL_PROVIDERS)('sends, replies, addresses and recovery (%s)', (provider) => {
  it('does not dispatch a saved send once the stop rule matches', async () => {
    const w = await agentWorld(db, provider);
    const schema = await inWorkspace(w.sql, w.workspaceId, (tx) => getSchema(tx, w.workspaceId));
    const type = required(schema.objectsByName.get('person'));
    const key = required(type.fieldsByName.get('jobTitle')).key;
    const agent = await w.agent({
      stop: { objectTypeId: type.id, filter: { [key]: { eq: 'Do not contact' } } },
    });
    const person = await dana(w);
    const id = await w.start(agent.id, { about: person });

    // Run 1 saves the send and its worker dies before dispatching it.
    const first = required(await w.claim(id));
    expect(await first.open()).toBeUndefined();
    const saved = await first.save(send('How did it go?'));
    expect(saved.ended).toBeUndefined();
    await loseWorker(w, first.lease.runId);

    // The stop rule matches before the next worker picks the send up.
    await updateRecord(w.sql, w.caller, person, { jobTitle: 'Do not contact' });
    // The claim itself checks the rule: the assignment stops and no run starts.
    expect(await w.claim(id)).toBeUndefined();
    expect(w.mail.requests).toEqual([]);
    const [action] = await w.actions(id);
    expect(action).toMatchObject({ tool: 'email_send', status: 'failed' });
    expect(await w.agents.getAssignment(w.caller, id)).toMatchObject({
      state: 'stopped',
      reason: 'stop_rule',
    });

    // The rule matching in the middle of a run: the send is refused at dispatch.
    await updateRecord(w.sql, w.caller, person, { jobTitle: 'Patient' });
    const other = await w.start(agent.id, { about: person });
    const session = required(await w.claim(other));
    await session.open();
    const reserved = await session.save(send('How did it go?'));
    if (reserved.ended) throw new Error('the answer was not saved');
    await updateRecord(w.sql, w.caller, person, { jobTitle: 'Do not contact' });
    // At the queue's final grant, two concurrent attempts must refund only once.
    const grant = () =>
      inWorkspace(w.sql, w.workspaceId, (tx) =>
        submitJobAction(tx, session.lease, required(reserved.calls[0]).actionId, {}, jobRules),
      );
    const grants = await Promise.all([grant(), grant()]);
    for (const action of grants)
      expect(action).toMatchObject({
        status: 'failed',
        error_code: 'stop_rule',
        dispatchGranted: false,
      });
    const carried = await w.runtime.carry(session.lease, required(reserved.calls[0]).actionId);
    expect(carried.output).toMatchObject({ error: { code: 'stopped' } });
    expect(w.mail.requests).toEqual([]);
    const [refused] = await w.actions(other);
    expect(refused).toMatchObject({ status: 'failed', error_code: 'stop_rule' });
    expect((await w.job(other)).send_count).toBe(0);
  });

  it('saves a retried answer once: same actions, one charge, one model answer', async () => {
    const w = await agentWorld(db, provider);
    const id = await w.start((await w.agent()).id, { about: await dana(w) });
    const session = required(await w.claim(id));
    await session.open();
    const answer = send('How did it go?');

    // The response to the first save is lost, so the role sends it again. Twice at once, too.
    const first = await session.save(answer);
    const [second, third] = await Promise.all([session.save(answer), session.save(answer)]);
    const ids = (saved: typeof first) => (saved.ended ? [] : saved.calls.map((c) => c.actionId));
    expect(ids(first)).toHaveLength(1);
    expect(ids(second)).toEqual(ids(first));
    expect(ids(third)).toEqual(ids(first));

    expect(await w.actions(id)).toHaveLength(1);
    expect((await w.job(id)).send_count).toBe(1);
    const [run] = await w.owner`select model_answers,model_usd::float8 as usd from job_runs
      where id=${session.lease.runId}`;
    expect(run?.model_answers).toBe(1);
    // 1,000 input and 100 output tokens of Sonnet, counted once.
    expect(run?.usd).toBeCloseTo(0.003, 6);

    // A different answer under the same number is not the same answer.
    await expect(session.save(send('Something else'))).resolves.toMatchObject({
      ended: { state: 'running' },
    });
    expect(w.mail.requests).toEqual([]);
  });

  it('shows the second step an email that arrived after the claim', async () => {
    const w = await agentWorld(db, provider);
    const { id, threadId } = await withThread(w);
    await w.agents.messageAssignment(w.caller, id, { text: 'Any news?', idempotencyKey: 'n1' });

    const session = required(await w.claim(id));
    await session.open();
    expect(required(session.turns[0]).context).toContain('Any news?');
    // The reply lands while the model is thinking about its first step.
    const reply = await w.deliver({ threadId, from: DANA, text: 'It went well, thanks!' });
    expect(reply).toMatchObject({ owner: id, delivered: true });

    expect(
      await session.answer(call('notes_update', { notes: 'Ada asked for news.' })),
    ).toBeUndefined();
    expect(required(session.turns[1]).events).toContain('It went well, thanks!');
    expect(await session.answer(waitFor('reply'))).toEqual({ state: 'waiting', retrying: false });

    // The run that read the email settled it: nothing is due again.
    expect(await w.claim(id)).toBeUndefined();
    expect((await w.job(id)).next_run_at).toBeNull();
    expect((await w.inbox(id)).every((event) => event.consumed)).toBe(true);
  });

  it('ignores a saved ending when the run that recovers it holds a new message', async () => {
    const w = await agentWorld(db, provider);
    const { id, threadId } = await withThread(w);
    await w.agents.messageAssignment(w.caller, id, { text: 'Close this.', idempotencyKey: 'n1' });

    const first = required(await w.claim(id));
    await first.open();
    await first.save(finish('Closed as asked.'));
    // The worker dies before the ending settles, and Dana writes in the meantime.
    await loseWorker(w, first.lease.runId);
    await w.deliver({ threadId, from: DANA, text: 'Wait, one more question.' });

    const second = required(await w.claim(id));
    expect(await second.open()).toBeUndefined();
    expect((await w.job(id)).state).toBe('running');
    const turn = required(second.turns[0]);
    expect(turn.context).toContain('Wait, one more question.');
    expect(turn.context).toContain('"code":"unread_events"');
    const [stale] = (await w.actions(id)).filter((action) => action.tool === 'finish');
    expect(stale).toMatchObject({ status: 'failed', error_code: 'unread_events' });

    expect(await second.answer(finish('Answered the last question.'))).toMatchObject({
      state: 'done',
    });
    expect((await w.agents.getAssignment(w.caller, id)).outcome).toBe(
      'Answered the last question.',
    );
  });

  it('does not end beside a call that failed, and asks the model again', async () => {
    const w = await agentWorld(db, provider);
    const id = await w.start((await w.agent()).id, { about: await dana(w) });
    w.mail.mode = 'reject';
    const done = await w.run(id, [
      {
        calls: [
          { tool: 'email_send', input: { to: [DANA], subject: 'Hi', text: 'Hello' } },
          { tool: 'finish', input: { outcome: 'Sent the email.' } },
        ],
      },
      (turn) => {
        expectError(turn, 'provider_rejected', 0);
        expectError(turn, 'ending_with_failed_call', 1);
        return finish('The email could not be sent.');
      },
    ]);
    expect(done.ended.state).toBe('done');
    expect((await w.agents.getAssignment(w.caller, id)).outcome).toBe(
      'The email could not be sent.',
    );
  });

  it('holds every send to a person while one to them is unknown', async () => {
    const w = await agentWorld(db, provider);
    const person = await dana(w, { primary: DANA, additional: [DANA_HOME] });
    const id = await w.start((await w.agent()).id, { about: person });

    // The provider takes the email and its answer is lost.
    w.mail.mode = 'lose';
    let unknown = '';
    const first = await w.run(id, [
      send('How did it go?'),
      (turn) => {
        expectError(turn, 'effect_unresolved');
        unknown = required(turn.actionIds[0]);
        w.mail.mode = 'accept';
        // Reworded, and to her other address: both are the same person.
        return {
          calls: [
            {
              tool: 'email_send',
              input: { to: [DANA], subject: 'Checking in', text: 'Was it OK?' },
            },
            { tool: 'email_send', input: { to: [DANA_HOME], subject: 'Hello', text: 'Hi Dana' } },
          ],
        };
      },
      (turn) => {
        expectError(turn, 'effect_unresolved', 0);
        expectError(turn, 'effect_unresolved', 1);
        return call('ask', { question: 'Did my email to Dana arrive?' });
      },
    ]);
    expect(first.ended.state).toBe('needs_you');
    expect(w.mail.requests).toEqual([unknown]);

    // A later run is held too, and the unknown send is in its open items.
    const detail = await w.agents.getAssignment(w.caller, id);
    expect(detail.openItems.unknownActions.map((action) => action.id)).toEqual([unknown]);
    await w.agents.answer(w.caller, id, required(detail.openItems.questions[0]).id, {
      text: 'I do not know.',
    });
    const second = await w.run(id, [
      (turn) => {
        expect(turn.context).toContain(`UNKNOWN result: action ${unknown}`);
        return send('Third wording');
      },
      (turn) => {
        expectError(turn, 'effect_unresolved');
        return call('ask', { question: 'Please check whether my email to Dana arrived.' });
      },
    ]);
    expect(second.ended.state).toBe('needs_you');
    expect(w.mail.requests).toEqual([unknown]);

    // A member settles it: it did not arrive. The assignment learns once and may send.
    const settled = await w.agents.resolveAction(w.caller, id, unknown, { outcome: 'not_done' });
    expect(settled).toMatchObject({ actionId: unknown, status: 'failed' });
    expect((await w.inbox(id)).filter((event) => event.kind === 'resolved')).toHaveLength(1);
    const third = await w.run(id, [
      (turn) => {
        expect(turn.context).toContain('An action you were waiting on is settled');
        return send('How did it go?');
      },
      (turn) => {
        expect(result(turn)).toMatchObject({ sent: true });
        return finish();
      },
    ]);
    expect(third.ended.state).toBe('done');
    expect(w.mail.accepted.map((mail) => mail.body)).toEqual(['How did it go?', 'How did it go?']);
  });

  it('gives a thread to one assignment when two reply to it at once', async () => {
    const w = await agentWorld(db, provider);
    const agent = await w.agent();
    // An email nobody owns: it stays a conversation and starts no run (§7).
    const incoming = await w.deliver({ threadId: 'thread-open', from: DANA, text: 'Can I book?' });
    expect(incoming).toMatchObject({ owner: null, delivered: false });

    const [a, b] = await Promise.all([w.start(agent.id), w.start(agent.id)]);
    const [first, second] = [required(await w.claim(a)), required(await w.claim(b))];
    await Promise.all([first.open(), second.open()]);
    const reply = call('email_reply', { replyTo: incoming.eventId, text: 'Yes, tomorrow at 10.' });
    await Promise.all([first.answer(reply), second.answer(reply)]);

    const results = [first, second].map((session) => result(required(session.turns.at(-1))));
    const refused = results.filter((entry) => entry.error?.code === 'address_owned');
    expect(refused).toHaveLength(1);
    expect(results.filter((entry) => entry.sent === true)).toHaveLength(1);
    const winner = results[0]?.sent ? a : b;
    expect(required(refused[0]).error).toMatchObject({ owner: { assignmentId: winner } });
    expect(w.mail.accepted).toHaveLength(1);
    expect(required(w.mail.accepted[0])).toMatchObject({ threadId: 'thread-open', to: [DANA] });

    // The next email on the thread reaches its owner only.
    const next = await w.deliver({ threadId: 'thread-open', from: DANA, text: 'See you then.' });
    expect(next).toMatchObject({ owner: winner, delivered: true });
  });

  it('appends one event for a provider delivery that arrives twice', async () => {
    const w = await agentWorld(db, provider);
    const { id, threadId } = await withThread(w);
    const first = await w.deliver({ threadId, from: DANA, text: 'It went well.', id: 'mail-1' });
    const again = await w.deliver({ threadId, from: DANA, text: 'It went well.', id: 'mail-1' });
    expect(again.eventId).toBe(first.eventId);
    const messages = (await w.inbox(id)).filter((event) => event.kind === 'message');
    expect(messages).toHaveLength(1);
    expect(required(messages[0]).payload).toMatchObject({
      eventId: first.eventId,
      address: { provider, providerThreadId: threadId },
    });
  });

  it('refuses a worker whose lease expired, to dispatch and to settle', async () => {
    const w = await agentWorld(db, provider);
    const id = await w.start((await w.agent()).id, { about: await dana(w) });
    const stale = required(await w.claim(id));
    await stale.open();
    const saved = await stale.save({
      calls: [
        { tool: 'email_send', input: { to: [DANA], subject: 'Hi', text: 'Hello' } },
        { tool: 'finish', input: { outcome: 'Sent.' } },
      ],
    });
    if (saved.ended) throw new Error('the answer was not saved');
    const [mail, ending] = saved.calls.map((entry) => entry.actionId);
    await loseWorker(w, stale.lease.runId);
    const fresh = required(await w.claim(id));
    expect(fresh.lease.fence).not.toBe(stale.lease.fence);

    await expect(w.runtime.carry(stale.lease, required(mail))).rejects.toSatisfy(
      (error) => code(error) === 'stale_lease',
    );
    await expect(w.runtime.carry(stale.lease, required(ending))).rejects.toSatisfy(
      (error) => code(error) === 'stale_lease',
    );
    await expect(stale.save(finish())).rejects.toSatisfy((error) => code(error) === 'stale_lease');
    expect(w.mail.requests).toEqual([]);
    expect((await w.job(id)).state).toBe('running');

    // The worker that holds the lease carries the saved answer out, once.
    expect(await fresh.open()).toEqual({ state: 'done', retrying: false });
    expect(w.mail.requests).toEqual([mail]);
  });

  it('recovers a lost send by lookup, by a repeated key, or leaves it unknown', async () => {
    for (const can of [
      { lookup: true, repeatKey: false },
      { lookup: false, repeatKey: true },
      { lookup: false, repeatKey: false },
    ]) {
      const w = await agentWorld(db, provider, can);
      const id = await w.start((await w.agent()).id, { about: await dana(w) });
      const first = required(await w.claim(id));
      await first.open();
      const saved = await first.save(send('How did it go?'));
      if (saved.ended) throw new Error('the answer was not saved');
      const actionId = required(saved.calls[0]).actionId;
      // The provider takes the send and the worker dies before it records the answer.
      w.mail.mode = 'crash';
      w.mail.crashed = () => loseWorker(w, first.lease.runId);
      await expect(w.runtime.carry(first.lease, actionId)).rejects.toThrow('the worker was killed');
      expect(w.mail.accepted).toHaveLength(1);

      const second = required(await w.claim(id));
      expect(await second.open()).toBeUndefined();
      const [action] = await w.actions(id);
      const context = required(second.turns[0]).context;
      if (can.lookup || can.repeatKey) {
        expect(action?.status).toBe('done');
        expect(context).not.toContain('UNKNOWN result');
      } else {
        // Neither is possible: it stays unknown, and a person or a receipt settles it.
        expect(action?.status).toBe('unknown');
        expect(context).toContain(`UNKNOWN result: action ${actionId}`);
      }
      // One email reached Dana in every case: a repeat carries the same key.
      expect(w.mail.accepted).toHaveLength(1);
      expect(w.mail.requests).toHaveLength(can.repeatKey ? 2 : 1);
      expect(new Set(w.mail.requests)).toEqual(new Set([actionId]));
      expect((await w.job(id)).send_count).toBe(1);
    }
  });
});

describe('one at a time', () => {
  it('lets one of two workers claim an assignment', async () => {
    const w = await agentWorld(db);
    const id = await w.start((await w.agent()).id);
    const claims = await Promise.all(
      Array.from({ length: 6 }, () => w.engine.claim(w.workspaceId, id, 'agent')),
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
    // A job's worker never takes it.
    expect(await w.engine.claim(w.workspaceId, id, 'plan')).toBeNull();
  });

  it('keeps one live assignment per record when two start at once', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent();
    const person = await dana(w);
    const starts = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        w.agents.start(w.caller, agent.id, {
          goal: 'Follow up.',
          about: person,
          key: 'record',
          idempotencyKey: `start-${index}`,
        }),
      ),
    );
    expect(new Set(starts.map((receipt) => receipt.assignment.id)).size).toBe(1);
    expect(starts.filter((receipt) => receipt.created)).toHaveLength(1);
    const live = await w.owner`select id from jobs where plan_id=${agent.id}`;
    expect(live).toHaveLength(1);

    // Without the key every start is a new assignment, and a repeated key is the same start.
    const other = await w.agents.start(w.caller, agent.id, {
      goal: 'Something else.',
      about: person,
      idempotencyKey: 'free',
    });
    expect(other).toMatchObject({ created: true });
    const again = await w.agents.start(w.caller, agent.id, {
      goal: 'Something else.',
      about: person,
      idempotencyKey: 'free',
    });
    expect(again).toMatchObject({ created: false, assignment: { id: other.assignment.id } });

    // Once the keyed one ends, the record can have another.
    await w.agents.stop(w.caller, required(starts[0]).assignment.id);
    const next = await w.agents.start(w.caller, agent.id, {
      goal: 'Follow up.',
      about: person,
      key: 'record',
      idempotencyKey: 'later',
    });
    expect(next.created).toBe(true);
  });
});

describe('endings', () => {
  it('does not end over an event that arrived after the last step', async () => {
    const w = await agentWorld(db);
    const id = await w.start((await w.agent()).id);
    const session = required(await w.claim(id));
    await session.open();
    const saved = await session.save(finish('Nothing to do.'));
    if (saved.ended) throw new Error('the answer was not saved');
    // A member writes between the model's answer and its ending.
    await w.agents.messageAssignment(w.caller, id, { text: 'Wait for me.', idempotencyKey: 'n1' });

    const carried = await w.runtime.carry(session.lease, required(saved.calls[0]).actionId);
    expect(carried.ended).toBeUndefined();
    expect(carried.output).toMatchObject({ error: { code: 'unread_events' } });
    expect((await w.job(id)).state).toBe('running');
    const next = await w.runtime.next(session.lease, session.seq);
    if (next.ended || next.pending) throw new Error('the run ended');
    expect(next.events).toContain('Wait for me.');
    session.seq = next.seq;
    session.number++;
    expect(await session.answer(finish('Ada asked me to wait; done now.'))).toMatchObject({
      state: 'done',
    });
  });

  it('refuses a wait that nothing would end', async () => {
    const w = await agentWorld(db);
    const person = await dana(w);
    const id = await w.start((await w.agent()).id, { about: person });
    let wakeup = '';
    const done = await w.run(id, [
      waitFor('wakeup'),
      (turn) => {
        expectError(turn, 'wait_without_wake');
        return waitFor('watch');
      },
      (turn) => {
        expectError(turn, 'wait_without_wake');
        return waitFor('reply');
      },
      (turn) => {
        expectError(turn, 'wait_without_wake');
        return waitFor('answer');
      },
      (turn) => {
        expectError(turn, 'wait_without_wake');
        return call('ask', { question: 'Who?', to: '00000000-0000-4000-8000-000000000000' });
      },
      (turn) => {
        expectError(turn, 'invalid_input');
        // Two endings in one answer: the second is refused, and so the first does not stand.
        return {
          calls: [finish().calls[0], waitFor('reply').calls[0]].map((entry) => required(entry)),
        };
      },
      (turn) => {
        expectError(turn, 'ending_with_failed_call', 0);
        expectError(turn, 'invalid_input', 1);
        return call('wakeup_set', { inMinutes: 60, reason: 'Look again.' });
      },
      (turn) => {
        wakeup = String(result(turn).id);
        return waitFor('wakeup');
      },
    ]);
    expect(done.ended).toEqual({ state: 'waiting', retrying: false });
    // Not due until the wake-up, which is the assignment's timer.
    const job = await w.job(id);
    expect(job.next_run_at).toBeNull();
    const [timer] = await w.owner`select timer_at from jobs where id=${id}`;
    const [row] = await w.owner`select at from job_wakeups where id=${wakeup}`;
    expect(timer?.timer_at).toEqual(row?.at);
  });

  it('fails a run whose model stops without an ending, or never ends', async () => {
    const w = await agentWorld(db);
    const id = await w.start((await w.agent()).id);
    const silent = required(await w.claim(id));
    await silent.open();
    expect(await silent.answer({ message: 'I am done.', calls: [] })).toEqual({
      state: 'running',
      retrying: true,
    });
    const [failed] =
      await w.owner`select failure_code from job_runs where id=${silent.lease.runId}`;
    expect(failed?.failure_code).toBe('run_no_ending');

    // A run has a most, and the model is told when it comes near. The retry has what the
    // failed attempt decided.
    await w.owner`update job_runs set available_at=clock_timestamp() where id=${silent.lease.runId}`;
    const busy = required(await w.claim(id));
    await busy.open();
    expect(required(busy.turns[0]).context).toContain('I am done.');
    let ended: Awaited<ReturnType<typeof busy.answer>>;
    let answers = 0;
    do {
      ended = await busy.answer(call('notes_update', { notes: `Note ${answers}` }));
      answers++;
    } while (!ended && answers < 2 * RUN_ANSWERS);
    // It would only spend them again, so the run is over at once and the next one starts later.
    expect(ended).toMatchObject({ retrying: false });
    const runs = await w.owner`select state,failure_code from job_runs where job_id=${id}`;
    expect(runs).toEqual([{ state: 'failed', failure_code: 'run_no_ending' }]);
    // The silent attempt's answer counts too.
    expect(answers).toBe(RUN_ANSWERS - 1);
    const told = busy.turns.map((turn) =>
      /This run has (\d+) answers? left/.exec(turn.events ?? ''),
    );
    expect(told.map((found) => (found ? Number(found[1]) : null))).toEqual([
      ...Array(RUN_ANSWERS - 4).fill(null),
      3,
      2,
      1,
    ]);
    // The same when the last answer calls nothing at all.
    const again = async () => {
      await w.owner`update jobs set next_run_at=clock_timestamp() where id=${id}`;
    };
    await again();
    const quiet = required(await w.claim(id));
    await quiet.open();
    for (let index = 1; index < RUN_ANSWERS; index++)
      expect(await quiet.answer(call('notes_update', { notes: `Again ${index}` }))).toBeFalsy();
    expect(await quiet.answer({ calls: [], message: 'Done.' })).toMatchObject({ retrying: false });
    await again();
    const next = await w.run(id, [finish()]);
    expect(next.load).toMatchObject({ nextNumber: 1 });
    expect((await w.job(id)).state).toBe('done');
  });
});

describe('watches and wake-ups', () => {
  it('fires a watch at once when the record changed after the run read it', async () => {
    const w = await agentWorld(db);
    const person = await dana(w);
    const id = await w.start((await w.agent()).id, { about: person });
    const session = required(await w.claim(id));
    await session.open();
    expect(required(session.turns[0]).context).toContain('Dana');
    // Someone edits the record between the load and the watch.
    await updateRecord(w.sql, w.caller, person, { jobTitle: 'Engineer' });

    await session.answer(call('watch_set', { recordId: person, reason: 'Waiting for a title.' }));
    const fired = result(required(session.turns.at(-1)));
    expect(fired).toMatchObject({ fired: true, change: { operation: expect.any(String) } });
    expect(
      await w.owner`select 1 from job_watches where job_id=${id} and fired_at is null
      and cancelled_at is null`,
    ).toHaveLength(0);
    expect((await w.inbox(id)).filter((event) => event.kind === 'watch')).toHaveLength(0);

    // The run has now seen that change: a new watch waits for the next one.
    await session.answer(call('watch_set', { recordId: person, reason: 'The next change.' }));
    const pending = result(required(session.turns.at(-1)));
    expect(pending.fired).toBeUndefined();
    expect(pending.id).toEqual(expect.any(String));
    // Its own write does not wake it.
    await session.answer(
      call('upsert_record', { object: 'person', id: person, values: { jobTitle: 'Lead' } }),
    );
    expect((await w.inbox(id)).filter((event) => event.kind === 'watch')).toHaveLength(0);
    await updateRecord(w.sql, w.caller, person, { jobTitle: 'Director' });
    const events = (await w.inbox(id)).filter((event) => event.kind === 'watch');
    expect(events).toHaveLength(1);
    expect(required(events[0]).payload).toMatchObject({ watchId: pending.id, recordId: person });
  });

  it('gives one immediate result or one event when a write races the watch', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent();
    for (let round = 0; round < 8; round++) {
      const person = await dana(w, `race${round}@example.test`);
      const id = await w.start(agent.id, { about: person });
      const session = required(await w.claim(id));
      await session.open();
      await Promise.all([
        updateRecord(w.sql, w.caller, person, { jobTitle: `Title ${round}` }),
        session.answer(call('watch_set', { recordId: person, reason: 'Any change.' })),
      ]);
      const outcome = result(required(session.turns.at(-1)));
      const events = (await w.inbox(id)).filter((event) => event.kind === 'watch');
      // Never both, and never neither: the change is not missed.
      expect([outcome.fired === true, events.length], JSON.stringify(outcome)).toSatisfy(
        ([fired, count]: [boolean, number]) => (fired ? count === 0 : count === 1),
      );
      await w.agents.stop(w.caller, id);
    }
  });

  it('fires a conditional watch only when the record matches', async () => {
    const w = await agentWorld(db);
    const person = await dana(w);
    const schema = await inWorkspace(w.sql, w.workspaceId, (tx) => getSchema(tx, w.workspaceId));
    const key = required(
      required(schema.objectsByName.get('person')).fieldsByName.get('jobTitle'),
    ).key;
    const id = await w.start((await w.agent()).id, { about: person });
    await w.run(id, [
      call('watch_set', {
        recordId: person,
        condition: { [key]: { eq: 'Booked' } },
        reason: 'Dana booked.',
      }),
      waitFor('watch'),
    ]);
    await updateRecord(w.sql, w.caller, person, { jobTitle: 'Thinking' });
    expect((await w.inbox(id)).filter((event) => event.kind === 'watch')).toHaveLength(0);
    expect(await w.claim(id)).toBeUndefined();
    await updateRecord(w.sql, w.caller, person, { jobTitle: 'Booked' });
    expect((await w.inbox(id)).filter((event) => event.kind === 'watch')).toHaveLength(1);

    // A condition that already holds fires at once and leaves no watch.
    const done = await w.run(id, [
      call('watch_set', {
        recordId: person,
        condition: { [key]: { eq: 'Booked' } },
        reason: 'Again.',
      }),
      (turn) => {
        expect(result(turn)).toMatchObject({ fired: true });
        return finish();
      },
    ]);
    expect(done.ended.state).toBe('done');
  });

  it('wakes on either a wake-up or a watch, and lets the other be cancelled', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent();
    const person = await dana(w);
    const due = (id: string) =>
      w.owner`with due as (update job_wakeups set at=clock_timestamp()-interval '1 minute'
          where job_id=${id} and fired_at is null and cancelled_at is null returning at)
        update jobs set timer_at=(select min(at) from due) where id=${id} and exists(select 1 from due)`;
    const both = async () => {
      const id = await w.start(agent.id, { about: person });
      const ids = { wakeup: '', watch: '' };
      await w.run(id, [
        call('wakeup_set', { inMinutes: 3 * 24 * 60, reason: 'No change in three days.' }),
        (turn) => {
          ids.wakeup = String(result(turn).id);
          return call('watch_set', { recordId: person, reason: 'Dana changed.' });
        },
        (turn) => {
          ids.watch = String(result(turn).id);
          return waitFor('watch');
        },
      ]);
      expect(await w.claim(id)).toBeUndefined();
      return { id, ...ids };
    };

    // The watch wakes it. The wake-up is cancelled, and nothing is left to run.
    const a = await both();
    await updateRecord(w.sql, w.caller, person, { jobTitle: 'Changed once' });
    const woken = await w.run(a.id, [
      (turn) => {
        expect(turn.context).toContain('A record you watch changed');
        expect(turn.context).toContain(`Pending wake-up ${a.wakeup}`);
        return call('wakeup_cancel', { id: a.wakeup });
      },
      (turn) => {
        expect(result(turn)).toEqual({ cancelled: true });
        return call('wakeup_cancel', { id: a.wakeup });
      },
      (turn) => {
        expectError(turn, 'invalid_input');
        return call('ask', { question: 'Dana changed. What now?' });
      },
    ]);
    expect(woken.ended.state).toBe('needs_you');
    await due(a.id);
    await w.engine.tick(w.workspaceId);
    expect(await w.claim(a.id)).toBeUndefined();

    // The wake-up wakes it. The watch is cancelled, and a later change wakes nobody.
    const b = await both();
    await due(b.id);
    await w.engine.tick(w.workspaceId);
    const timed = await w.run(b.id, [
      (turn) => {
        expect(turn.context).toContain('A wake-up you set came due');
        expect(turn.context).toContain('No change in three days.');
        return call('watch_cancel', { id: b.watch });
      },
      () => call('ask', { question: 'No change in three days. Go on?' }),
    ]);
    expect(timed.ended.state).toBe('needs_you');
    await updateRecord(w.sql, w.caller, person, { jobTitle: 'Changed twice' });
    expect((await w.inbox(b.id)).filter((event) => event.kind === 'watch')).toHaveLength(0);

    // A wake-up left behind costs one short run.
    const c = await both();
    await updateRecord(w.sql, w.caller, person, { jobTitle: 'Changed again' });
    expect((await w.run(c.id, [waitFor('wakeup')])).ended.state).toBe('waiting');
    await due(c.id);
    await w.engine.tick(w.workspaceId);
    const leftover = await w.run(c.id, [
      (turn) => {
        expect(turn.context).toContain('A wake-up you set came due');
        return finish('Nothing left to do.');
      },
    ]);
    expect(leftover.ended.state).toBe('done');
    await w.engine.tick(w.workspaceId);
    expect(await w.claim(c.id)).toBeUndefined();
  });
});

describe('limits', () => {
  it('refuses a send over the budget without dispatching it', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent({ limits: { days: 30, runs: 20, sends: 1, modelUsd: 5 } });
    const id = await w.start(agent.id, { about: await dana(w) });
    const done = await w.run(id, [
      send('First'),
      send('Second'),
      (turn) => {
        expectError(turn, 'limit_reached');
        expect(result(turn).error).toMatchObject({ limit: 'sends' });
        return finish();
      },
    ]);
    expect(done.ended.state).toBe('done');
    expect(w.mail.accepted.map((mail) => mail.body)).toEqual(['First']);
    expect(w.mail.requests).toHaveLength(1);
  });

  it('gives a last run when the runs are used up', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent({ limits: { days: 30, runs: 2, sends: 5, modelUsd: 5 } });
    const note = (id: string, key: string) =>
      w.agents.messageAssignment(w.caller, id, { text: 'Go on.', idempotencyKey: key });

    // The last run finishes.
    const a = await w.start(agent.id);
    await w.run(a, [call('ask', { question: 'One?' })]);
    await note(a, 'n1');
    const last = await w.run(a, [
      (turn) => {
        expect(turn.context).toContain("This is the assignment's last run (its runs are used up)");
        return finish('Wrapped up.');
      },
    ]);
    expect(last.ended.state).toBe('done');

    // A last run that does not finish ends the assignment as expired, and no run follows.
    const b = await w.start(agent.id);
    await w.run(b, [call('ask', { question: 'One?' })]);
    await note(b, 'n2');
    const session = required(await w.claim(b));
    await session.open();
    await session.answer(call('ask', { question: 'Two?' }));
    await note(b, 'n3').catch(() => undefined);
    await w.engine.tick(w.workspaceId);
    expect(await w.claim(b)).toBeUndefined();
    const ended = await w.agents.getAssignment(w.caller, b);
    expect(ended.state).toBe('expired');
    expect(ended.limits.runsUsed).toBe(2);
  });

  it('gives a last run on the last day', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent();
    const id = await w.start(agent.id);
    await w.run(id, [call('ask', { question: 'Anything?' })]);
    // Thirty days pass.
    await w.owner`update jobs set expires_at=clock_timestamp()-interval '1 minute' where id=${id}`;
    await w.engine.tick(w.workspaceId);
    expect((await w.inbox(id)).map((event) => event.kind)).toContain('expiry');
    const last = await w.run(id, [
      (turn) => {
        expect(turn.context).toContain("This is the assignment's last day");
        expect(turn.context).toContain("This is the assignment's last run (its last day has come)");
        return finish('Out of time.');
      },
    ]);
    expect(last.ended.state).toBe('done');

    // One that is never picked up expires when its last run's window closes.
    const other = await w.start(agent.id);
    await w.run(other, [call('ask', { question: 'Anything?' })]);
    await w.owner`update jobs set expires_at=clock_timestamp()-interval '1 minute' where id=${other}`;
    await w.engine.tick(w.workspaceId);
    await w.owner`update jobs set final_due_at=clock_timestamp()-interval '1 hour' where id=${other}`;
    await w.engine.tick(w.workspaceId);
    expect((await w.agents.getAssignment(w.caller, other)).state).toBe('expired');
  });

  it('keeps an unreadable stop rule for repair and resumes on the corrected version', async () => {
    const w = await agentWorld(db);
    const schema = await inWorkspace(w.sql, w.workspaceId, (tx) => getSchema(tx, w.workspaceId));
    const type = required(schema.objectsByName.get('person'));
    const key = required(type.fieldsByName.get('jobTitle')).key;
    const definition = w.definition({
      stop: { objectTypeId: type.id, filter: { [key]: { eq: 'Stop' } } },
    });
    const agent = await w.agent(definition);
    const id = await w.start(agent.id, { about: await dana(w) });
    await w.owner`update job_plan_versions set rules=jsonb_set(rules,'{stopWhen,filter}','{"retired":{"eq":"x"}}') where plan_id=${agent.id}`;
    expect(await w.claim(id)).toBeUndefined();
    expect(await w.agents.getAssignment(w.caller, id)).toMatchObject({
      state: 'waiting',
      reason: 'invalid_stop_rule',
    });
    await w.agents.saveVersion(w.caller, agent.id, { definition });
    await w.run(id, [finish('Recovered')]);
    expect((await w.agents.getAssignment(w.caller, id)).state).toBe('done');
  });

  it.each(['refused', 'failed', 'late', 'raised', 'answer cap'] as const)(
    'keeps a delivery across a %s handover',
    async (mode) => {
      const w = await agentWorld(db);
      const agent = await w.agent({ limits: { days: 30, runs: 20, sends: 5, modelUsd: 0.005 } });
      const id = await w.start(agent.id);
      const session = required(await w.claim(id));
      await session.open();
      await session.answer(call('notes_update', { notes: 'One' }));
      if (mode === 'answer cap')
        await w.owner`update job_runs set model_answers=${RUN_ANSWERS - 1} where id=${session.lease.runId}`;
      else await session.answer(call('notes_update', { notes: 'Two' }));
      const save = async () => {
        const saved = await session.save(call('ask', { question: 'Take over?' }));
        if (saved.ended) throw new Error('missing handover');
        return saved;
      };
      const saved = mode === 'refused' ? await save() : null;
      await w.agents.messageAssignment(w.caller, id, {
        text: 'An extra delivery.',
        idempotencyKey: 'mid-handover',
      });
      if (mode === 'raised')
        await w.agents.saveVersion(w.caller, agent.id, { definition: w.definition() });
      if (mode === 'answer cap') {
        expect(await session.answer(call('notes_update', { notes: 'Last' }))).toMatchObject({
          state: 'waiting',
        });
      } else if (saved) {
        await w.runtime.carry(session.lease, required(saved.calls[0]).actionId);
        expect((await w.runtime.next(session.lease, session.seq)).ended).toMatchObject({
          state: 'waiting',
        });
      } else if (mode === 'failed') {
        expect((await w.engine.fail(session.lease, 'model_failed')).state).toBe('waiting');
      } else {
        const result = await w.engine.settle(session.lease, {
          ending: { kind: 'finish', outcome: 'Complete' },
          notes: {},
          log: 'Done',
          changed: true,
        });
        expect(result.state).toBe('waiting');
      }
      expect((await w.agents.listAssignments(w.caller, { attention: 'mine' })).items).toMatchObject(
        [{ id, reason: 'model_budget' }],
      );
      if (mode !== 'raised')
        await w.agents.saveVersion(w.caller, agent.id, { definition: w.definition() });
      const resumed = await w.run(id, [finish('Read')]);
      expect(resumed.turns[0]?.context).toContain('An extra delivery.');
    },
  );

  it('hands a question to the member and can resume after a budget increase', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent({ limits: { days: 30, runs: 2, sends: 5, modelUsd: 0.005 } });
    const id = await w.start(agent.id);
    await w.run(id, [
      call('notes_update', { notes: 'One' }),
      call('notes_update', { notes: 'Two' }),
      call('ask', { question: 'Please take over?' }),
    ]);
    const question = required((await w.agents.getAssignment(w.caller, id)).questionsForYou[0]);
    await w.agents.messageAssignment(w.caller, id, {
      text: 'An update before the question is answered.',
      idempotencyKey: 'late-budget',
    });
    await w.run(id, []);
    expect((await w.agents.getAssignment(w.caller, id)).questionsForYou).toMatchObject([
      { id: question.id },
    ]);
    await w.agents.answer(w.caller, id, question.id, { text: 'Continue' });
    await w.run(id, []);
    expect((await w.agents.getAssignment(w.caller, id)).reason).toBe('model_budget');
    await w.agents.saveVersion(w.caller, agent.id, { definition: w.definition() });
    expect((await w.run(id, [finish('Complete')])).ended.state).toBe('done');
  });

  it('settles a saved handover after losing the worker without buying a fourth answer', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent({ limits: { days: 30, runs: 20, sends: 5, modelUsd: 0.005 } });
    const id = await w.start(agent.id);
    const session = required(await w.claim(id));
    await session.open();
    await session.answer(call('notes_update', { notes: 'One' }));
    await session.answer(call('notes_update', { notes: 'Two' }));
    await session.save(finish('Reached a conclusion'));
    await w.owner`update job_runs set lease_until=clock_timestamp()-interval '1 minute',effects_until=clock_timestamp()-interval '2 minutes' where id=${session.lease.runId}`;
    expect((await w.run(id, [])).ended.state).toBe('done');
    expect((await w.agents.getAssignment(w.caller, id)).outcome).toBe('Reached a conclusion');
  });

  it('keeps a failed last answer visible without retrying the model', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent({ limits: { days: 30, runs: 20, sends: 5, modelUsd: 0.005 } });
    const id = await w.start(agent.id);
    const session = required(await w.claim(id));
    await session.open();
    await session.answer(call('notes_update', { notes: 'One' }));
    await session.answer(call('notes_update', { notes: 'Two' }));
    expect(await w.engine.fail(session.lease, 'model_failed')).toMatchObject({
      state: 'expired',
      retrying: false,
    });
    expect((await w.agents.listAssignments(w.caller, { attention: 'mine' })).items).toMatchObject([
      { id, reason: 'model_budget' },
    ]);
    expect(await w.agents.stop(w.caller, id)).toMatchObject({
      state: 'expired',
      reason: 'model_budget',
      flags: { failing: false },
    });
    expect((await w.agents.listAssignments(w.caller, { attention: 'mine' })).items).toHaveLength(0);
    expect(await w.claim(id)).toBeUndefined();
  });

  it('shows the member a budget failure when the last allowed answer spent the budget', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent({ limits: { days: 30, runs: 20, sends: 5, modelUsd: 0.005 } });
    const id = await w.start(agent.id);
    const session = required(await w.claim(id));
    await session.open();
    await w.owner`update job_runs set model_answers=${RUN_ANSWERS - 1},model_usd=0.003 where id=${session.lease.runId}`;
    expect(await session.answer(call('notes_update', { notes: 'Last answer' }))).toMatchObject({
      state: 'expired',
    });
    const detail = await w.agents.getAssignment(w.caller, id);
    expect(detail).toMatchObject({
      reason: 'model_budget',
      flags: { failing: true },
      actions: expect.arrayContaining(['stop']),
    });
    expect((await w.agents.listAssignments(w.caller, { attention: 'mine' })).items).toMatchObject([
      { id },
    ]);
  });

  it('allows a final outcome at the model limit', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent({ limits: { days: 30, runs: 20, sends: 5, modelUsd: 0.005 } });
    const id = await w.start(agent.id);
    const result = await w.run(id, [
      call('notes_update', { notes: 'One' }),
      call('notes_update', { notes: 'Two' }),
      finish('Complete'),
    ]);
    expect(result.ended.state).toBe('done');
    expect((await w.agents.getAssignment(w.caller, id)).outcome).toBe('Complete');
  });

  it('ends the assignment when the model has cost its limit', async () => {
    const w = await agentWorld(db);
    // One answer of the scripted model costs $0.003.
    const agent = await w.agent({ limits: { days: 30, runs: 20, sends: 5, modelUsd: 0.005 } });
    const id = await w.start(agent.id, { about: await dana(w) });
    const session = required(await w.claim(id));
    await session.open();
    expect(await session.answer(call('notes_update', { notes: 'One.' }))).toBeUndefined();
    // The second answer passes the limit. Its send is carried out, then one answer remains for handover.
    expect(await session.answer(send('Last one'))).toBeUndefined();
    expect(await session.answer(call('notes_update', { notes: 'Still here' }))).toEqual({
      state: 'expired',
      retrying: false,
    });
    expect(w.mail.accepted.map((mail) => mail.body)).toEqual(['Last one']);
    const detail = await w.agents.getAssignment(w.caller, id);
    expect(detail).toMatchObject({ state: 'expired', reason: 'model_budget' });
    expect((await w.agents.listAssignments(w.caller, { attention: 'mine' })).items).toContainEqual(
      expect.objectContaining({ id, reason: 'model_budget' }),
    );
    expect(detail.limits.modelUsdUsed).toBeCloseTo(0.009, 6);
    expect(await w.claim(id)).toBeUndefined();
  });
});

describe('stop and pause', () => {
  it('aborts a run that is stopped, and dispatches nothing more', async () => {
    const w = await agentWorld(db);
    const id = await w.start((await w.agent()).id, { about: await dana(w) });
    const session = required(await w.claim(id));
    await session.open();
    const saved = await session.save({
      calls: [
        { tool: 'email_send', input: { to: [DANA], subject: 'One', text: 'First' } },
        { tool: 'email_send', input: { to: [DANA], subject: 'Two', text: 'Second' } },
      ],
    });
    if (saved.ended) throw new Error('the answer was not saved');
    const [first, second] = saved.calls.map((entry) => required(entry).actionId);
    await w.runtime.carry(session.lease, required(first));

    const stopped = await w.agents.stop(w.caller, id);
    expect(stopped).toMatchObject({ state: 'stopped', reason: 'person_stopped' });
    // The call it had not carried out yet fails, unsent, and the run is over.
    expect(await w.runtime.carry(session.lease, required(second))).toMatchObject({
      output: { error: { code: 'job_closed_before_dispatch' } },
    });
    await expect(w.runtime.next(session.lease, session.seq)).rejects.toSatisfy(
      (error) => code(error) === 'stale_lease',
    );
    expect(w.mail.accepted.map((mail) => mail.body)).toEqual(['First']);
    const actions = await w.actions(id);
    expect(actions.map((action) => action.status)).toEqual(['done', 'failed']);
    // Stopping twice is the same stop. Messaging it says it has ended.
    expect((await w.agents.stop(w.caller, id)).state).toBe('stopped');
    await expect(
      w.agents.messageAssignment(w.caller, id, { text: 'Hello?', idempotencyKey: 'late' }),
    ).rejects.toMatchObject({ code: 'assignment_ended' });
    expect(await w.claim(id)).toBeUndefined();
  });

  it('keeps the inbox while the agent is paused', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent();
    const id = await w.start(agent.id, { about: await dana(w) });
    const session = required(await w.claim(id));
    await session.open();
    const saved = await session.save(send('Hello'));
    if (saved.ended) throw new Error('the answer was not saved');

    expect((await w.agents.setState(w.caller, agent.id, { state: 'paused' })).state).toBe('paused');
    // The run in flight dispatches nothing, and no run starts.
    await expect(
      w.runtime.carry(session.lease, required(saved.calls[0]).actionId),
    ).rejects.toSatisfy((error) => code(error) === 'stale_lease');
    expect(w.mail.requests).toEqual([]);
    await w.agents.messageAssignment(w.caller, id, {
      text: 'While you were out.',
      idempotencyKey: 'n1',
    });
    await w.engine.tick(w.workspaceId);
    expect(await w.claim(id)).toBeUndefined();
    expect((await w.inbox(id)).map((event) => [event.kind, event.consumed])).toEqual([
      ['start', false],
      ['note', false],
    ]);
    expect((await w.agents.getAssignment(w.caller, id)).state).not.toBe('stopped');

    // Turned on again, the run continues with everything it was sent.
    expect((await w.agents.setState(w.caller, agent.id, { state: 'on' })).state).toBe('on');
    const resumed = required(await w.claim(id));
    expect(await resumed.open()).toBeUndefined();
    expect(w.mail.accepted.map((mail) => mail.body)).toEqual(['Hello']);
    expect(required(resumed.turns[0]).context).toContain('While you were out.');
    expect(await resumed.answer(finish())).toMatchObject({ state: 'done' });
  });
});

describe('messaging', () => {
  it('delivers a message with a repeated key once', async () => {
    const w = await agentWorld(db);
    const id = await w.start((await w.agent()).id);
    await w.run(id, [call('ask', { question: 'What should I do?' })]);
    const message = { text: 'Call Dana first.', idempotencyKey: 'm1' };
    await Promise.all([
      w.agents.messageAssignment(w.caller, id, message),
      w.agents.messageAssignment(w.caller, id, message),
      w.agents.messageAssignment(w.caller, id, message),
    ]);
    const notes = (await w.inbox(id)).filter((event) => event.kind === 'note');
    expect(notes).toHaveLength(1);
    expect(required(notes[0]).payload).toMatchObject({
      text: 'Call Dana first.',
      author: { id: w.ada.id, name: 'Ada Admin' },
    });
    // The same key with other words is a different request.
    await expect(
      w.agents.messageAssignment(w.caller, id, { text: 'Changed my mind.', idempotencyKey: 'm1' }),
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
    const woken = await w.run(id, [
      (turn) => {
        expect(turn.context).toContain(
          'A note from Ada Admin, a workspace member: Call Dana first.',
        );
        return finish();
      },
    ]);
    expect(woken.ended.state).toBe('done');
  });

  it('wakes another live assignment with a peer message, also of another agent', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent();
    const other = await w.agent({}, 'Another agent');
    const a = await w.start(agent.id, { goal: 'Book the room.' });
    const b = await w.start(agent.id, { goal: 'Invite the guests.' });
    const foreign = await w.start(other.id, { goal: 'Unrelated.' });
    await w.run(b, [call('ask', { question: 'Is the room booked?' })]);
    expect(await w.claim(b)).toBeUndefined();

    const sent = await w.run(a, [
      call('assignment_message', { assignmentId: b, text: 'The room is booked for 10:00.' }),
      (turn) => {
        expect(result(turn)).toEqual({ delivered: true });
        return call('assignment_message', { assignmentId: foreign, text: 'Hello.' });
      },
      (turn) => {
        expect(result(turn)).toEqual({ delivered: true });
        return call('assignment_message', { assignmentId: a, text: 'To myself.' });
      },
      (turn) => {
        expectError(turn, 'invalid_input');
        return finish();
      },
    ]);
    expect(sent.ended.state).toBe('done');
    expect((await w.inbox(foreign)).map((event) => event.kind)).toEqual(['start', 'peer']);
    expect((await w.inbox(foreign))[1]?.payload).toMatchObject({
      assignmentId: a,
      agent: 'Follow-up',
    });

    const woken = await w.run(b, [
      (turn) => {
        expect(turn.context).toContain('A message from another assignment');
        expect(turn.context).toContain('Book the room.');
        expect(turn.context).toContain('The room is booked for 10:00.');
        return finish('Guests invited.');
      },
    ]);
    expect(woken.ended.state).toBe('done');
  });
});

describe('continuity', () => {
  it('measures the notes as they are saved', async () => {
    const w = await agentWorld(db);
    const id = await w.start((await w.agent()).id);
    await w.run(id, [
      call('notes_update', { notes: '\n'.repeat(20_000) }),
      (turn) => {
        expect(result(turn).error).toMatchObject({
          code: 'invalid_input',
          message: expect.stringContaining('40002 bytes'),
        });
        return finish();
      },
    ]);
  });

  it('reserves the first answer of a long thread for handover instead of a summary', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent({ limits: { days: 30, runs: 20, sends: 5, modelUsd: 0.005 } });
    const { id, threadId } = await withThread(w, agent.id);
    for (let i = 0; i < 90; i++)
      w.mail.incoming.push({
        threadId,
        eventId: randomUUID(),
        from: 'reply@example.test',
        at: new Date(Date.now() - (90 - i) * 86400000),
        title: 'Report',
        text: 'Follow up. '.repeat(180),
      });
    await w.deliver({ threadId, from: DANA, text: 'Can you check again?' });
    const session = required(await w.claim(id));
    await session.open();
    expect(session.load).not.toHaveProperty('compact');
    expect(session.turns[0]?.context).toContain('model budget');
    expect((await session.answer(finish('Handed over')))?.state).toBe('done');
  });

  it.each([true, false])(
    'remembers a request three months later with compaction success=%s',
    async (success) => {
      const w = await agentWorld(db);
      const { id, threadId } = await withThread(w);
      const old = 'Please use the reference ORCHID on every future report.';
      const now = Date.now();
      for (let day = 0; day < 90; day++) {
        w.mail.incoming.push({
          threadId,
          eventId: randomUUID(),
          from: 'sender@example.test',
          at: new Date(now - (90 - day) * 86_400_000),
          title: 'Report',
          text: day === 0 ? old : `Report ${day}. ${'All on schedule. '.repeat(100)}`,
        });
      }
      await w.deliver({ threadId, from: DANA, text: 'What reference should appear today?' });
      const session = required(await w.claim(id));
      await session.open();
      if (session.load.pending || session.load.ended) throw new Error('expected open');
      const compact = required(session.load.compact);
      expect(compact.input).toContain(old);
      expect(compact.input).not.toContain('Report 89.');
      const step = {
        number: 1,
        calls: [],
        seq: '0',
        summary: success
          ? { ...compact.cursor, text: 'Standing instruction: use ORCHID for reports.' }
          : null,
        usage: { inputTokens: 2000, outputTokens: 100 },
      };
      await Promise.all([w.runtime.save(session.lease, step), w.runtime.save(session.lease, step)]);
      const [charge] =
        await w.owner`select count(*)::int as n,sum(model_usd) as cost from job_decisions where run_id=${session.lease.runId}`;
      expect(charge?.n).toBe(1);
      expect(Number(charge?.cost)).toBeGreaterThan(0);
      await session.open();
      if (session.load.pending || session.load.ended) throw new Error('expected reloaded');
      expect(session.load.compact).toBeUndefined();
      expect(session.load.context).toContain('Report 89.');
      expect(session.load.context).not.toContain(old);
      expect(session.load.context).toContain(success ? 'use ORCHID' : 'history_read');
      const detail = await w.agents.getAssignment(w.caller, id);
      expect(detail.conversationSummary).toBe(step.summary?.text ?? null);
      if (success) {
        const reference = required(/use (\w+) for reports/.exec(session.load.context)?.[1]);
        await session.answer(call('notes_update', { notes: `Today's report: ${reference}` }));
        expect((await w.agents.getAssignment(w.caller, id)).notes).toContain('ORCHID');
        await session.answer(waitFor('reply'));
        await w.deliver({ threadId, from: DANA, text: 'Please draft a second report.' });
        const again = required(await w.claim(id));
        await again.open();
        if (again.load.pending || again.load.ended) throw new Error('expected a later run');
        expect(again.load.compact).toBeUndefined();
        expect(again.load.context).toContain('Standing instruction: use ORCHID for reports.');
        expect(again.load.context).toContain('Please draft a second report.');
        // A late edit to an already summarized email invalidates its digest.
        required(w.mail.incoming[0]).text = 'The reference has changed.';
        await again.open();
        if (again.load.pending || again.load.ended) throw new Error('expected a revised history');
        expect(again.load.compact?.input).toContain('The reference has changed.');
        expect((await w.agents.getAssignment(w.caller, id)).conversationSummary).toBeNull();
      }
    },
  );

  it('keeps a standing instruction in the prompt ninety days and many emails later', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent({ limits: { days: 365, runs: 200, sends: 50, modelUsd: 50 } });
    const person = await dana(w);
    const id = await w.start(agent.id, { about: person });
    const standing = 'Dana asked on day 1: always write to her in the morning, never call.';
    await w.run(id, [
      call('notes_update', { notes: standing }),
      (turn) => {
        expect(result(turn)).toEqual({ saved: true });
        return send('How did it go?');
      },
      waitFor('reply'),
    ]);
    const threadId = required(w.mail.accepted[0]).threadId;

    // Ninety days of correspondence: far more than the prompt keeps of the conversation.
    const filler = 'It is going fine. '.repeat(240);
    for (let day = 1; day <= 36; day++) {
      await w.deliver({ threadId, from: DANA, text: `Day ${day} report. ${filler}` });
      await w.run(id, [waitFor('reply')]);
    }
    for (const table of ['job_runs', 'job_inbox', 'job_actions', 'job_decisions'])
      for (const column of ['started_at', 'finished_at', 'received_at', 'created_at'])
        await w.owner
          .unsafe(`update ${table} set ${column}=${column}-interval '90 days' where job_id=$1`, [
            id,
          ])
          .catch(() => undefined);
    const DAY = 86_400_000;
    const from = Date.now() - 90 * DAY;
    for (const [index, mail] of w.mail.incoming.entries())
      mail.at = new Date(from + index * 2 * DAY);

    await w.deliver({ threadId, from: DANA, text: 'Can someone call me today?' });
    const later = await w.run(id, [
      (turn) => {
        const context = required(turn.context);
        // The notes are never cut, the oldest messages are, and the prompt says so.
        expect(context).toContain(standing);
        expect(context).toContain('Can someone call me today?');
        expect(context).toContain('Day 36 report.');
        expect(context).not.toContain('Day 1 report.');
        expect(context).toContain('history_read');
        expect(context.length).toBeLessThan(60_000 * 4 + 20_000);
        return call('history_read', {
          kinds: ['message'],
          before: new Date(from + 5 * DAY).toISOString(),
          limit: 5,
        });
      },
      (turn) => {
        // The older messages are still there to read.
        expect(JSON.stringify(result(turn))).toContain('Day 1 report.');
        return finish('Wrote to Dana in the morning instead of calling.');
      },
    ]);
    expect(later.ended.state).toBe('done');
  }, 120_000);
});

describe('what a retry, a race or a late change must not break', () => {
  it('writes once when the same call is carried out twice at once', async () => {
    const w = await agentWorld(db);
    const id = await w.start((await w.agent()).id, { goal: 'Add Noa.' });
    const session = required(await w.claim(id));
    await session.open();
    const saved = await session.save(
      call('upsert_record', {
        object: 'person',
        values: { name: { first: 'Noa', last: 'Twice' } },
      }),
    );
    const actionId = required('calls' in saved ? saved.calls[0] : undefined).actionId;
    const carried = await Promise.allSettled([
      w.runtime.carry(session.lease, actionId),
      w.runtime.carry(session.lease, actionId),
    ]);
    expect(carried.map((one) => one.status)).toEqual(['fulfilled', 'fulfilled']);
    const people = await w.owner`select id from records where workspace_id=${w.workspaceId}
      and label='Noa Twice' and deleted_at is null`;
    expect(people).toHaveLength(1);
    // Asked again, the call answers with what was saved.
    const again = await w.runtime.carry(session.lease, actionId);
    expect(JSON.stringify(again.output)).toContain(required(people[0]).id);
  });

  it('lets only the member a question was put to answer it', async () => {
    const w = await agentWorld(db);
    const id = await w.start((await w.agent()).id, { goal: 'Ask.' });
    await w.run(id, [call('ask', { question: 'Go ahead?' })]);
    const detail = await w.agents.getAssignment(w.caller, id);
    const question = required(detail.openItems.questions[0]).id;
    await expect(
      w.agents.answer(w.callerOf(w.eve), id, question, { text: 'Yes.' }).catch(code),
    ).resolves.toBe('forbidden');
    expect(await w.agents.answer(w.caller, id, question, { text: 'Yes.' })).toMatchObject({
      answered: true,
    });
  });

  it('waits for a reply to a send the provider answered with a message and no thread', async () => {
    const w = await agentWorld(db, 'resend_inbox');
    w.mail.messageOnly = true;
    const id = await w.start((await w.agent()).id, { about: await dana(w) });
    const first = await w.run(id, [send('How did it go?'), waitFor('reply')]);
    expect(first.ended.state).toBe('waiting');
  });

  it('holds a send to an address that gained a record while one to it is unknown', async () => {
    const w = await agentWorld(db);
    const id = await w.start((await w.agent()).id, { goal: 'Write to Noa.' });
    w.mail.mode = 'lose';
    const run = await w.run(id, [
      send('Hello', 'noa@example.test'),
      async (turn) => {
        expectError(turn, 'effect_unresolved');
        w.mail.mode = 'accept';
        await createRecord(w.sql, w.caller, 'person', {
          name: { first: 'Noa', last: 'New' },
          emails: 'noa@example.test',
        });
        return send('Hello again', 'noa@example.test');
      },
      (turn) => {
        expectError(turn, 'effect_unresolved');
        return call('ask', { question: 'Did my email to Noa arrive?' });
      },
    ]);
    expect(run.ended.state).toBe('needs_you');
    expect(w.mail.requests).toHaveLength(1);
  });

  it('does not settle a send that a live run is still waiting on', async () => {
    const w = await agentWorld(db);
    const id = await w.start((await w.agent()).id, { about: await dana(w) });
    const session = required(await w.claim(id));
    await session.open();
    const saved = await session.save(send('How did it go?'));
    const actionId = required('calls' in saved ? saved.calls[0] : undefined).actionId;
    let entered = () => {};
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release = () => {};
    w.mail.gate = () => {
      entered();
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    };
    const carrying = w.runtime.carry(session.lease, actionId);
    await waiting;
    expect((await w.agents.getAssignment(w.caller, id)).openItems.unknownActions).toEqual([]);
    await expect(
      w.agents.resolveAction(w.caller, id, actionId, { outcome: 'not_done' }).catch(code),
    ).resolves.toBe('action_not_unknown');
    w.mail.gate = undefined;
    release();
    expect((await carrying).output).toMatchObject({ sent: true });
    expect((await w.job(id)).send_count).toBe(1);
  });

  it('fires a watch when its record is deleted', async () => {
    const w = await agentWorld(db);
    const other = await dana(w);
    const id = await w.start((await w.agent()).id, { goal: 'Watch Dana.' });
    await w.run(id, [
      call('watch_set', { recordId: other, reason: 'Dana changed.' }),
      waitFor('watch'),
    ]);
    await deleteRecord(w.sql, w.caller, other);
    const [event] = (await w.inbox(id)).filter((one) => one.kind === 'watch');
    expect(event?.payload).toMatchObject({ recordId: other, change: { operation: 'delete' } });
  });

  it('lets a write through when a watch condition can no longer be checked', async () => {
    const w = await agentWorld(db);
    const person = await dana(w);
    const schema = await inWorkspace(w.sql, w.workspaceId, (tx) => getSchema(tx, w.workspaceId));
    const key = required(
      required(schema.objectsByName.get('person')).fieldsByName.get('jobTitle'),
    ).key;
    const id = await w.start((await w.agent()).id, { goal: 'Watch Dana.' });
    await w.run(id, [
      call('watch_set', {
        recordId: person,
        condition: { [key]: { eq: 'Booked' } },
        reason: 'Dana booked.',
      }),
      waitFor('watch'),
    ]);
    // As after the field it names was retired.
    await w.owner`update job_watches set condition='{"gone_field":{"eq":"Booked"}}'::jsonb
      where job_id=${id}`;
    await updateRecord(w.sql, w.caller, person, { jobTitle: 'Thinking' });
    const [event] = (await w.inbox(id)).filter((one) => one.kind === 'watch');
    expect(event?.payload).toMatchObject({ recordId: person, conditionInvalid: true });
    const [saved] = await w.owner`select data from records where id=${person}`;
    expect(JSON.stringify(saved?.data)).toContain('Thinking');
  });

  it('carries out one of its own tools again when the lease was lost after the grant', async () => {
    const w = await agentWorld(db);
    const id = await w.start((await w.agent()).id, { goal: 'Remember.' });
    const first = required(await w.claim(id));
    await first.open();
    const saved = await first.save(call('notes_update', { notes: 'Keep emails short.' }));
    if (saved.ended) throw new Error('the answer was not saved');
    const actionId = required(saved.calls[0]).actionId;
    // The worker was granted the call and died before its effect.
    await w.owner`update job_actions set dispatch_state='submitted',dispatch_nonce=${randomUUID()},
      dispatch_run_id=${first.lease.runId},dispatch_fence=${first.lease.fence}::bigint,
      dispatch_at=clock_timestamp() where id=${actionId}`;
    await loseWorker(w, first.lease.runId);
    expect((await w.agents.getAssignment(w.caller, id)).openItems.unknownActions).toEqual([]);
    await expect(
      w.agents.resolveAction(w.caller, id, actionId, { outcome: 'not_done' }).catch(code),
    ).resolves.toBe('action_not_unknown');
    const second = required(await w.claim(id));
    await second.open();
    const [action] = (await w.actions(id)).filter((one) => one.id === actionId);
    expect(action?.status).toBe('done');
    expect((await w.job(id)).notes.text).toBe('Keep emails short.');
  });

  it('shows the agent the whole of a long note', async () => {
    const w = await agentWorld(db);
    const id = await w.start((await w.agent()).id, { goal: 'Listen.' });
    await w.run(id, [call('ask', { question: 'Anything to know?' })]);
    const note = `${'Do not call before noon. '.repeat(200)}Never email Dana at home.`;
    await w.agents.messageAssignment(w.caller, id, { text: note, idempotencyKey: randomUUID() });
    const next = required(await w.claim(id));
    await next.open();
    expect(required(next.turns[0]).context).toContain('Never email Dana at home.');
  });

  it('refuses a question put to a Viewer, who could not answer it', async () => {
    const w = await agentWorld(db);
    const viewer = await addMember(w.owner, w.workspaceId, 'Vic Viewer', 'viewer');
    const id = await w.start((await w.agent()).id, { goal: 'Ask.' });
    const run = await w.run(id, [
      call('ask', { question: 'Go ahead?', to: viewer.id }),
      (turn) => {
        expectError(turn, 'invalid_input');
        return call('ask', { question: 'Go ahead?' });
      },
    ]);
    expect(run.ended.state).toBe('needs_you');
  });

  it('fires a conditional watch when its record is deleted', async () => {
    const w = await agentWorld(db);
    const person = await dana(w);
    const schema = await inWorkspace(w.sql, w.workspaceId, (tx) => getSchema(tx, w.workspaceId));
    const key = required(
      required(schema.objectsByName.get('person')).fieldsByName.get('jobTitle'),
    ).key;
    const id = await w.start((await w.agent()).id, { goal: 'Watch Dana.' });
    await w.run(id, [
      call('watch_set', {
        recordId: person,
        condition: { [key]: { eq: 'Booked' } },
        reason: 'Dana booked.',
      }),
      waitFor('watch'),
    ]);
    await deleteRecord(w.sql, w.caller, person);
    const [event] = (await w.inbox(id)).filter((one) => one.kind === 'watch');
    expect(event?.payload).toMatchObject({ recordId: person, change: { operation: 'delete' } });
  });

  it('answers a retried request with the result of the send still in flight', async () => {
    const w = await agentWorld(db);
    const id = await w.start((await w.agent()).id, { about: await dana(w) });
    const session = required(await w.claim(id));
    await session.open();
    const saved = await session.save(send('How did it go?'));
    if (saved.ended) throw new Error('the answer was not saved');
    const actionId = required(saved.calls[0]).actionId;
    let entered = () => {};
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release = () => {};
    w.mail.gate = () => {
      entered();
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    };
    const first = w.runtime.carry(session.lease, actionId);
    await waiting;
    const retried = w.runtime.carry(session.lease, actionId);
    w.mail.gate = undefined;
    setTimeout(release, 300);
    expect((await first).output).toMatchObject({ sent: true });
    expect((await retried).output).toMatchObject({ sent: true });
    expect(w.mail.requests).toEqual([actionId]);
  });

  it('pages history through calls saved at the same instant', async () => {
    const w = await agentWorld(db);
    const id = await w.start((await w.agent()).id, { goal: 'Take notes.' });
    const seen: string[] = [];
    let cursor: string | null = null;
    const page = (turn: ModelTurn) => {
      const read = result(turn) as unknown as { items: { text: string }[]; before: string | null };
      seen.push(...read.items.map((item) => item.text));
      cursor = read.before;
    };
    const read = () =>
      call('history_read', { kinds: ['action'], limit: 1, ...(cursor && { before: cursor }) });
    await w.run(id, [
      {
        calls: [
          { tool: 'notes_update', input: { notes: 'First.' } },
          { tool: 'notes_update', input: { notes: 'Second.' } },
          { tool: 'notes_update', input: { notes: 'Third.' } },
        ],
      },
      read(),
      (turn) => (page(turn), read()),
      (turn) => (page(turn), read()),
      (turn) => (page(turn), read()),
      (turn) => (page(turn), finish()),
    ]);
    for (const notes of ['First.', 'Second.', 'Third.'])
      expect(seen.filter((text) => text.includes(notes))).toHaveLength(1);
  });

  it('waits for another writer after the run’s own write', async () => {
    const w = await agentWorld(db);
    const person = await dana(w);
    const id = await w.start((await w.agent()).id, { about: person });
    const run = await w.run(id, [
      call('upsert_record', { object: 'person', id: person, values: { jobTitle: 'Patient' } }),
      call('watch_set', { recordId: person, reason: 'Dana changed.' }),
      (turn) => {
        expect(result(turn)).not.toMatchObject({ fired: true });
        return waitFor('watch');
      },
    ]);
    expect(run.ended.state).toBe('waiting');
    await updateRecord(w.sql, w.caller, person, { jobTitle: 'Booked' });
    expect((await w.inbox(id)).filter((one) => one.kind === 'watch')).toHaveLength(1);
  });

  it('catches an edit after a no-op upsert returned a previously unseen record', async () => {
    const w = await agentWorld(db);
    const person = await dana(w);
    const id = await w.start((await w.agent()).id, { goal: 'Find Dana.' });
    const last = () => w.owner`select max(position) from record_changes where record_id=${person}`;
    const before = await last();
    await w.run(id, [
      call('upsert_record', {
        object: 'person',
        match: { emails: DANA },
        values: { name: { first: 'Dana', last: 'Levi' } },
      }),
      async (turn) => {
        expect(result(turn)).toMatchObject({ created: false });
        expect(await last()).toEqual(before);
        await updateRecord(w.sql, w.caller, person, { jobTitle: 'Booked' });
        return call('watch_set', { recordId: person, reason: 'Dana changed.' });
      },
      (turn) => {
        expect(result(turn)).toMatchObject({ fired: true });
        return finish();
      },
    ]);
  });

  it('names another person’s change beside the run’s own write', async () => {
    const w = await agentWorld(db);
    const person = await dana(w);
    const id = await w.start((await w.agent()).id, { about: person });

    const run = await w.run(id, [
      call('upsert_record', { object: 'person', id: person, values: { jobTitle: 'Patient' } }),
      call('watch_set', { recordId: person, reason: 'Dana changed.' }),
      async (turn) => {
        expect(result(turn)).not.toMatchObject({ fired: true });
        // A member changes another field, then the run writes again.
        await updateRecord(w.sql, w.caller, person, { name: { first: 'Dana', last: 'Cohen' } });
        return call('upsert_record', {
          object: 'person',
          id: person,
          values: { jobTitle: 'Booked' },
        });
      },
      call('watch_set', { recordId: person, reason: 'Dana changed.' }),
      (turn) => {
        const { fired, change } = result(turn) as unknown as {
          fired: boolean;
          change: { fieldKeys: string[] };
        };
        expect(fired).toBe(true);
        expect(change.fieldKeys).toHaveLength(1);
        return finish();
      },
    ]);
    expect(run.ended.state).toBe('done');
  });

  it('reports a change to a record the run created', async () => {
    const w = await agentWorld(db);
    const id = await w.start((await w.agent()).id, { goal: 'Add Noa.' });
    let made = '';
    const run = await w.run(id, [
      call('upsert_record', { object: 'person', values: { name: { first: 'Noa', last: 'Bar' } } }),
      async (turn) => {
        made = (result(turn) as unknown as { id: string }).id;
        await updateRecord(w.sql, w.caller, made, { jobTitle: 'Do not contact' });
        return call('watch_set', { recordId: made, reason: 'Noa changed.' });
      },
      (turn) => {
        expect(result(turn)).toMatchObject({ fired: true });
        return finish();
      },
    ]);
    expect(run.ended.state).toBe('done');
  });

  it('runs on with an unknown send after the agent’s mailbox was taken away', async () => {
    const w = await agentWorld(db);
    const agent = await w.agent();
    const id = await w.start(agent.id, { about: await dana(w) });
    w.mail.mode = 'lose';
    await w.run(id, [
      send('How did it go?'),
      (turn) => {
        expectError(turn, 'effect_unresolved');
        return call('ask', { question: 'Did my email arrive?' });
      },
    ]);
    const { channels: _channels, ...rest } = w.definition();
    await w.agents.saveVersion(w.caller, agent.id, {
      definition: { ...rest, channels: {}, tools: ['search'] },
    });
    const detail = await w.agents.getAssignment(w.caller, id);
    await w.agents.answer(w.caller, id, required(detail.openItems.questions[0]).id, {
      text: 'I do not know.',
    });
    const next = await w.run(id, [finish('Left for a person.')]);
    expect(next.ended.state).toBe('done');
  });

  it('refuses notes too long in bytes for the run’s report', async () => {
    const w = await agentWorld(db);
    const id = await w.start((await w.agent()).id, { goal: 'Take notes.' });
    const run = await w.run(id, [
      call('notes_update', { notes: '日'.repeat(19_000) }),
      (turn) => {
        expectError(turn, 'invalid_input');
        return finish();
      },
    ]);
    expect(run.ended.state).toBe('done');
  });

  it('tells the model when the provider refuses a message before it leaves', async () => {
    const w = await agentWorld(db);
    const id = await w.start((await w.agent()).id, { about: await dana(w) });
    w.mail.tooLong = true;
    const run = await w.run(id, [
      send('A very long email.'),
      (turn) => {
        expectError(turn, 'invalid_input');
        expect(JSON.stringify(result(turn))).toContain('18000');
        w.mail.tooLong = false;
        return send('A shorter email.');
      },
      finish('Sent.'),
    ]);
    expect(run.ended.state).toBe('done');
    expect(w.mail.accepted).toHaveLength(1);
    expect((await w.agents.getAssignment(w.caller, id)).limits.sendsUsed).toBe(1);
  });

  it('refuses an ending beside a watch that had already happened', async () => {
    const w = await agentWorld(db);
    const person = await dana(w);
    const id = await w.start((await w.agent()).id, { about: person });
    const run = await w.run(id, [
      async () => {
        await updateRecord(w.sql, w.caller, person, { jobTitle: 'Patient' });
        return {
          calls: [
            { tool: 'watch_set', input: { recordId: person, reason: 'Dana changed.' } },
            { tool: 'wait', input: { for: 'watch', note: 'Waiting for Dana to change.' } },
          ],
        };
      },
      (turn) => {
        expect(result(turn, 0)).toMatchObject({ fired: true });
        expectError(turn, 'watch_already_fired', 1);
        return call('watch_set', { recordId: person, reason: 'Dana changed.' });
      },
      waitFor('watch'),
    ]);
    expect(run.ended.state).toBe('waiting');
  });
});

it('returns the exact gap opening after an unprompted wake', async () => {
  const w = await agentWorld(db);
  const id = await w.start((await w.agent({ sendGapHours: 48 })).id, { about: await dana(w) });
  await w.run(id, [
    send('First'),
    call('wakeup_set', { inMinutes: 10, reason: 'Next' }),
    waitFor('wakeup'),
  ]);
  const [sent] = await w.owner<
    { created_at: Date }[]
  >`select created_at from job_actions where job_id=${id} and effect_class='send'`;
  await w.owner`update job_wakeups set at=now()-interval '1 minute' where job_id=${id}`;
  await w.owner`update jobs set timer_at=now()-interval '1 minute' where id=${id}`;
  await w.engine.tick(w.workspaceId, 50, 'plan');
  expect(await w.claim(id)).toBeUndefined();
  await w.engine.tick(w.workspaceId, 50, 'agent');
  await w.run(id, [
    send('Second'),
    (turn) => {
      expect(result(turn).error).toMatchObject({
        code: 'send_gap',
        opensAt: new Date(required(sent).created_at.getTime() + 48 * 3600000).toISOString(),
      });
      return finish();
    },
  ]);
  expect(w.mail.requests).toHaveLength(1);
});

it.each([false, true])(
  'evaluates moved conditions against the survivor with concurrent cancellation %s',
  async (cancel) => {
    const w = await agentWorld(db);
    const person = await dana(w);
    const duplicate = (
      await createRecord(w.sql, w.caller, 'person', { name: { first: 'Dana', last: 'Levi' } })
    ).record.id;
    await updateRecord(w.sql, w.caller, person, { jobTitle: 'Booked' });
    const schema = await inWorkspace(w.sql, w.workspaceId, (tx) => getSchema(tx, w.workspaceId));
    const key = required(
      required(schema.objectsByName.get('person')).fieldsByName.get('jobTitle'),
    ).key;
    const id = await w.start((await w.agent()).id, { goal: 'Watch Dana' });
    await w.run(id, [
      call('watch_set', {
        recordId: duplicate,
        condition: { [key]: { eq: 'Booked' } },
        reason: 'Booked',
      }),
      call('watch_set', {
        recordId: duplicate,
        condition: { [key]: { eq: 'Cancelled' } },
        reason: 'Cancelled',
      }),
      waitFor('watch'),
    ]);
    const [watch] = await w.owner<
      { id: string }[]
    >`select id from job_watches where job_id=${id} and reason='Booked'`;
    const [cancelled] = await Promise.all([
      cancel &&
        inWorkspace(w.sql, w.workspaceId, async (tx) => {
          await lockJob(tx, w.workspaceId, id);
          return cancelWatch(tx, w.workspaceId, id, required(watch).id);
        }),
      mergeRecord(w.sql, w.caller, person, { recordId: duplicate }),
    ]);
    expect((await w.inbox(id)).filter((e) => e.kind === 'watch')).toMatchObject(
      cancelled ? [] : [{ payload: { recordId: person, reason: 'Booked' } }],
    );
  },
);

it('moves the pending watch when a duplicate is merged', async () => {
  const w = await agentWorld(db);
  const person = await dana(w);
  const duplicate = await dana(w, DANA_HOME);
  const id = await w.start((await w.agent()).id, { goal: 'Watch Dana' });
  await w.run(id, [
    call('watch_set', { recordId: duplicate, reason: 'Changes' }),
    waitFor('watch'),
  ]);
  await mergeRecord(w.sql, w.caller, person, { recordId: duplicate });
  expect((await w.inbox(id)).filter((e) => e.kind === 'watch')).toHaveLength(0);
  await updateRecord(w.sql, w.caller, person, { jobTitle: 'Booked' });
  expect((await w.inbox(id)).filter((e) => e.kind === 'watch')).toMatchObject([
    { payload: { recordId: person } },
  ]);
});

it('keeps synced conversation after the next version drops the mailbox', async () => {
  const w = await agentWorld(db);
  const { id, agent, threadId } = await withThread(w);
  await w.deliver({ threadId, from: DANA, text: 'Prior mailbox reply.' });
  await w.run(id, [call('ask', { question: 'Continue?' })]);
  await w.agents.saveVersion(w.caller, agent, {
    definition: w.definition({ channels: {}, tools: ['search'] }),
  });
  await w.agents.messageAssignment(w.caller, id, {
    text: 'Continue',
    idempotencyKey: randomUUID(),
  });
  await w.run(id, [
    (turn) => {
      expect(turn.context).toContain('Prior mailbox reply.');
      return finish();
    },
  ]);
});

it('wakes once when competing receipts wait for abandonment to commit', async () => {
  const w = await agentWorld(db);
  const id = await w.start((await w.agent()).id, { about: await dana(w) });
  const session = required(await w.claim(id));
  await session.open();
  const saved = await session.save(send('First'));
  if (saved.ended) throw new Error('not saved');
  const actionId = required(saved.calls[0]).actionId;
  const grant = await inWorkspace(w.sql, w.workspaceId, (tx) =>
    submitJobAction(tx, session.lease, actionId),
  );
  const receipt = () =>
    inWorkspace(w.sql, w.workspaceId, (tx) =>
      resolveJobAction(tx, w.workspaceId, actionId, required(grant.dispatch_nonce), {
        status: 'done',
      }),
    );
  let receipts: Promise<unknown> | undefined;
  await inWorkspace(w.sql, w.workspaceId, async (tx) => {
    await lockJob(tx, w.workspaceId, id);
    const [run] = await tx<JobRun[]>`select * from job_runs where id=${session.lease.runId}`;
    await abandonDispatches(tx, required(run));
    receipts = Promise.all([receipt(), receipt()]);
    const [pid] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
    for (let i = 0; i < 100; i++) {
      const [blocked] =
        await w.owner`select 1 from pg_stat_activity where ${required(pid).pid}=any(pg_blocking_pids(pid))`;
      if (blocked) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('the receipt did not wait on the assignment');
  });
  await receipts;
  expect((await w.inbox(id)).filter((e) => e.kind === 'resolved')).toHaveLength(1);
});

it('tells another assignment while a member saves a version', async () => {
  const w = await agentWorld(db);
  const agent = await w.agent();
  const [id, other] = [await w.start(agent.id), await w.start(agent.id)];
  const session = required(await w.claim(id));
  await session.open();
  const saved = await session.save(call('assignment_message', { assignmentId: other, text: 'Hi' }));
  if (saved.ended) throw new Error('not saved');
  const actionId = required(saved.calls[0]).actionId;
  const granted = await inWorkspace(w.sql, w.workspaceId, (tx) =>
    submitJobAction(tx, session.lease, actionId),
  );
  const local = localTools({
    sql: w.sql,
    mailboxes: w.mailboxes,
    pages: w.pages,
    caller: () => Promise.reject(new Error('not asked')),
  });
  let told: Promise<unknown> | undefined;
  // As saving does: the configuration, then the agent's routing.
  await inWorkspace(w.sql, w.workspaceId, async (tx) => {
    await tx`set local lock_timeout='5s'`;
    await lockJobConfiguration(tx, w.workspaceId, true);
    told = local(session.lease, granted);
    const [me] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
    for (let i = 0; ; i++) {
      const [blocked] =
        await w.owner`select 1 from pg_stat_activity where ${required(me).pid}=any(pg_blocking_pids(pid))`;
      if (blocked) break;
      if (i > 500) throw new Error('the message did not wait');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await lockPlanRouting(tx, w.workspaceId, agent.id);
  });
  expect(await told).toMatchObject({ status: 'done' });
});

it.each(['a refused write', 'a model step over its quota'])(
  'settles %s while something else is delivered to the assignment',
  async (what) => {
    const w = await agentWorld(db);
    const agent = await w.agent();
    const id = await w.start(agent.id);
    const session = required(await w.claim(id));
    await session.open();
    let settle: () => Promise<unknown>;
    const stop = new AbortController();
    if (what === 'a refused write') {
      const saved = await session.save(call('upsert_record', { object: 'nothing', values: {} }));
      if (saved.ended) throw new Error('not saved');
      const actionId = required(saved.calls[0]).actionId;
      settle = () => w.runtime.carry(session.lease, actionId);
    } else {
      const saved = await session.save(call('notes_update', { notes: 'x' }));
      if (saved.ended) throw new Error('not saved');
      const { actionId } = required(saved.calls[0]);
      await w.runtime.carry(session.lease, actionId);
      await inWorkspace(w.sql, w.workspaceId, async (tx) => {
        const { id: asked } = await reserveJobAction(tx, session.lease, {
          intent: {
            scope: 'call',
            actionId: randomUUID(),
            decisionId: required((await w.actions(id))[0]?.decision_id),
            position: 1,
          },
          operation: { kind: 'model', operation: 'model.generate' },
          input: { instructions: 'Sort.', output: {} },
        });
        await tx`update job_actions set dispatch_run_id=${session.lease.runId},
          dispatch_fence=${session.lease.fence}::bigint where id=${asked}`;
      });
      const model = jobModelWorker({
        sql: w.sql,
        tokens: { issueJobModel: () => Promise.reject(new Error('not asked')) },
        origin: new URL('http://models.test'),
        model: 'claude-sonnet-5-6',
        dailyLimit: 0,
        price: () => 0,
      });
      const run = { lease: session.lease, attempt: 1, effectsUntil: new Date(Date.now() + 60_000) };
      settle = () => model(run, stop.signal);
    }
    let settled: Promise<unknown> | undefined;
    // As a delivery does: the agent's routing, then the assignment.
    await inWorkspace(w.sql, w.workspaceId, async (tx) => {
      await tx`set local lock_timeout='500ms'`;
      await lockPlanRouting(tx, w.workspaceId, agent.id);
      settled = settle();
      const [me] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
      await vi.waitFor(
        async () =>
          expect(
            await w.owner`select 1 from pg_stat_activity
              where ${required(me).pid}=any(pg_blocking_pids(pid))`,
          ).not.toHaveLength(0),
        { timeout: 10_000, interval: 25 },
      );
      await tx`select 1 from jobs where id=${id} for update`;
    });
    await vi.waitFor(async () => expect((await w.actions(id)).at(-1)?.status).toBe('failed'), {
      timeout: 10_000,
      interval: 25,
    });
    stop.abort();
    await settled;
  },
);

it('replays a local result when the worker loses the response immediately after commit', async () => {
  const w = await agentWorld(db);
  const id = await w.start((await w.agent()).id, { goal: 'Create Noa' });
  const session = required(await w.claim(id));
  await session.open();
  const saved = await session.save(
    call('upsert_record', { object: 'person', values: { name: { first: 'Noa', last: 'Once' } } }),
  );
  if (saved.ended) throw new Error('not saved');
  const actionId = required(saved.calls[0]).actionId;
  const callTool = w.host.call.bind(w.host);
  w.host.call = async (...args) => {
    const result = await callTool(...args);
    if (result.ok) throw new Error('lost after commit');
    return result;
  };
  await expect(w.runtime.carry(session.lease, actionId)).rejects.toThrow('lost after commit');
  w.host.call = callTool;
  await loseWorker(w, session.lease.runId);
  const next = required(await w.claim(id));
  await next.open();
  const records =
    await w.owner`select id from records where workspace_id=${w.workspaceId} and label='Noa Once'`;
  expect(records).toHaveLength(1);
  const replay = await w.runtime.carry(next.lease, actionId);
  expect(replay.output).toMatchObject({ id: required(records[0]).id });
});

it('skips watch delivery when the writer has agents disabled', async () => {
  const w = await agentWorld(db);
  const person = await dana(w);
  const id = await w.start((await w.agent()).id, { goal: 'Watch' });
  await w.run(id, [call('watch_set', { recordId: person, reason: 'Changed' }), waitFor('watch')]);
  vi.stubEnv('RETAINER_AGENTS', 'false');
  try {
    await updateRecord(w.sql, w.caller, person, { jobTitle: 'Manager' });
    expect((await w.inbox(id)).filter((e) => e.kind === 'watch')).toHaveLength(0);
  } finally {
    vi.stubEnv('RETAINER_AGENTS', 'true');
  }
  await updateRecord(w.sql, w.caller, person, { jobTitle: 'Owner' });
  expect((await w.inbox(id)).filter((e) => e.kind === 'watch')).toHaveLength(1);
});

it('does not claim an assignment after its workspace inbox is disabled', async () => {
  const w = await agentWorld(db);
  const id = await w.start((await w.agent()).id, { about: await dana(w) });
  await w.owner`update extension_installations set state='disabled' where id=${w.mail.account.installationId}`;
  expect(await w.claim(id)).toBeUndefined();
  expect((await w.job(id)).runs_started).toBe(0);
});
