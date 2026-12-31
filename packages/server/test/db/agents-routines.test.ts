import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { AgentTrigger } from '@retainer/shared';
import { describe, expect, it, vi } from 'vitest';
import { resolveJobAction } from '../../src/assignment-runtime/actions.js';
import { lockPlanRouting } from '../../src/assignment-runtime/delivery.js';
import { inWorkspace } from '../../src/db/tx.js';
import { createRecord, patchRecord } from '../../src/records/service.js';
import { getSchema } from '../../src/schema/compiled.js';
import { codeWorld } from '../helpers/agent-code.js';
import { call, finish, repeated, required, type ScriptedAnswer } from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';

/** Routines in the real sandbox, started by triggers (docs/specs/agents-rebuild-step-2.md §7). */
vi.stubEnv('RETAINER_AGENTS', 'true');
const db = useTestDatabase();
const DANA = 'dana@example.com';

const routine = (body: string, rest = '') => `
export const routines = {
  async confirm(event: RoutineEvent, ctx: Ctx) { ${body} },
};
${rest}`;
const mail = (step: string) =>
  `await ctx.email_send('${step}', { to: ['${DANA}'], subject: 'Your visit', text: '${step}' });`;
const task = (step: string) =>
  `await ctx.upsert_record('${step}', { object: 'task', values: { title: '${step}' } });`;

async function world(options: Parameters<typeof codeWorld>[1] = {}) {
  const w = await codeWorld(db, options);
  const schema = await inWorkspace(w.sql, w.workspaceId, (tx) => getSchema(tx, w.workspaceId));
  const type = required(schema.objectsByName.get('person'));
  const title = required(type.fieldsByName.get('jobTitle')).key;
  const trigger = (changes: Partial<AgentTrigger> = {}): AgentTrigger => ({
    name: 'booked',
    on: {
      kind: 'record_change',
      objectTypeId: type.id,
      operation: 'update',
      fieldKey: title,
      enteredValue: 'Booked',
    },
    do: { routine: 'confirm' },
    key: 'record',
    ...changes,
  });
  const dana = (
    await createRecord(w.sql, w.caller, 'person', {
      name: { first: 'Dana', last: 'Levi' },
      emails: DANA,
      jobTitle: 'Patient',
    })
  ).record.id;
  /** Books Dana, which fires the trigger, and returns the assignment. */
  async function book(planId: string) {
    for (const jobTitle of ['Patient', 'Booked'])
      await patchRecord(w.sql, w.caller, dana, { values: { jobTitle } });
    await w.triggers.process(w.workspaceId);
    const [job] = await w.owner<
      { id: string }[]
    >`select id from assignments where agent_id=${planId}
      order by started_at desc limit 1`;
    return required(job).id;
  }
  /** One run of an assignment whose next delivery is a routine's. The model is never asked. */
  async function runs(id: string) {
    const session = required(await w.claim(id));
    return required(await session.open());
  }
  const lastRun = async (id: string) =>
    required(
      (
        await w.owner<
          { state: string; failure_code: string | null; model_answers: number }[]
        >`select state,failure_code,model_answers from assignment_runs where assignment_id=${id}
          order by number desc limit 1`
      )[0],
    );
  const calls = async (id: string) =>
    (await w.actions(id)).filter((action) => action.kind === 'function');
  return { ...w, trigger, dana, book, runs, lastRun, calls };
}

type World = Awaited<ReturnType<typeof world>>;
type Session = NonNullable<Awaited<ReturnType<World['claim']>>>;

describe.concurrent('a routine', () => {
  it('runs without a model and finishes the assignment', async () => {
    const w = await world();
    const agent = await w.codeAgent(
      routine(`${task('Confirm')} return { outcome: event.trigger + ' ' + event.record!.id };`),
      { triggers: [w.trigger()] },
    );
    w.work();
    const id = await w.book(agent.id);
    expect(await w.runs(id)).toMatchObject({ state: 'done' });
    expect(await w.agents.getAssignment(w.caller, id)).toMatchObject({
      state: 'done',
      outcome: `booked ${w.dana}`,
      goal: expect.stringContaining('confirm'),
    });
    expect(await w.lastRun(id)).toMatchObject({ model_answers: 0, failure_code: null });
    expect(await w.calls(id)).toMatchObject([{ operation: 'confirm', status: 'done' }]);
  }, 60_000);

  it('waits as it asks, and is called again with the reason', async () => {
    const w = await world();
    const agent = await w.codeAgent(
      routine(`
        if (event.wakeup) return { outcome: 'woke for ' + event.wakeup.reason };
        return { wait: { at: new Date(Date.now() + 3_600_000).toISOString(), reason: 'the visit' } };`),
      { triggers: [w.trigger()] },
    );
    w.work();
    const id = await w.book(agent.id);
    await w.runs(id);
    expect(await w.job(id)).toMatchObject({ state: 'waiting' });
    expect(await w.claim(id)).toBeUndefined();
    await w.owner`update assignment_wakeups set at=clock_timestamp()-interval '1 second'
      where assignment_id=${id}`;
    await w.owner`update assignments set timer_at=clock_timestamp()-interval '1 second' where id=${id}`;
    await w.engine.tick(w.workspaceId, 50);
    await w.runs(id);
    expect(await w.agents.getAssignment(w.caller, id)).toMatchObject({
      state: 'done',
      outcome: 'woke for the visit',
    });
    expect(await w.calls(id)).toHaveLength(2);
  }, 60_000);

  it('is not run again after it failed, and the next trigger runs it as a new call', async () => {
    const w = await world();
    const agent = await w.codeAgent(
      routine(
        `${task('Tried')} if (!(await ctx.query_records('look', { object: 'task', filter: { title: { eq: 'Fixed' } } }) as any).records?.length) throw new Error('no fix yet');`,
      ),
      { triggers: [w.trigger()] },
    );
    w.work();
    const id = await w.book(agent.id);
    await w.runs(id);
    expect(await w.lastRun(id)).toMatchObject({ failure_code: 'routine_failed' });
    expect(await w.job(id)).toMatchObject({ next_run_at: null });
    expect(await w.claim(id)).toBeUndefined();
    expect(await w.calls(id)).toMatchObject([
      { status: 'failed', result: { message: expect.stringContaining('no fix yet') } },
    ]);

    await createRecord(w.sql, w.caller, 'task', { title: 'Fixed' });
    expect(await w.book(agent.id)).toBe(id);
    await w.runs(id);
    expect(await w.agents.getAssignment(w.caller, id)).toMatchObject({ state: 'done' });
  }, 60_000);

  it('leaves the model to answer a message, with the failure in its history', async () => {
    const w = await world();
    const agent = await w.codeAgent(routine(`throw new Error('the calendar is closed');`), {
      triggers: [w.trigger()],
    });
    w.work();
    const id = await w.book(agent.id);
    await w.runs(id);
    await w.agents.messageAssignment(w.caller, id, {
      text: 'Please do it by hand.',
      idempotencyKey: 'one',
    });
    const { turns } = await w.run(id, [finish()]);
    expect(turns[0]?.context).toContain('Please do it by hand.');
    expect(turns[0]?.context).toContain('the calendar is closed');
  }, 60_000);

  it('waits for an unknown step, and its ending applies once that is settled', async () => {
    const w = await world();
    const agent = await w.codeAgent(
      routine(`${mail('invite')} ${task('After')} return { outcome: 'invited' };`),
      { triggers: [w.trigger()] },
    );
    w.work();
    w.mail.mode = 'lose';
    const id = await w.book(agent.id);
    await w.runs(id);
    const [call] = await w.calls(id);
    expect(call).toMatchObject({ status: 'unknown' });
    expect(await w.claim(id)).toBeUndefined();
    const step = required((await w.actions(id)).find((action) => action.effect_class === 'send'));
    await w.agents.resolveAction(w.caller, id, step.id, { outcome: 'done' });
    await w.runs(id);
    expect(await w.calls(id)).toMatchObject([{ id: required(call).id, status: 'done' }]);
    // Nobody knows the message the member says arrived, so no answer to it can come here.
    expect(await w.job(id)).toMatchObject({ state: 'done', send_count: 1 });
    expect(w.mail.requests).toHaveLength(1);
  }, 60_000);

  it('is settled by the model while something else is delivered to the assignment', async () => {
    const w = await world();
    const agent = await w.codeAgent(routine(mail('invite')), { triggers: [w.trigger()] });
    w.work();
    w.mail.mode = 'lose';
    const id = await w.book(agent.id);
    await w.runs(id);
    const step = required((await w.actions(id)).find((action) => action.effect_class === 'send'));
    await w.agents.messageAssignment(w.caller, id, { text: 'It arrived.', idempotencyKey: 'a' });
    const session = required(await w.claim(id));
    await session.open();
    const saved = await session.save(
      call('action_resolve', { actionId: step.id, outcome: 'done', evidence: 'Told so.' }),
    );
    if (saved.ended) throw new Error('not saved');
    const resolve = required(saved.calls[0]).actionId;
    let settled: Promise<unknown> | undefined;
    // As a delivery does: the agent's routing, then the assignment.
    await inWorkspace(w.sql, w.workspaceId, async (tx) => {
      await tx`set local lock_timeout='500ms'`;
      await lockPlanRouting(tx, w.workspaceId, agent.id);
      settled = w.runtime.carry(session.lease, resolve);
      const [me] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
      await w.waitFor(async () =>
        expect(
          await w.owner`select 1 from pg_stat_activity
            where ${required(me).pid}=any(pg_blocking_pids(pid))`,
        ).not.toHaveLength(0),
      );
      await tx`select 1 from assignments where id=${id} for update`;
    });
    expect(await settled).toMatchObject({ output: { resolved: true } });
  }, 60_000);

  it('leaves its assignment open for the answer to an email it sent', async () => {
    const w = await world();
    const agent = await w.codeAgent(routine(mail('invite')), { triggers: [w.trigger()] });
    w.work();
    const id = await w.book(agent.id);
    await w.runs(id);
    expect(await w.job(id)).toMatchObject({ state: 'waiting', send_count: 1 });
    const { threadId } = required(w.mail.accepted[0]);
    const reply = await w.deliver({ threadId, from: DANA, text: 'I will be there.' });
    expect(reply).toMatchObject({ owner: id, delivered: true });
    const { turns } = await w.run(id, [finish()]);
    expect(turns[0]?.context).toContain('I will be there.');
  }, 60_000);

  it.each([
    ['an outcome that is too long', `return { outcome: 'x'.repeat(4001) };`],
    [
      'a wait without a reason',
      `return { wait: { at: new Date(Date.now() + 3_600_000).toISOString(), reason: '' } };`,
    ],
    ['text the database cannot hold', `return { outcome: 'a\\0b' };`],
  ])(
    'fails once for %s, and what waits behind it runs',
    async (_what, body) => {
      const w = await world();
      const agent = await w.codeAgent(routine(body), { triggers: [w.trigger()] });
      w.work();
      const id = await w.book(agent.id);
      await w.runs(id);
      expect(await w.lastRun(id)).toMatchObject({ failure_code: 'routine_failed' });
      expect(await w.job(id)).toMatchObject({ next_run_at: null });
      await w.agents.messageAssignment(w.caller, id, { text: 'By hand.', idempotencyKey: 'one' });
      const { turns } = await w.run(id, [finish()]);
      expect(turns[0]?.context).toContain('By hand.');
    },
    60_000,
  );

  it('fails when the member drops its call', async () => {
    const w = await world();
    const agent = await w.codeAgent(routine(mail('invite')), { triggers: [w.trigger()] });
    w.work();
    w.mail.mode = 'lose';
    const id = await w.book(agent.id);
    await w.runs(id);
    const [call] = await w.calls(id);
    await w.agents.resolveAction(w.caller, id, required(call).id, { outcome: 'dropped' });
    await w.runs(id);
    expect(await w.lastRun(id)).toMatchObject({ failure_code: 'routine_failed' });
    expect(await w.claim(id)).toBeUndefined();
  }, 60_000);

  it('says so when the code no longer exports it', async () => {
    const w = await world();
    const agent = await w.codeAgent(routine('return;'), { triggers: [w.trigger()] });
    const id = await w.book(agent.id);
    const definition = w.definition({ code: `export const routines = { async other() {} };` });
    await w.agents.saveVersion(w.caller, agent.id, { definition });
    await w.worker.check(w.workspaceId, AbortSignal.timeout(20_000));
    await w.waitFor(async () =>
      expect((await w.agents.get(w.caller, agent.id)).versionNumber).toBe(2),
    );
    await w.runs(id);
    expect(await w.lastRun(id)).toMatchObject({ failure_code: 'routine_missing' });
  }, 60_000);

  it('is carried on by the next run when the role is lost, with each step once', async () => {
    const w = await world();
    const agent = await w.codeAgent(
      routine(`${task('One')} ${mail('two')} return { outcome: 'both' };`),
      { triggers: [w.trigger()] },
    );
    const id = await w.book(agent.id);
    const first = required(await w.claim(id));
    let started = false;
    w.hooks.after = async () => {
      if (started) return;
      started = true;
      await w.expireLease(id);
    };
    w.work();
    await repeated(() => w.runtime.load(first.lease)).catch(() => {});
    await w.waitFor(async () => {
      const [run] =
        await w.owner`select 1 from assignment_runs where assignment_id=${id} and state='leased'
        and lease_until>clock_timestamp()`;
      expect(run).toBeUndefined();
    });
    const session = required(await w.claim(id));
    await session.open();
    expect(await w.calls(id)).toMatchObject([{ status: 'done' }]);
    expect(w.mail.accepted).toHaveLength(1);
    const tasks = await w.owner`select r.id from records r join object_types o
      on o.id=r.object_type_id where r.workspace_id=${w.workspaceId} and o.name_singular='task'`;
    expect(tasks).toHaveLength(1);
  }, 60_000);

  it('never shares a run with the model, whichever delivery came first', async () => {
    const w = await world();
    const agent = await w.codeAgent(routine(`${task('Mine')}`), { triggers: [w.trigger()] });
    w.work();
    const id = await w.start(agent.id, { about: w.dana, key: 'record' });
    // The model is running when the routine's start arrives.
    const session = required(await w.claim(id));
    await session.open();
    expect(await w.book(agent.id)).toBe(id);
    const next = await session.answer({
      calls: [{ tool: 'query_records', input: { object: 'task' } }],
    });
    expect(next).toBeUndefined();
    expect(session.turns.at(-1)?.events ?? '').not.toContain('confirm');
    await w.agents.messageAssignment(w.caller, id, {
      text: 'One more thing.',
      idempotencyKey: 'late',
    });
    const waited = await session.answer({ calls: [{ tool: 'finish', input: { outcome: 'x' } }] });
    if (!waited) await session.answer(finish());
    await w.runs(id);
    expect(await w.calls(id)).toMatchObject([{ status: 'done' }]);
    // The model finished and nothing else will wake it, so it ends after the routine.
    expect((await w.job(id)).state).toBe('done');
  }, 60_000);

  it('is called again for a wake-up it set in a step', async () => {
    const w = await world();
    const agent = await w.codeAgent(
      routine(`
        if (event.wakeup) return { outcome: 'woke for ' + event.wakeup.reason };
        await ctx.wakeup_set('later', { inMinutes: 60, reason: 'the visit' });`),
      { triggers: [w.trigger()] },
    );
    w.work();
    const id = await w.book(agent.id);
    await w.runs(id);
    expect(await w.job(id)).toMatchObject({ state: 'waiting' });
    await w.owner`update assignment_wakeups set at=clock_timestamp()-interval '1 second'
      where assignment_id=${id}`;
    await w.owner`update assignments set timer_at=clock_timestamp()-interval '1 second' where id=${id}`;
    await w.engine.tick(w.workspaceId, 50);
    await w.runs(id);
    expect(await w.agents.getAssignment(w.caller, id)).toMatchObject({
      state: 'done',
      outcome: 'woke for the visit',
    });
    expect(await w.lastRun(id)).toMatchObject({ model_answers: 0 });
  }, 60_000);

  it.each([
    [
      'returned',
      `return { wait: { at: new Date(Date.now() + 3_600_000).toISOString(), reason: 'the visit' } };`,
    ],
    ['set in a step', `await ctx.wakeup_set('later', { inMinutes: 60, reason: 'the visit' });`],
  ])(
    'does not let the model wait for a wake-up it %s',
    async (_how, body) => {
      const w = await world();
      const agent = await w.codeAgent(routine(body), { triggers: [w.trigger()] });
      w.work();
      const id = await w.book(agent.id);
      await w.runs(id);
      expect(await w.job(id)).toMatchObject({ state: 'waiting' });
      await w.agents.messageAssignment(w.caller, id, {
        text: 'Ask Dana after the visit.',
        idempotencyKey: randomUUID(),
      });
      const wait = call('wait', { for: 'wakeup', note: 'After the visit.' });
      await w.run(id, [
        (turn) => {
          expect(turn.context).toMatch(/Pending wake-up .*the visit \(it calls the routine/);
          return wait;
        },
        (turn) => {
          const refused = JSON.stringify(turn.results);
          expect(refused).toContain('wait_without_wake');
          expect(refused).toContain('wait for routine');
          return call('wakeup_set', { inMinutes: 61, reason: 'Ask Dana.' });
        },
        // Its own does wake it.
        wait,
      ]);
      expect(await w.job(id)).toMatchObject({ state: 'waiting' });
    },
    60_000,
  );

  it('keeps the standing assignment of a schedule, and its notes, from tick to tick', async () => {
    const w = await world();
    const agent = await w.codeAgent(
      routine(`await ctx.notes_update('note', { notes: ctx.assignment.notes + 'x' });
        return { outcome: 'noted' };`),
      {
        triggers: [
          w.trigger({ name: 'daily', on: { kind: 'schedule', cron: '0 9 * * *' }, key: 'trigger' }),
        ],
      },
    );
    w.work();
    const ids = new Set<string>();
    for (let tick = 0; tick < 3; tick++) {
      await w.owner`update assignment_delivery_receipts set source_id='past/'||source_id
        where agent_id=${agent.id} and source_kind='schedule'`;
      await w.owner`update agent_triggers set next_tick_at=next_tick_at-interval '1 day',
        due_at=clock_timestamp()-interval '1 second' where agent_id=${agent.id}`;
      await w.triggers.process(w.workspaceId);
      const [job] = await w.owner<
        { id: string }[]
      >`select id from assignments where agent_id=${agent.id}
        order by started_at desc limit 1`;
      ids.add(required(job).id);
      await w.runs(required(job).id);
    }
    expect(ids.size).toBe(1);
    const [id] = ids;
    expect(await w.agents.getAssignment(w.caller, required(id))).toMatchObject({
      state: 'waiting',
      notes: 'xxx',
    });
  }, 60_000);

  it('gets its standing assignment back from a model that has nothing to do', async () => {
    const w = await world();
    const daily = (cron: string) =>
      w.trigger({ name: 'daily', on: { kind: 'schedule', cron }, key: 'trigger' });
    const agent = await w.codeAgent(routine(`return { outcome: 'noted' };`), {
      triggers: [daily('0 9 * * *')],
    });
    w.work();
    const tick = async () => {
      await w.owner`update agent_triggers set next_tick_at=next_tick_at-interval '1 day',
        due_at=clock_timestamp()-interval '1 second' where agent_id=${agent.id} and status='enabled'`;
      await w.triggers.process(w.workspaceId);
      return w.owner<{ id: string }[]>`select id from assignments where agent_id=${agent.id}
        order by started_at desc`;
    };
    const [standing] = await tick();
    const { id } = required(standing);
    await w.runs(id);
    await w.agents.messageAssignment(w.caller, id, {
      text: 'She prefers mornings.',
      idempotencyKey: randomUUID(),
    });
    await w.run(id, [call('wait', { for: 'routine', note: 'Noted.' })]);
    expect(await w.job(id)).toMatchObject({ state: 'waiting' });
    // Nothing asks the model again. The next tick is the routine's, on the same assignment.
    expect(await w.claim(id)).toBeUndefined();
    await w.owner`update assignment_delivery_receipts set source_id='past/'||source_id
      where agent_id=${agent.id} and source_kind='schedule'`;
    expect(await tick()).toHaveLength(1);
    await w.runs(id);
    expect(await w.lastRun(id)).toMatchObject({ model_answers: 0, failure_code: null });
  }, 60_000);

  /** A routine that asks to be called again in an hour, and is done then. */
  const again = routine(`if (event.wakeup) return { outcome: 'done' };
    return { wait: { at: new Date(Date.now() + 3_600_000).toISOString(), reason: 'later' } };`);
  const wake = async (w: World, id: string) => {
    await w.owner`update assignment_wakeups set at=clock_timestamp()-interval '1 second' where assignment_id=${id}`;
    await w.owner`update assignments set timer_at=clock_timestamp()-interval '1 second' where id=${id}`;
    await w.engine.tick(w.workspaceId, 50);
  };
  const say = (w: World, id: string) =>
    w.agents.messageAssignment(w.caller, id, { text: 'A word.', idempotencyKey: randomUUID() });

  it('ends an assignment that the model left to it', async () => {
    const w = await world();
    const agent = await w.codeAgent(again, { triggers: [w.trigger()] });
    w.work();
    const id = await w.book(agent.id);
    await w.runs(id);
    await say(w, id);
    await w.run(id, [call('wait', { for: 'routine', note: 'Noted.' })]);
    await wake(w, id);
    expect(await w.runs(id)).toMatchObject({ state: 'done' });
  }, 60_000);

  it('ends an assignment that the model finished while its delivery waited', async () => {
    const w = await world();
    const agent = await w.codeAgent(again, { triggers: [w.trigger()] });
    w.work();
    const id = await w.book(agent.id);
    await w.runs(id);
    await say(w, id);
    const session = required(await w.claim(id));
    await session.open();
    await wake(w, id);
    await session.answer(finish());
    expect(await w.job(id)).toMatchObject({ state: 'running' });
    expect(await w.runs(id)).toMatchObject({ state: 'done' });
  }, 60_000);

  it('ends an assignment the model finished, whatever the model had left to wake it', async () => {
    const w = await world();
    const agent = await w.codeAgent(routine(`${task('Mine')}`), { triggers: [w.trigger()] });
    w.work();
    const id = await w.start(agent.id, { about: w.dana, key: 'record' });
    const at = new Date(Date.now() + 3 * 86_400_000).toISOString();
    await w.run(id, [
      call('email_send', { to: [DANA], subject: 'Your visit', text: 'See you soon.' }),
      call('wakeup_set', { at, reason: 'Remind Dana of her visit.' }),
      call('wait', { for: 'wakeup', note: 'Until the visit.' }),
    ]);
    await say(w, id);
    const session = required(await w.claim(id));
    await session.open();
    expect(await w.book(agent.id)).toBe(id);
    await session.answer(finish());
    expect(await w.job(id)).toMatchObject({ state: 'running' });
    expect(
      await w.owner`select 1 from assignment_wakeups where assignment_id=${id} and cancelled_at is null`,
    ).toEqual([]);
    expect(await w.runs(id)).toMatchObject({ state: 'done' });
    expect(await w.calls(id)).toMatchObject([{ status: 'done' }]);
  }, 60_000);

  it.each([
    ['a function that would send again', `${mail('one')} ${mail('two')} return 'both';`],
    ['an email', null],
  ])(
    'ends an assignment the model finished while %s had no known result',
    async (_what, body) => {
      const w = await world();
      const agent = await w.codeAgent(
        routine(
          `${task('Mine')}`,
          `export const tools = { act: tool({ description: 'Act.',
          input: { type: 'object', properties: {}, additionalProperties: false },
          async run(_input, ctx) { ${body ?? 'return 1;'} } }) };`,
        ),
        { triggers: [w.trigger()] },
      );
      w.work();
      w.mail.mode = 'lose';
      const id = await w.start(agent.id, { about: w.dana, key: 'record' });
      await w.run(id, [
        body
          ? call('act', {})
          : call('email_send', { to: [DANA], subject: 'Your visit', text: 'See you.' }),
        call('ask', { question: 'Did it arrive?' }),
      ]);
      w.mail.mode = 'accept';
      await say(w, id);
      const session = required(await w.claim(id));
      await session.open();
      await w.book(agent.id);
      await session.answer(finish('They cancelled.'));
      expect(await w.runs(id)).toMatchObject({ state: 'done' });
      expect(await w.agents.getAssignment(w.caller, id)).toMatchObject({
        outcome: 'They cancelled.',
      });
      // The first one arrived after all. Nothing goes on from there.
      const sent = required((await w.actions(id)).find((a) => a.effect_class === 'send'));
      await w.agents.resolveAction(w.caller, id, sent.id, { outcome: 'done' });
      expect(await w.claim(id)).toBeUndefined();
      expect(w.mail.requests).toHaveLength(1);
    },
    60_000,
  );

  /** The model's ending is saved, its run is lost for good, and the next run settles it. */
  const endsLater = async (w: World, session: Session, id: string, answer: ScriptedAnswer) => {
    await session.save(answer);
    await w.engine.fail(session.lease, 'worker_lost');
    for (let attempt = 2; attempt <= 3; attempt++)
      await w.engine.fail(required(await w.claim(id)).lease, 'worker_lost');
    return async () => {
      await w.owner`update assignments set next_run_at=clock_timestamp(),retry_after=null where id=${id}`;
      await required(await w.claim(id)).open();
    };
  };

  it('saves a budget question before running a queued routine', async () => {
    const w = await world();
    const agent = await w.codeAgent(routine(task('Ready')), {
      triggers: [w.trigger()],
      limits: { days: 30, runs: 20, sends: 5, modelUsd: 0.005 },
    });
    w.work();
    const id = await w.start(agent.id, { about: w.dana, key: 'record' });
    const session = required(await w.claim(id));
    await session.open();
    await session.answer(call('notes_update', { notes: 'One' }));
    await session.answer(call('notes_update', { notes: 'Two' }));
    await w.book(agent.id);
    await session.answer(call('ask', { question: 'Please take over?' }));
    await w.runs(id);
    expect((await w.agents.getAssignment(w.caller, id)).questionsForYou).toMatchObject([
      { question: 'Please take over?' },
    ]);
  }, 60000);

  it.each([2, 20])(
    'respects the last run behind a budget hold with %i runs',
    async (runs) => {
      const w = await world();
      const agent = await w.codeAgent(routine(task('Ready')), {
        triggers: [w.trigger()],
        limits: { days: 30, runs, sends: 5, modelUsd: 0.005 },
      });
      w.work();
      const id = await w.start(agent.id, { about: w.dana, key: 'record' });
      const session = required(await w.claim(id));
      await session.open();
      await session.answer(call('notes_update', { notes: 'One' }));
      await session.answer(call('notes_update', { notes: 'Two' }));

      await session.answer(call('ask', { question: 'Please take over?' }));
      await say(w, id);
      await w.runs(id);
      expect(await w.claim(id)).toBeUndefined();
      expect(await w.book(agent.id)).toBe(id);
      await w.runs(id);
      if (runs > 2) {
        expect(await w.lastRun(id)).toMatchObject({ model_answers: 0 });
        await w.runs(id);
      }
      expect(await w.job(id)).toMatchObject({ state_reason: 'model_budget' });
      expect(await w.claim(id)).toBeUndefined();
    },
    60000,
  );

  it('ends an assignment whose finish only a later run could settle', async () => {
    const w = await world();
    const agent = await w.codeAgent(routine(task('Mine')), { triggers: [w.trigger()] });
    w.work();
    const id = await w.start(agent.id, { about: w.dana, key: 'record' });
    await w.run(id, [
      call('email_send', { to: [DANA], subject: 'Your visit', text: 'See you soon.' }),
      call('wait', { for: 'reply', note: 'For Dana.' }),
    ]);
    await say(w, id);
    const session = required(await w.claim(id));
    await session.open();
    const settle = await endsLater(w, session, id, finish('They cancelled.'));
    await w.book(agent.id);
    await settle();
    expect(await w.runs(id)).toMatchObject({ state: 'done' });
    expect(await w.agents.getAssignment(w.caller, id)).toMatchObject({
      outcome: 'They cancelled.',
    });
  }, 60_000);

  it('keeps an assignment whose wait after a finish only a later run could settle', async () => {
    const w = await world();
    const agent = await w.codeAgent(again, { triggers: [w.trigger()] });
    w.work();
    const id = await w.start(agent.id, { about: w.dana, key: 'record' });
    const first = required(await w.claim(id));
    await first.open();
    await w.book(agent.id);
    await first.answer(finish());
    expect(await w.runs(id)).toMatchObject({ state: 'waiting' });
    expect(
      (await w.owner`select model_finish from assignments where id=${id}`)[0]?.model_finish,
    ).toMatchObject({ outcome: expect.any(String) });
    // The same assignment across a deploy, after the model settled and before the routine finishes.
    await w.owner`update assignments set model_finish=null where id=${id}`;
    await w.owner.unsafe(
      await readFile(
        new URL('../../drizzle/0345_backfill_assignment_finish.sql', import.meta.url),
        'utf8',
      ),
    );
    expect(
      (await w.owner`select model_finish from assignments where id=${id}`)[0]?.model_finish,
    ).toMatchObject({ outcome: expect.any(String) });
    // The routine is called again in an hour. Until then a member takes it up once more.
    await say(w, id);
    const session = required(await w.claim(id));
    await session.open();
    await session.answer(
      call('email_send', { to: [DANA], subject: 'Your visit', text: 'Shall we book again?' }),
    );
    // As if it had been sent before the finish, so only the newer wait keeps the assignment.
    await w.owner`update assignment_actions set created_at=created_at-interval '1 day'
      where assignment_id=${id} and effect_class='send'`;
    await w.owner`update assignment_threads set created_at=created_at-interval '1 day' where assignment_id=${id}`;
    await (await endsLater(w, session, id, call('wait', { for: 'reply', note: 'For Dana.' })))();
    expect(
      (await w.owner`select model_finish from assignments where id=${id}`)[0]?.model_finish,
    ).toBeNull();
    await wake(w, id);
    expect(await w.runs(id)).toMatchObject({ state: 'waiting' });
  }, 60_000);

  it('keeps an assignment the model finished for what the routine itself waits for', async () => {
    const w = await world();
    const agent = await w.codeAgent(routine(mail('invite')), { triggers: [w.trigger()] });
    w.work();
    const id = await w.start(agent.id, { about: w.dana, key: 'record' });
    const session = required(await w.claim(id));
    await session.open();
    await w.book(agent.id);
    await session.answer(finish());
    expect(await w.runs(id)).toMatchObject({ state: 'waiting' });
  }, 60_000);

  it('can be waited for while its delivery waits, or its call waits for a step', async () => {
    const w = await world();
    const agent = await w.codeAgent(routine(mail('invite')), { triggers: [w.trigger()] });
    w.work();
    w.mail.mode = 'lose';
    const id = await w.book(agent.id);
    await w.runs(id);
    await say(w, id);
    await w.run(id, [call('wait', { for: 'routine', note: 'It waits for the email.' })]);
    expect(await w.job(id)).toMatchObject({ state: 'waiting' });
    await say(w, id);
    const session = required(await w.claim(id));
    await session.open();
    const step = required((await w.actions(id)).find((action) => action.effect_class === 'send'));
    await w.agents.resolveAction(w.caller, id, step.id, { outcome: 'done' });
    await session.answer(call('wait', { for: 'routine', note: 'It goes on.' }));
    expect(await w.runs(id)).toMatchObject({ state: 'done' });
  }, 60_000);

  it('does not fail again when a step of its dropped call is settled', async () => {
    const w = await world();
    const agent = await w.codeAgent(routine(mail('invite')), { triggers: [w.trigger()] });
    w.work();
    w.mail.mode = 'lose';
    const id = await w.book(agent.id);
    await w.runs(id);
    const [dropped] = await w.calls(id);
    await w.agents.resolveAction(w.caller, id, required(dropped).id, { outcome: 'dropped' });
    await w.runs(id);
    const step = required((await w.actions(id)).find((action) => action.effect_class === 'send'));
    await w.agents.resolveAction(w.caller, id, step.id, { outcome: 'done' });
    const { turns } = await w.run(id, [finish()]);
    expect(turns).toHaveLength(1);
    expect(await w.lastRun(id)).toMatchObject({ failure_code: null });
  }, 60_000);

  it('is carried on when its step gets a result while a run that stopped with it ends', async () => {
    const w = await world();
    const agent = await w.codeAgent(routine(`${mail('invite')} return { outcome: 'sent' };`), {
      triggers: [w.trigger()],
    });
    w.work();
    w.mail.mode = 'lose';
    const id = await w.book(agent.id);
    const session = required(await w.claim(id));
    const settle = w.engine.settle.bind(w.engine);
    // As when this request found another one still sending the step, which now has its result.
    const spy = vi.spyOn(w.engine, 'settle').mockImplementationOnce(async (lease, report) => {
      const step = required((await w.actions(id)).find((a) => a.effect_class === 'send'));
      await w.owner`update assignment_actions set status='pending',finished_at=null where id=${step.id}`;
      await inWorkspace(w.sql, w.workspaceId, (tx) =>
        resolveJobAction(tx, w.workspaceId, step.id, required(step.dispatch_nonce), {
          status: 'done',
        }),
      );
      return settle(lease, report);
    });
    await session.open();
    spy.mockRestore();
    await w.runs(id);
    expect(await w.calls(id)).toMatchObject([{ status: 'done' }]);
  }, 60_000);

  it('ends when the next tick comes only after the assignment has expired', async () => {
    const w = await world();
    const agent = await w.codeAgent(routine(`return { outcome: 'noted' };`), {
      triggers: [
        w.trigger({ name: 'yearly', on: { kind: 'schedule', cron: '0 9 1 1 *' }, key: 'trigger' }),
      ],
    });
    w.work();
    await w.owner`update agent_triggers set next_tick_at=clock_timestamp()-interval '1 minute',
      due_at=clock_timestamp()-interval '1 second' where agent_id=${agent.id}`;
    await w.triggers.process(w.workspaceId);
    await w.owner`update agent_triggers set next_tick_at=clock_timestamp()+interval '200 days',
      due_at=clock_timestamp()+interval '200 days' where agent_id=${agent.id}`;
    const [job] = await w.owner<
      { id: string }[]
    >`select id from assignments where agent_id=${agent.id}`;
    expect(await w.runs(required(job).id)).toMatchObject({ state: 'done' });
  }, 60_000);

  it('leaves no wake-up behind when what it returned cannot be saved', async () => {
    const w = await world();
    const agent = await w.codeAgent(
      routine(
        `return { wait: { at: new Date(Date.now() + 3_600_000).toISOString(), reason: 'x'.repeat(4000) } };`,
      ),
      { triggers: [w.trigger()] },
    );
    w.work();
    const id = await w.book(agent.id);
    await w.owner`update assignments set notes=${w.owner.json({ text: 'n'.repeat(62_000) })}
      where id=${id}`;
    await w.runs(id);
    expect(await w.lastRun(id)).toMatchObject({ failure_code: 'routine_failed' });
    expect(await w.owner`select 1 from assignment_wakeups where assignment_id=${id}`).toHaveLength(
      0,
    );
  }, 60_000);
});
