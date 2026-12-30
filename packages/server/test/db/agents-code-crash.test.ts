import { describe, expect, it } from 'vitest';
import { createRecord } from '../../src/records/service.js';
import { codeWorld } from '../helpers/agent-code.js';
import { call, finish, required, result } from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';

/**
 * The fifth crash case of docs/specs/persistent-agents-evaluation.md §2, in the
 * real sandbox: a function that books, sends and writes loses its worker
 * between two steps.
 */
const db = useTestDatabase();
const DANA = 'dana@example.com';

const BOOK = `
export const tools = {
  bookAndConfirm: tool({
    description: 'Book the visit and confirm it by email.',
    input: {
      type: 'object',
      properties: { patientId: { type: 'string' } },
      required: ['patientId'],
      additionalProperties: false,
    },
    async run(input, ctx) {
      const patient = await ctx.get_context('patient', { record: input.patientId });
      const visit = await ctx.upsert_record('book', {
        object: 'task',
        values: { title: 'Visit with ' + patient.record.label },
      });
      await ctx.email_send('confirm', { to: ['${DANA}'], subject: 'Your visit', text: 'See you.' });
      await ctx.upsert_record('stage', {
        object: 'person',
        id: input.patientId,
        values: { jobTitle: 'booked' },
      });
      return { visit: visit.id, at: ctx.now, random: Math.random() };
    },
  }),
};
`;
const ask = call('ask', { question: 'Did my email to Dana arrive?' });

async function fixture() {
  const w = await codeWorld(db);
  const person = (
    await createRecord(w.sql, w.caller, 'person', {
      name: { first: 'Dana', last: 'Levi' },
      emails: DANA,
    })
  ).id;
  const agent = await w.codeAgent(BOOK);
  const id = await w.start(agent.id, { about: person });
  const tasks = () => w.owner<{ id: string; label: string }[]>`select r.id,r.label from records r
    join object_types o on o.id=r.object_type_id where r.workspace_id=${w.workspaceId}
      and o.name_singular='task'`;
  const rows = async () =>
    (await w.actions(id)).map(({ step, status, error_code }) => ({ step, status, error_code }));
  return { w, person, agent, id, tasks, rows };
}

describe.concurrent('a worker dies inside a function that books, sends and writes', () => {
  for (const [name, at, when] of [
    ['after a write committed', 'book', 'after'],
    ['before the send left', 'confirm', 'before'],
    ['after the last step', 'stage', 'after'],
  ] as const)
    it(`${name}: the next run carries it on and repeats no step`, async () => {
      const { w, person, id, tasks } = await fixture();
      const child = await w.childWorker();
      const died = new Promise((resolve) => child.once('exit', (_code, signal) => resolve(signal)));
      let killed = false;
      w.hooks[when] = (step) => {
        if (killed || step.step !== at) return undefined;
        killed = true;
        child.kill('SIGKILL');
        // Its answer goes nowhere, as nobody is left to read it.
        return died;
      };
      const first = required(await w.claim(id));
      expect(await first.open()).toBeUndefined();
      // The run's own role dies too: nothing waits for the result.
      const saved = await first.save(call('bookAndConfirm', { patientId: person }));
      const role = w.runtime
        .carry(first.lease, required((saved.ended ? [] : saved.calls)[0]).actionId)
        .catch((error: { code?: string }) => error.code);
      expect(await died).toBe('SIGKILL');
      await w.expireLease(id);
      await role;

      w.work();
      const { ended, turns } = await w.run(id, [
        (turn) => {
          // The call was finished before the model was asked again.
          expect(turn.context).toMatch(/bookAndConfirm[^\n]*→[^\n]*visit/);
          return finish('Booked.');
        },
      ]);
      expect(ended.state).toBe('done');
      expect(turns).toHaveLength(1);
      expect(await tasks()).toMatchObject([{ label: 'Visit with Dana Levi' }]);
      expect(w.mail.requests).toHaveLength(1);
      const written = await w.owner`select a.id from field_assertions a join fields f
        on f.id=a.field_id where a.record_id=${person} and f.name='jobTitle'`;
      expect(written).toHaveLength(1);
      const [fn] = (await w.actions(id)).filter((action) => action.kind === 'function');
      expect(fn).toMatchObject({ status: 'done', result: { visit: (await tasks())[0]?.id } });
      const steps = (await w.actions(id)).filter((action) => action.parent_id === fn?.id);
      expect(steps.map(({ step }) => step).sort()).toEqual(['book', 'confirm', 'patient', 'stage']);
      expect(w.errors).toEqual([]);
    }, 90_000);

  it('ends the call when a step comes back with a different request, and the run goes on', async () => {
    const { w, person, id } = await fixture();
    w.work();
    const twice = `
export const tools = {
  twice: tool({
    description: 'Writes two things under one name.',
    input: { type: 'object', properties: {}, additionalProperties: false },
    async run(_input, ctx) {
      await ctx.upsert_record('save', { object: 'task', values: { title: 'One' } });
      await ctx.upsert_record('save', { object: 'task', values: { title: 'Two' } });
      return 'both';
    },
  }),
};`;
    void person;
    const agent = await w.codeAgent(twice);
    const other = await w.start(agent.id);
    const { turns } = await w.run(other, [
      call('twice', {}),
      (turn) => {
        expect(result(turn).error).toMatchObject({ code: 'intent_conflict' });
        return finish('Told.');
      },
    ]);
    expect(turns).toHaveLength(2);
    expect((await w.callOf(other)).status).toBe('failed');
    expect((await w.actions(other)).filter(({ step }) => step === 'save')).toHaveLength(1);
    void id;
  }, 60_000);

  it('stops at an unknown send, refuses another call, and finishes once it is settled', async () => {
    const { w, person, id, rows } = await fixture();
    w.work();
    w.mail.mode = 'lose';
    const first = await w.run(id, [
      call('bookAndConfirm', { patientId: person }),
      (turn) => {
        expect(result(turn).error).toMatchObject({
          code: 'effect_unresolved',
          message: expect.stringContaining('stopped at a step'),
        });
        return call('bookAndConfirm', { patientId: person });
      },
      (turn) => {
        expect(result(turn).error).toMatchObject({ code: 'continued' });
        return ask;
      },
    ]);
    expect(first.ended.state).toBe('needs_you');
    // The step after the send never ran.
    expect((await rows()).some(({ step }) => step === 'stage')).toBe(false);
    const send = required((await w.actions(id)).find(({ step }) => step === 'confirm'));
    expect(send.status).toBe('unknown');

    await w.agents.resolveAction(w.caller, id, send.id, { outcome: 'done' });
    const second = await w.run(id, [
      (turn) => {
        expect(turn.context).toMatch(/visit/);
        return finish('Booked.');
      },
    ]);
    expect(second.ended.state).toBe('done');
    expect(await w.callOf(id)).toMatchObject({ status: 'done' });
    expect(w.mail.requests).toHaveLength(1);
    expect((await rows()).filter(({ step }) => step === 'stage')).toMatchObject([
      { status: 'done' },
    ]);
  }, 60_000);
});
