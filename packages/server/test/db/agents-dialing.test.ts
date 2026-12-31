import type { AgentDefinition } from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import { callTo, phoneWorld } from '../helpers/agent-calls.js';
import { codeWorld } from '../helpers/agent-code.js';
import { newPhone } from '../helpers/agent-whatsapp.js';
import { call, expectError, finish, required, result } from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';

/** Who may call, and calls from code (docs/specs/agents-rebuild-step-5.md §4.3). */
const db = useTestDatabase();
const input = `{ type: 'object', properties: { to: { type: 'string' } }, additionalProperties: false }`;
const CODE = `export const tools = {
  remindByPhone: tool({
    description: 'Call the patient.',
    input: ${input},
    async run(input, ctx) {
      if (!input.to) refuse('Nobody to call.');
      return ctx.phone_call('call', { to: input.to, brief: 'Offer Tuesday.', opening: 'Hello.' });
    },
  }),
  twice: tool({
    description: 'Call twice.',
    input: ${input},
    async run(input, ctx) {
      await ctx.phone_call('one', { to: input.to ?? '', brief: 'One.', opening: 'Hello.' });
      await ctx.phone_call('two', { to: input.to ?? '', brief: 'Two.', opening: 'Hello.' });
    },
  }),
};
export const routines = {
  async dial(_event: RoutineEvent, ctx: Ctx) {
    await ctx.phone_call('call', { to: '+12025550123', brief: 'Hi.', opening: 'Hello.' });
  },
};`;

async function coded(tools: AgentDefinition['tools'] = ['query_records']) {
  const w = await phoneWorld(db, (world) => codeWorld(db, world));
  const agent = await w.codeAgent(CODE, { ...w.answers({ tools: [] }), tools });
  return { w, agent, to: newPhone() };
}

describe('phone_call that is not listed', () => {
  it('is not offered or taken, and calls are still answered', async () => {
    const w = await phoneWorld(db);
    const agent = await w.agent({ ...w.answers(), tools: ['query_records', 'upsert_record'] });
    const speaker = await required(await w.ring(newPhone())).claim();
    await speaker.finish();
    const id = required((await w.assignments(agent.id))[0]).id;
    await w.run(id, [
      (turn) => {
        expect(turn.context).toContain('Tuesday works.');
        return callTo(newPhone());
      },
      (turn) => {
        expect(result(turn).error).toBeTruthy();
        return call('call_brief_update', { text: 'They said Tuesday.' });
      },
      (turn) => {
        expect(result(turn).error).toBeUndefined();
        return finish();
      },
    ]);
    const session = required(await w.claim(await w.start(agent.id)));
    await session.open();
    const { load } = session;
    if (load.ended || load.pending) throw new Error('not opened');
    const names = load.tools.map(({ name }) => name);
    expect(names).toContain('call_brief_update');
    expect(names).not.toContain('phone_call');
    expect(w.twilio.placed).toHaveLength(0);
  });

  it('needs a number when it is listed', async () => {
    const w = await phoneWorld(db);
    await expect(w.agent({ tools: ['phone_call'] })).rejects.toMatchObject({
      code: 'phone_number_required',
    });
  });
});

describe('a call from code', () => {
  it('is placed once when the function returned, and ends the run', async () => {
    const { w, agent, to } = await coded();
    const stop = w.work();
    const id = await w.start(agent.id);
    const ran = await w.run(id, [call('remindByPhone', { to })]);
    expect(ran.ended.retrying).toBe(false);
    expect(w.twilio.placed).toHaveLength(1);
    expect((await w.job(id)).send_count).toBe(1);
    const speaker = await w.pickUp().claim();
    expect(JSON.stringify(speaker.session)).toContain('Offer Tuesday.');
    await speaker.finish();
    await w.run(id, [
      (turn) => {
        expect(turn.context).toContain('Tuesday works.');
        return finish();
      },
    ]);
    await stop();
    expect(w.twilio.placed).toHaveLength(1);
  });

  it('is refused beside other tool calls, twice in a function, and in a routine', async () => {
    const { w, agent, to } = await coded();
    const stop = w.work();
    const id = await w.start(agent.id);
    await w.run(id, [
      {
        calls: [
          { tool: 'remindByPhone', input: { to } },
          { tool: 'query_records', input: { object: 'person' } },
        ],
      },
      (turn) => {
        expect(result(turn).error).toBeTruthy();
        expect(result(turn, 1).error).toBeUndefined();
        return finish();
      },
    ]);
    expect(w.twilio.placed).toHaveLength(0);

    const second = await w.start(agent.id);
    await w.run(second, [
      call('twice', { to }),
      (turn) => {
        // The function failed, so the call it had saved is not placed either.
        expect(result(turn).error).toMatchObject({
          steps: [{ step: 'one', status: 'failed' }],
        });
        return finish();
      },
    ]);
    expect(w.twilio.placed).toHaveLength(0);
    await stop();
  });

  it('is not placed again after the worker of the run died', async () => {
    const { w, agent, to } = await coded();
    const id = await w.start(agent.id);
    const first = required(await w.claim(id));
    await first.open();
    const saved = await first.save(call('remindByPhone', { to }));
    if (saved.ended) throw new Error('not saved');
    const stop = w.work();
    // The function returned and nobody was left to place the call it saved.
    await w.waitFor(async () => {
      const carried = await w.runtime.carry(first.lease, required(saved.calls[0]).actionId);
      expect(carried).not.toHaveProperty('pending');
    });
    const before = w.twilio.placed.length;
    await w.expireLease(id);
    const next = await w.claim(id);
    if (next) await next.open();
    await w.expireLease(id);
    const third = await w.claim(id);
    if (third) await third.open();
    expect(before).toBeLessThanOrEqual(1);
    expect(w.twilio.placed).toHaveLength(1);
    await stop();
  });

  it('is held in a test', async () => {
    const { w, agent, to } = await coded();
    const stop = w.work();
    const receipt = await w.agents.test(w.caller, agent.id, {
      versionId: required(agent.versionId),
      goal: 'Remind them.',
      idempotencyKey: 'test-1',
    });
    if (receipt.result !== 'started') throw new Error('not started');
    await w.run(receipt.assignmentId, [call('remindByPhone', { to })]);
    const { test } = await w.agents.getAssignment(w.caller, receipt.assignmentId);
    expect(test?.ending).toMatchObject({ kind: 'phone_call', to });
    expect(w.twilio.placed).toHaveLength(0);
    await stop();
  });
});

it('refuses a call from the model that was not asked for by the definition', async () => {
  const { w, agent } = await coded(['query_records']);
  const id = await w.start(agent.id);
  await w.run(id, [
    callTo(newPhone()),
    (turn) => {
      expectError(turn, 'invalid_input');
      return finish();
    },
  ]);
});
