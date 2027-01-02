import { randomUUID } from 'node:crypto';
import type { AgentDefinition, AgentTestReceipt, TestAgentInput } from '@retainer/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { inWorkspace } from '../../src/db/tx.js';
import { setAgentWake } from '../../src/job-runtime/wake.js';
import { createRecord, patchRecord } from '../../src/records/service.js';
import { getSchema } from '../../src/schema/compiled.js';
import { phoneWorld } from '../helpers/agent-calls.js';
import { type CodeWorld, codeWorld } from '../helpers/agent-code.js';
import { newPhone } from '../helpers/agent-whatsapp.js';
import { agentWorld, call, finish, required, result, type Script } from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';

/** Test runs (docs/specs/agents-rebuild-step-4.md §5). Nothing here reaches anybody. */
vi.stubEnv('RETAINER_AGENTS', 'true');
const db = useTestDatabase();
const DANA = 'dana@example.com';

type Sample = Omit<TestAgentInput, 'versionId' | 'idempotencyKey'>;
type World = Pick<
  CodeWorld,
  'agents' | 'caller' | 'owner' | 'sql' | 'workspaceId' | 'run' | 'actions' | 'claim'
>;

function started(receipt: AgentTestReceipt) {
  if (receipt.result !== 'started') throw new Error(`not matched: ${receipt.reason.code}`);
  return receipt.assignmentId;
}

/** What tests use of any world. */
function tests<W extends World>(w: W) {
  const draft = async (definition: AgentDefinition, name = 'Draft') => {
    const { id, versionId } = await w.agents.create(w.caller, { name, definition });
    return { id, versionId: required(versionId) };
  };
  const test = (agent: { id: string; versionId: string | null }, sample: Sample, key?: string) =>
    w.agents.test(w.caller, agent.id, {
      versionId: required(agent.versionId),
      idempotencyKey: key ?? randomUUID(),
      ...sample,
    });
  /** Everything a business sees, which a test leaves as it was. */
  const outside = async () => {
    const [row] = await w.owner`select
      (select count(*)::int from records where workspace_id=${w.workspaceId}) as records,
      (select max(updated_at) from records where workspace_id=${w.workspaceId}) as changed,
      (select count(*)::int from field_assertions where workspace_id=${w.workspaceId}) as claims,
      (select count(*)::int from job_questions where workspace_id=${w.workspaceId}) as questions,
      (select count(*)::int from job_threads where workspace_id=${w.workspaceId}) as threads,
      (select count(*)::int from whatsapp_number_messages where workspace_id=${w.workspaceId}) as messages,
      (select count(*)::int from customer_conversations where workspace_id=${w.workspaceId}) as calls,
      (select count(*)::int from extension_jobs where workspace_id=${w.workspaceId}) as queued,
      (select count(*)::int from jobs where workspace_id=${w.workspaceId} and test is null) as assignments`;
    return row;
  };
  const read = (id: string) => w.agents.getAssignment(w.caller, id);
  /** Tests a sample with a scripted model, and reads what it came to. */
  const tried = async (
    agent: { id: string; versionId: string | null },
    sample: Sample,
    script: Script,
  ) => {
    const id = started(await test(agent, sample));
    const ran = await w.run(id, script);
    return { id, ran, detail: await read(id) };
  };
  return { ...w, draft, test, outside, read, tried };
}

const person = async (w: World, email = DANA, phone?: string) =>
  (
    await createRecord(w.sql, w.caller, 'person', {
      name: { first: 'Dana', last: 'Levi' },
      emails: email,
      ...(phone && { phones: phone }),
    })
  ).record.id;

const everywhere = async () => {
  const w = tests(await phoneWorld<CodeWorld>(db, (options) => codeWorld(db, options)));
  const template = await w.template();
  const channels = {
    ...w.definition().channels,
    whatsapp: { numberId: w.line.id },
    phone: w.phone(),
  };
  return { ...w, templateId: template.id, channels };
};

/** The assignments a worker was sent to, by workspace, since the tests run side by side. */
const woken = new Map<string, (string | undefined)[]>();
beforeAll(() =>
  setAgentWake(async (workspace, assignment) => {
    woken.set(workspace, [...(woken.get(workspace) ?? []), assignment]);
  }),
);
afterAll(() => setAgentWake(undefined));

describe.concurrent('a test', () => {
  it('holds everything the model does, and leaves nothing behind for the real one', async () => {
    const w = await everywhere();
    const to = newPhone();
    const dana = await person(w, DANA, to);
    const agent = await w.draft(
      w.definition({
        tools: [
          'get_context',
          'query_records',
          'upsert_record',
          'upsert_records',
          'remember',
          'log_event',
          'email_send',
          'whatsapp_template_send',
        ],
        channels: w.channels,
        sendGapHours: 48,
      }),
    );
    const before = await w.outside();
    const send = () => call('email_send', { to: [DANA], subject: 'Your visit', text: 'Hello.' });
    const { id, ran, detail } = await w.tried(agent, { goal: 'Follow up.', about: dana }, [
      (turn) => {
        expect(turn.context).toContain('test');
        return {
          calls: [
            {
              tool: 'upsert_record',
              input: { object: 'person', id: dana, values: { jobTitle: 'Booked' } },
            },
            {
              tool: 'upsert_record',
              input: { object: 'task', values: { title: 'Call Dana' }, idempotencyKey: 'task' },
            },
            {
              tool: 'upsert_records',
              input: {
                items: [
                  { object: 'task', values: { title: 'Proposed one' } },
                  { object: 'task', values: { title: 'Proposed two' } },
                ],
              },
            },
            { tool: 'remember', input: { record: dana, text: 'Prefers mornings.' } },
          ],
        };
      },
      send,
      (turn) => {
        expect(result(turn).error).toBeUndefined();
        return call('whatsapp_template_send', {
          to,
          templateId: w.templateId,
          variables: { 1: 'Dana' },
        });
      },
      (turn) => {
        expect(result(turn).error).toBeUndefined();
        return call('ask', { question: 'Offer Tuesday?', options: ['Yes', 'No'] });
      },
    ]);
    expect(ran.ended).toMatchObject({ state: 'done' });
    expect(await w.outside()).toEqual(before);
    expect(w.mail.requests).toEqual([]);
    expect(w.twilio.requests).toBe(0);
    expect(detail).toMatchObject({
      state: 'done',
      actions: [],
      test: {
        failure: null,
        ending: {
          kind: 'ask',
          question: 'Offer Tuesday?',
          options: ['Yes', 'No'],
          recipient: { id: w.ada.id, name: 'Ada Admin' },
        },
      },
    });
    const { items } = await w.agents.actions(w.caller, id);
    expect(
      items
        .toReversed()
        .filter(({ held }) => held)
        .map(({ tool, target }) => [tool, target?.value]),
    ).toEqual([
      ['upsert_record', dana],
      ['upsert_record', undefined],
      ['upsert_records', undefined],
      ['remember', dana],
      ['email_send', DANA],
      ['whatsapp_template_send', to],
    ]);

    // The same key starts the real one, which meets no gap, owner or count of the test.
    const live = await w.agents.setState(w.caller, agent.id, { state: 'on' });
    const [{ key = '' } = {}] = await w.owner<{ key: string }[]>`select source_id as key
      from job_delivery_receipts where source_kind='test' and plan_id=${agent.id}`;
    const receipt = await w.agents.start(w.caller, live.id, {
      goal: 'Follow up.',
      about: dana,
      key: 'record',
      idempotencyKey: key,
    });
    expect(receipt.created).toBe(true);
    await w.run(receipt.assignment.id, [
      send,
      (turn) => {
        expect(result(turn).error).toBeUndefined();
        return finish('Wrote to Dana.');
      },
    ]);
    expect(w.mail.accepted).toHaveLength(1);
    expect(await w.agents.getAssignment(w.caller, receipt.assignment.id)).toMatchObject({
      state: 'done',
      limits: { sendsUsed: 1 },
      openItems: { unknownActions: [] },
    });
  }, 60_000);

  it('holds the steps of a function and of a routine one by one', async () => {
    const w = tests(await codeWorld(db));
    const dana = await person(w);
    const agent = await w.codeAgent(
      `export const tools = {
        follow: tool({
          description: 'Writes to Dana and starts more work.',
          input: { type: 'object', properties: {}, additionalProperties: false },
          async run(_input, ctx) {
            await ctx.upsert_record('task', { object: 'task', values: { title: 'Call' } });
            const sent = await ctx.email_send('mail', { to: ['${DANA}'], subject: 'S', text: 'T' });
            await ctx.remember('fact', { record: '${dana}', text: 'Prefers mornings.' });
            await ctx.assignment_start('more', { goal: 'More work.' });
            return { sent };
          },
        }),
      };
      export const routines = {
        async booked(event: RoutineEvent, ctx: Ctx) {
          await ctx.email_send('mail', { to: ['${DANA}'], subject: 'Booked', text: event.trigger! });
          return { wait: { at: new Date(Date.now() + 3_600_000).toISOString(), reason: 'the visit' } };
        },
        async told(_event: RoutineEvent, ctx: Ctx) {
          await ctx.email_send('mail', { to: ['${DANA}'], subject: 'Told', text: 'Hello' });
          return { outcome: 'Told Dana.' };
        },
      };`,
      {
        triggers: [
          { name: 'noon', on: { kind: 'schedule', cron: '0 12 * * *' }, do: { routine: 'booked' } },
          { name: 'eve', on: { kind: 'schedule', cron: '0 18 * * *' }, do: { routine: 'told' } },
        ],
      },
    );
    w.work();
    const before = await w.outside();
    woken.delete(w.workspaceId);
    const { id } = await w.tried(agent, { goal: 'Follow up.', about: dana }, [
      () => call('follow', {}),
      (turn) => {
        expect(result(turn)).toMatchObject({ sent: { settled: true } });
        return finish('Done.');
      },
    ]);
    const steps = (await w.agents.actions(w.caller, id)).items;
    expect(
      steps
        .filter(({ held }) => held)
        .map(({ step }) => step)
        .sort(),
    ).toEqual(['fact', 'mail', 'more', 'task']);
    expect(steps.find(({ tool }) => tool === 'follow')).toMatchObject({ held: false });
    // No worker is sent to the assignment that was never made.
    expect(new Set(woken.get(w.workspaceId))).toEqual(new Set([id]));

    const routine = started(await w.test(agent, { trigger: 'noon' }));
    const session = required(await w.claim(routine));
    expect(await session.open()).toMatchObject({ state: 'done' });
    expect(await w.read(routine)).toMatchObject({
      state: 'done',
      kind: 'routine',
      test: { failure: null, ending: { kind: 'wait', for: 'wakeup', note: 'the visit' } },
      openItems: { wakeups: [] },
    });
    expect(await w.claim(routine)).toBeUndefined();

    // What it sent may be answered, so live it would stay open for that.
    const told = started(await w.test(agent, { trigger: 'eve' }));
    expect(await required(await w.claim(told)).open()).toMatchObject({ state: 'done' });
    expect(await w.read(told)).toMatchObject({
      test: { failure: null, ending: { kind: 'wait', for: 'reply', note: 'Told Dana.' } },
    });
    expect(await w.outside()).toEqual(before);
    expect(w.mail.requests).toEqual([]);
  }, 60_000);

  it('is told who it is about, and names what its writes point to', async () => {
    const w = tests(await agentWorld(db));
    const dana = await person(w);
    // No tool reads records, so only the assignment itself can say who it is about.
    const agent = await w.draft(w.definition({ tools: ['upsert_record'] }));
    const values = { title: 'Call back', person: dana, assignee: w.ada.id };
    const { id } = await w.tried(agent, { goal: 'Add the task.', about: dana }, [
      (turn) => {
        expect(turn.context).toContain(`It is about the record Dana Levi (${dana}).`);
        return call('upsert_record', { object: 'task', values, idempotencyKey: 'task' });
      },
      (turn) => {
        expect(result(turn).error).toBeUndefined();
        return finish();
      },
    ]);
    const { items } = await w.agents.actions(w.caller, id);
    expect(items.find(({ tool }) => tool === 'upsert_record')).toMatchObject({
      held: true,
      names: { [dana]: 'Dana Levi', [w.ada.id]: 'Ada Admin' },
    });
    expect(items.find(({ tool }) => tool === 'finish')).toMatchObject({ names: {} });
  }, 60_000);

  it('holds a report outside the workspace feed', async () => {
    const w = tests(await agentWorld(db));
    const agent = await w.draft(w.definition());
    const { id } = await w.tried(agent, { goal: 'Report changes.' }, [
      call('post_update', { text: 'Test only.' }),
      finish(),
    ]);
    expect(
      (await w.agents.actions(w.caller, id)).items.find(({ tool }) => tool === 'post_update'),
    ).toMatchObject({ held: true });
    expect((await w.agents.updates(w.caller)).items).toEqual([]);
  });

  it('holds a message to other work, which never hears of it', async () => {
    const w = tests(await agentWorld(db));
    const dana = await person(w);
    const agent = await w.draft(w.definition());
    const other = await w.agent({}, 'Billing');
    const peer = await w.start(other.id, { goal: 'Send the bill.', about: dana });
    woken.delete(w.workspaceId);
    const { id } = await w.tried(agent, { goal: 'Follow up.', about: dana }, [
      call('assignment_message', { assignmentId: peer, text: 'She paid.' }),
      (turn) => {
        expect(result(turn).error).toBeUndefined();
        return finish();
      },
    ]);
    // Nor is a worker sent to it.
    expect(woken.get(w.workspaceId)).toContain(id);
    expect(woken.get(w.workspaceId)).not.toContain(peer);
    expect((await w.inbox(peer)).map(({ kind }) => kind)).toEqual(['start']);
    expect(
      (await w.agents.actions(w.caller, id)).items.find(
        ({ tool }) => tool === 'assignment_message',
      ),
    ).toMatchObject({ held: true, status: 'done' });
  }, 60_000);

  it('answers a pretend email, and a real one, as the mailbox would', async () => {
    const w = tests(await agentWorld(db));
    const dana = await person(w);
    const agent = await w.draft(
      w.definition({
        triggers: [
          { name: 'new_email', on: { kind: 'email' }, do: { start: { goal: 'Answer it.' } } },
        ],
      }),
    );
    const script: Script = [
      (turn) => {
        expect(turn.context).toContain('Can I come Tuesday?');
        const eventId = /replyTo ([0-9a-f-]{36})/.exec(required(turn.context))?.[1];
        return call('email_reply', { replyTo: eventId, text: 'Yes.' });
      },
      (turn) => {
        expect(result(turn).error).toBeUndefined();
        return call('wait', { for: 'reply', note: 'For Dana.' });
      },
    ];
    const pretend = await w.tried(
      agent,
      {
        incoming: {
          channel: 'email',
          from: DANA,
          subject: 'A visit',
          text: 'Can I come Tuesday?',
        },
      },
      script,
    );
    expect(pretend.detail).toMatchObject({
      goal: 'Answer it.',
      about: { id: dana, label: 'Dana Levi' },
      test: { ending: { kind: 'wait', for: 'reply' }, failure: null },
    });
    const { eventId } = await w.deliver({
      threadId: 'thread-1',
      from: DANA,
      text: 'Can I come Tuesday?',
    });
    const real = await w.tried(agent, { incoming: { channel: 'email', eventId } }, script);
    expect(real.detail.test?.ending).toMatchObject({ kind: 'wait', for: 'reply' });
    // They may write again in the thread, so waiting for that needs no answer first.
    const quiet = await w.tried(agent, { incoming: { channel: 'email', eventId } }, [
      call('wait', { for: 'reply', note: 'Dana said more would come.' }),
    ]);
    expect(quiet.detail.test).toMatchObject({ ending: { kind: 'wait', for: 'reply' } });
    expect(w.mail.requests).toEqual([]);
    expect(await w.owner`select 1 from job_threads where workspace_id=${w.workspaceId}`).toEqual(
      [],
    );
    await expect(
      w.test(agent, { incoming: { channel: 'email', eventId: randomUUID() } }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  }, 60_000);

  it('answers WhatsApp with the window open, and reads a call that ended', async () => {
    const w = await everywhere();
    const from = newPhone();
    const dana = await person(w, DANA, from);
    const agent = await w.draft(
      w.definition({
        tools: ['query_records', 'whatsapp_send', 'phone_call'],
        channels: w.channels,
        triggers: [
          { name: 'chats', on: { kind: 'whatsapp' }, do: { start: { goal: 'Answer.' } } },
          { name: 'sales', on: { kind: 'whatsapp' }, do: { start: { goal: 'Sell.' } } },
        ],
      }),
    );
    const before = await w.outside();
    const said = { channel: 'whatsapp', from, text: 'Is Tuesday free?' } as const;
    // Two triggers answer the channel, so the sample names one.
    await expect(w.test(agent, { incoming: said })).rejects.toMatchObject({
      code: 'invalid_input',
      message: expect.stringContaining('chats, sales'),
    });
    const chat = await w.tried(agent, { incoming: { ...said, trigger: 'sales' } }, [
      (turn) => {
        expect(turn.context).toContain('Is Tuesday free?');
        return call('whatsapp_send', { to: from, text: 'It is.' });
      },
      (turn) => {
        expect(result(turn).error).toBeUndefined();
        return call('wait', { for: 'reply', note: 'For Dana.' });
      },
    ]);
    expect(chat.detail).toMatchObject({
      goal: 'Sell.',
      about: { id: dana },
      addresses: [],
      test: { ending: { kind: 'wait', for: 'reply' } },
    });

    // No trigger answers the phone, so it needs a goal.
    const turns = Array.from({ length: 80 }, (_, index) => ({
      role: index % 2 ? ('agent' as const) : ('customer' as const),
      text: `Line ${index}. ${'word '.repeat(130)}`,
    }));
    const ended = { channel: 'phone', from, turns } as const;
    await expect(w.test(agent, { incoming: ended })).rejects.toMatchObject({
      code: 'invalid_input',
    });
    const rung = await w.tried(
      agent,
      { incoming: { ...ended, goal: 'Finish what they asked for.' } },
      [
        (turn) => {
          expect(turn.context).toContain('Line 79.');
          expect(turn.context).not.toContain('Line 0.');
          // What is left out is read as it would be of a real call.
          const [, callId, before] =
            /callId ([0-9a-f-]{36}) and before "(\d+)"/.exec(required(turn.context)) ?? [];
          return call('history_read', { callId, before });
        },
        (turn) => {
          expect(String(result(turn).transcript)).toContain('Line 0.');
          return call('phone_call', { to: from, brief: 'Offer Tuesday.', opening: 'Hello.' });
        },
      ],
    );
    expect(rung.detail.test).toEqual({
      ending: { kind: 'phone_call', to: from, brief: 'Offer Tuesday.', opening: 'Hello.' },
      failure: null,
    });
    expect(await w.outside()).toEqual(before);
    expect(w.twilio.requests).toBe(0);
  }, 60_000);

  it('starts nothing for a record the trigger would not fire for', async () => {
    const w = tests(await agentWorld(db));
    const dana = await person(w);
    const schema = await inWorkspace(w.sql, w.workspaceId, (tx) => getSchema(tx, w.workspaceId));
    const type = required(schema.objectsByName.get('person'));
    const title = required(type.fieldsByName.get('jobTitle')).key;
    const task = (await createRecord(w.sql, w.caller, 'task', { title: 'A task' })).record.id;
    const agent = await w.draft(
      w.definition({
        sendGapHours: 48,
        triggers: [
          {
            name: 'booked',
            on: {
              kind: 'record_change',
              objectTypeId: type.id,
              operation: 'update',
              fieldKey: title,
              enteredValue: 'Booked',
            },
            do: { start: { goal: 'Confirm the visit.' } },
          },
          {
            name: 'sweep',
            on: {
              kind: 'schedule',
              cron: '0 9 * * *',
              records: {
                objectTypeId: type.id,
                filter: { [title]: { eq: 'Booked' } },
                reenter: 'never',
                maxStarts: 10,
              },
            },
            do: { start: { goal: 'Look at them.' } },
          },
        ],
      }),
    );
    const key = randomUUID();
    const missed = await w.test(agent, { trigger: 'booked', about: dana }, key);
    expect(missed).toMatchObject({ result: 'not_matched', reason: { code: 'value_mismatch' } });
    expect(await w.test(agent, { trigger: 'booked', about: task })).toMatchObject({
      reason: { code: 'record_type_mismatch' },
    });
    expect(await w.test(agent, { trigger: 'sweep', about: dana })).toMatchObject({
      reason: { code: 'filter_mismatch' },
    });
    expect(await w.owner`select 1 from jobs where workspace_id=${w.workspaceId}`).toEqual([]);

    await patchRecord(w.sql, w.caller, dana, { values: { jobTitle: 'Booked' } });
    // A retry says what the first said. A new key looks again.
    expect(await w.test(agent, { trigger: 'booked', about: dana }, key)).toEqual(missed);
    const write = () => call('email_send', { to: [DANA], subject: 'Your visit', text: 'Hello.' });
    for (const trigger of ['booked', 'sweep']) {
      const { detail } = await w.tried(agent, { trigger, about: dana }, [
        write,
        (turn) => {
          expect(result(turn).error).toBeUndefined();
          return write();
        },
        (turn) => {
          // As live, a second message so soon after the first of this test is refused.
          expect(result(turn).error?.code).toBe('send_gap');
          return finish('Seen.');
        },
      ]);
      expect(detail).toMatchObject({
        about: { id: dana },
        test: { ending: { kind: 'finish', outcome: 'Seen.' } },
      });
    }
    // The tests are no memory for the sweep, which starts Dana's assignment the first time.
    await w.agents.setState(w.caller, agent.id, { state: 'on' });
    await w.owner`update job_triggers set next_tick_at=now()-interval '1 minute',
      due_at=now()-interval '1 minute' where plan_id=${agent.id} and name='sweep'`;
    for (let pass = 0; pass < 2; pass++) await w.triggers.process(w.workspaceId);
    expect(
      await w.owner`select focus_record_id from jobs where plan_id=${agent.id} and test is null`,
    ).toEqual([{ focus_record_id: dana }]);
    for (const [sample, code] of [
      [{ trigger: 'nobody' }, 'invalid_input'],
      [{ trigger: 'booked' }, 'invalid_input'],
      [{ goal: 'x', about: randomUUID() }, 'invalid_input'],
      [{ incoming: { channel: 'whatsapp', from: '+12025550100', text: 'Hi' } }, 'invalid_input'],
    ] as [Sample, string][])
      await expect(w.test(agent, sample), JSON.stringify(sample)).rejects.toMatchObject({ code });
  }, 60_000);

  it('runs once on a draft and on a paused agent, and changes no streak', async () => {
    const w = tests(await agentWorld(db));
    const agent = await w.agent();
    await w.agents.setState(w.caller, agent.id, { state: 'paused' });
    await w.owner`update job_plans set failed_streak=3 where id=${agent.id}`;
    const streak = async () =>
      (await w.owner`select failed_streak as n from job_plans where id=${agent.id}`)[0]?.n;

    const key = randomUUID();
    const receipts = await Promise.all(
      Array.from({ length: 5 }, () => w.test(agent, { goal: 'Try.' }, key)),
    );
    expect(new Set(receipts.map(started)).size).toBe(1);
    expect(receipts.filter((r) => r.result === 'started' && r.created)).toHaveLength(1);
    await expect(w.test(agent, { goal: 'Another.' }, key)).rejects.toMatchObject({
      code: 'idempotency_conflict',
    });
    const id = started(required(receipts[0]));
    await w.run(id, [() => finish('Fine.')]);
    expect(await streak()).toBe(3);
    expect(await w.claim(id)).toBeUndefined();

    // Its worker dies: it failed, and is not tried again.
    const lost = started(await w.test(agent, { goal: 'Lose it.' }));
    const session = required(await w.claim(lost));
    await session.open();
    await w.owner`update job_runs set lease_until=clock_timestamp()-interval '1 second',
      effects_until=clock_timestamp()-interval '1 second' where job_id=${lost}`;
    await w.engine.tick(w.workspaceId, 50, 'agent');
    expect(await w.claim(lost)).toBeUndefined();
    expect(await w.read(lost)).toMatchObject({
      state: 'stopped',
      test: { ending: null, failure: { code: expect.any(String) } },
    });
    expect(await streak()).toBe(3);

    await w.agents.setState(w.caller, agent.id, { state: 'archived' });
    await expect(w.test(agent, { goal: 'Try.' })).rejects.toMatchObject({ code: 'agent_archived' });
    expect(started(await w.test(agent, { goal: 'Try.' }, key))).toBe(id);
  }, 60_000);

  it('ends on the stop rule before the model runs, and on a spent limit', async () => {
    const w = tests(await agentWorld(db));
    const dana = await person(w);
    const schema = await inWorkspace(w.sql, w.workspaceId, (tx) => getSchema(tx, w.workspaceId));
    const type = required(schema.objectsByName.get('person'));
    const title = required(type.fieldsByName.get('jobTitle')).key;
    const agent = await w.draft(
      w.definition({ stop: { objectTypeId: type.id, filter: { [title]: { eq: 'Opted out' } } } }),
    );
    await patchRecord(w.sql, w.caller, dana, { values: { jobTitle: 'Opted out' } });
    const id = started(await w.test(agent, { goal: 'Write.', about: dana }));
    expect(await w.claim(id)).toBeUndefined();
    expect(await w.read(id)).toMatchObject({
      state: 'stopped',
      reason: 'stop_rule',
      test: { ending: null, failure: { code: 'stop_rule' } },
    });
  }, 60_000);

  it('names the version that would run, and keeps it when another is saved', async () => {
    const w = tests(await codeWorld(db));
    const agent = await w.codeAgent('export async function context() { return "First."; }');
    const queued = randomUUID();
    const id = started(await w.test(agent, { goal: 'Try.' }, queued));
    const saved = await w.agents.saveVersion(w.caller, agent.id, {
      definition: w.definition({ code: 'export async function context() { return "Second."; }' }),
    });
    const next = { id: agent.id, versionId: saved.version.id };
    await expect(w.test(next, { goal: 'Try.' })).rejects.toMatchObject({
      code: 'version_checking',
      details: { versionId: next.versionId, activeVersionId: agent.versionId },
    });
    await w.worker.check(w.workspaceId, AbortSignal.timeout(20_000));
    w.work();
    await w.run(id, [
      (turn) => {
        expect(turn.context).toContain('First.');
        return finish('Tried.');
      },
    ]);
    expect(await w.read(id)).toMatchObject({ versionNumber: 1, state: 'done' });
    expect(await w.test(agent, { goal: 'Try.' }, queued)).toMatchObject({
      assignmentId: id,
      created: false,
    });
    await expect(w.test(agent, { goal: 'Try.' })).rejects.toMatchObject({
      code: 'version_changed',
      details: { versionId: next.versionId },
    });
    const broken = await w.agents.saveVersion(w.caller, agent.id, {
      definition: w.definition({ code: 'export const tools = 4;' }),
    });
    await w.waitFor(async () =>
      expect((await w.agents.get(w.caller, agent.id)).pendingVersion?.check).toBe('failed'),
    );
    await expect(
      w.test({ id: agent.id, versionId: broken.version.id }, { goal: 'Try.' }),
    ).rejects.toMatchObject({ code: 'version_check_failed' });
  }, 60_000);

  it('is in no list, count or address of the workspace', async () => {
    const w = tests(await agentWorld(db));
    const dana = await person(w);
    const agent = await w.agent();
    const live = await w.start(agent.id, { about: dana });
    await w.run(live, [() => call('ask', { question: 'Go on?', options: ['Yes', 'No'] })]);
    const { id } = await w.tried(agent, { goal: 'Try.', about: dana }, [
      (turn) => {
        // It sees the work there is, as the real one would.
        expect(turn.context).toContain(live);
        return call('ask', { question: 'Really?', options: ['Yes', 'No'] });
      },
    ]);
    const waiting = started(await w.test(agent, { goal: 'Try again.', about: dana }));
    const other = await w.start(agent.id, { about: dana });
    await w.run(other, [
      (turn) => {
        expect(turn.context).toContain(live);
        for (const test of [id, waiting]) expect(turn.context).not.toContain(test);
        return finish('Alone.');
      },
    ]);
    for (const filter of [{ agent: agent.id }, { about: dana }, { attention: 'mine' as const }])
      expect(
        (await w.agents.listAssignments(w.caller, { ...filter, state: 'live', kind: 'work' }))
          .items,
      ).toMatchObject([{ id: live, questionsForYou: [{ question: 'Go on?', yours: true }] }]);
    expect((await w.agents.list(w.caller)).items).toMatchObject([
      { live: { work: 1, routines: 0 }, questionsForYou: 1, unknownResults: 0, failing: 0 },
    ]);
    await expect(
      w.agents.messageAssignment(w.caller, id, { text: 'News.', idempotencyKey: 'x' }),
    ).rejects.toMatchObject({ code: 'assignment_is_test' });
    await expect(w.agents.listAssignments(w.caller, { state: 'live' })).rejects.toMatchObject({
      code: 'invalid_input',
    });
  }, 60_000);
});
