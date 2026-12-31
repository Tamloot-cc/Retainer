import { randomUUID } from 'node:crypto';
import type { AgentExtensionTool } from '@retainer/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { ExtensionTools } from '../../src/agents/extension-tools.js';
import { reopenAction } from '../../src/assignment-runtime/actions.js';
import type { Caller } from '../../src/caller.js';
import { inWorkspace } from '../../src/db/tx.js';
import { ExtensionQueue } from '../../src/extension-runtime/queue.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { codeWorld } from '../helpers/agent-code.js';
import { call, finish, required, result } from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';
import { extensionFixture } from '../helpers/extensions.js';

/** An agent's extension tools (docs/specs/agents-rebuild-step-2.md §4), through the extension queue. */
const db = useTestDatabase();
const DANA = 'dana@example.com';

const slot = {
  type: 'object' as const,
  properties: { at: { type: 'string' as const } },
  required: ['at'],
  additionalProperties: false as const,
};
const tool = (
  name: string,
  effect: 'read' | 'write',
  connection: 'workspace' | 'member',
  inputSchema: Record<string, unknown> = slot,
) => ({
  universalId: randomUUID(),
  name,
  description: `Runs ${name}.`,
  handlerDigest: 'b'.repeat(64),
  timeoutSeconds: 60,
  secrets: [],
  trigger: { kind: 'tool' as const, title: name, effect, connection, outputSchema: slot },
  inputSchema: inputSchema as never,
});

const closing: (() => Promise<void>)[] = [];
afterAll(() => Promise.all(closing.map((close) => close())));

async function fixture() {
  const clinic = extensionFixture({
    name: 'clinic-book',
    scopes: ['read', 'write'],
    functions: [
      tool('find_slots', 'read', 'workspace', { type: 'object', additionalProperties: false }),
      tool('book_slot', 'write', 'workspace'),
    ],
  });
  const diary = extensionFixture({
    name: 'diary',
    scopes: ['read', 'write'],
    connection: 'member',
    functions: [
      tool('diary_add', 'write', 'member'),
      {
        universalId: randomUUID(),
        name: 'connect-diary',
        description: 'Connects a diary.',
        handlerDigest: 'c'.repeat(64),
        timeoutSeconds: 60,
        secrets: [],
        trigger: { kind: 'connect' as const },
        inputSchema: { type: 'object', additionalProperties: false },
      },
    ],
  });
  const catalog = new ExtensionCatalog(
    [clinic, diary].map((manifest) => ({
      manifest,
      actorCeiling: 'integration' as const,
      runtimeEnabled: true,
    })),
  );
  let queue!: ExtensionQueue;
  const w = await codeWorld(db, {
    extensions: (sql) => {
      queue = new ExtensionQueue(sql, catalog.runtime);
      return new ExtensionTools(sql, catalog.runtime, queue);
    },
  });
  const install = async (manifest: typeof clinic) => {
    const id = randomUUID();
    const release = catalog.get(manifest.universalId, manifest.version);
    await w.owner`insert into extension_installations(id,workspace_id,registration_id,version,
        release_digest,state,connection_health,granted_actor,granted_scopes,created_by)
      values(${id},${w.workspaceId},${manifest.universalId},${manifest.version},${release.digest},
        'active','ok','integration','["read","write"]',${w.owner.json(w.caller.actor as never)})`;
    return id;
  };
  const clinicId = await install(clinic);
  const diaryId = await install(diary);
  const connect = async (member: { id: string }) => {
    const id = randomUUID();
    const owner = w.owner.json({ type: 'user', id: member.id, name: 'x' });
    await w.owner`insert into extension_connections(id,workspace_id,installation_id,owner,owner_id,
        state,health)
      values(${id},${w.workspaceId},${diaryId},${owner},${member.id},'active','ok')`;
    return id;
  };
  /** What the extension was asked, and what it answers. */
  const asked: { tool: string; input: unknown }[] = [];
  let answers = async (name: string): Promise<{ at: string } | 'broken'> => ({ at: name });
  let serving = true;
  let paused = false;
  const serve = (async () => {
    while (serving) {
      const assignments = await w.owner<{ id: string; function_id: string }[]>`select id,function_id
        from extension_jobs where workspace_id=${w.workspaceId} and status='queued'`;
      for (const { id, function_id } of paused ? [] : assignments) {
        const run = await queue.claim(w.workspaceId, id, 'test');
        if (!run) continue;
        const name = required(
          [...clinic.functions, ...diary.functions].find((fn) => fn.universalId === function_id),
        ).name;
        asked.push({ tool: name, input: run.input });
        const answer = await answers(name);
        await queue
          .complete(
            run,
            answer === 'broken'
              ? { status: 'failed', code: 'handler_failed' }
              : { status: 'succeeded', output: answer },
          )
          .catch(() => {});
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  })();
  const close = async () => {
    serving = false;
    await serve;
  };
  closing.push(close);
  return {
    w,
    asked,
    clinicId,
    diaryId,
    queue,
    connect,
    /** Leaves the extension's queue alone for now. */
    pause: (next: boolean) => {
      paused = next;
    },
    answer: (next: typeof answers) => {
      answers = next;
    },
  };
}
const both = (installationId: string): AgentExtensionTool[] => [
  { installationId, name: 'find_slots' },
  { installationId, name: 'book_slot', codeOnly: true },
];
const BOOK = `
export const tools = {
  book: tool({
    description: 'Book the first free slot.',
    input: { type: 'object', properties: {}, additionalProperties: false },
    async run(_input, ctx) {
      const free = await ctx.find_slots('free', {});
      const booked = await ctx.book_slot('book', { at: free.at });
      return 'at' in booked ? booked.at : 'settled';
    },
  }),
};`;

describe.concurrent('extension tools', () => {
  it('run for the model and for code, and one for code only is not offered', async () => {
    const f = await fixture();
    f.w.work();
    const agent = await f.w.codeAgent(BOOK, { extensionTools: both(f.clinicId) });
    const { load, turns } = await f.w.run(await f.w.start(agent.id), [
      call('find_slots', {}),
      (turn) => {
        expect(turn.results[0]).toEqual({ at: 'find_slots' });
        return call('book', {});
      },
      (turn) => {
        expect(turn.results[0]).toBe('book_slot');
        return call('book_slot', { at: 'x' });
      },
      (turn) => {
        expect(result(turn).error?.code).toBe('invalid_input');
        return call('find_slots', { wrong: 1 });
      },
      (turn) => {
        expect(result(turn).error?.code).toBe('invalid_input');
        return finish();
      },
    ]);
    if (load.ended || load.pending) throw new Error('expected a run');
    const names = load.tools.map(({ name }) => name);
    expect(names).toContain('find_slots');
    expect(names).not.toContain('book_slot');
    expect(turns).toHaveLength(5);
    expect(f.asked).toEqual([
      { tool: 'find_slots', input: {} },
      { tool: 'find_slots', input: {} },
      { tool: 'book_slot', input: { at: 'find_slots' } },
    ]);
  }, 60_000);

  it('in a test, are asked what they read, and a booking is held', async () => {
    const f = await fixture();
    f.w.work();
    const agent = await f.w.codeAgent(BOOK, { extensionTools: both(f.clinicId) });
    const receipt = await f.w.agents.test(f.w.caller, agent.id, {
      versionId: required(agent.versionId),
      goal: 'Book.',
      idempotencyKey: 'book',
    });
    if (receipt.result !== 'started') throw new Error('expected a test');
    await f.w.run(receipt.assignmentId, [
      call('book', {}),
      (turn) => {
        expect(turn.results[0]).toBe('settled');
        return finish();
      },
    ]);
    expect(f.asked).toEqual([{ tool: 'find_slots', input: {} }]);
    const { items } = await f.w.agents.actions(f.w.caller, receipt.assignmentId);
    expect(items.find(({ step }) => step === 'book')).toMatchObject({
      tool: 'book_slot',
      held: true,
      status: 'done',
      input: { at: 'find_slots' },
    });
  }, 60_000);

  it('in a test of a routine, a booking is held too', async () => {
    const f = await fixture();
    f.w.work();
    const agent = await f.w.codeAgent(
      `export const routines = {
        async morning(_event: RoutineEvent, ctx: Ctx) {
          const free = await ctx.find_slots('free', {});
          await ctx.book_slot('book', { at: free.at });
          return;
        },
      };`,
      {
        extensionTools: both(f.clinicId),
        triggers: [
          {
            name: 'daily',
            on: { kind: 'schedule', cron: '0 9 * * *' },
            do: { routine: 'morning' },
          },
        ],
      },
    );
    const receipt = await f.w.agents.test(f.w.caller, agent.id, {
      versionId: required(agent.versionId),
      trigger: 'daily',
      idempotencyKey: 'morning',
    });
    if (receipt.result !== 'started') throw new Error('expected a test');
    const session = required(await f.w.claim(receipt.assignmentId));
    expect(await session.open()).toMatchObject({ state: 'done' });
    expect(f.asked).toEqual([{ tool: 'find_slots', input: {} }]);
    const { items } = await f.w.agents.actions(f.w.caller, receipt.assignmentId);
    expect(items.find(({ step }) => step === 'book')).toMatchObject({ held: true, status: 'done' });
  }, 60_000);

  it('holds the next booking while one is unknown, and asks a lost read again', async () => {
    const f = await fixture();
    f.w.work();
    const agent = await f.w.agent({
      extensionTools: both(f.clinicId).map(({ codeOnly: _, ...entry }) => entry),
    });
    const id = await f.w.start(agent.id);
    f.answer(async (name) => (name === 'book_slot' ? 'broken' : { at: 'nine' }));
    await f.w.run(id, [
      call('book_slot', { at: 'nine' }),
      (turn) => {
        expect(result(turn).error?.code).toBe('effect_unresolved');
        return call('book_slot', { at: 'ten' });
      },
      (turn) => {
        expect(result(turn).error?.code).toBe('effect_unresolved');
        return call('ask', { question: 'Was nine booked?' });
      },
    ]);
    expect(f.asked).toEqual([{ tool: 'book_slot', input: { at: 'nine' } }]);

    // The worker that carried a read dies, and the next run asks again.
    // Its request goes on in the extension, which answers late and one at a time.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.answer(async () => held.then(() => ({ at: 'too late' })));
    await f.w.agents.messageAssignment(f.w.caller, id, { text: 'Look.', idempotencyKey: 'look' });
    const session = required(await f.w.claim(id));
    await session.open();
    const saved = await session.save(call('find_slots', {}));
    if (saved.ended) throw new Error('the run ended');
    const lost = f.w.runtime
      .carry(session.lease, required(saved.calls[0]).actionId)
      .catch(() => {});
    await f.w.waitFor(async () => expect(f.asked).toHaveLength(2));
    await f.w.expireLease(id);
    await lost;
    f.answer(async () => ({ at: 'ten' }));
    setTimeout(release, 500);
    const { turns } = await f.w.run(id, [
      (turn) => {
        expect(turn.context).toMatch(/find_slots[^\n]*→[^\n]*ten/);
        return finish();
      },
    ]);
    expect(turns).toHaveLength(1);
    expect(f.asked).toHaveLength(3);
  }, 60_000);

  it('keep the answer of a lost read, however many requests ask it again', async () => {
    const f = await fixture();
    const { w } = f;
    const agent = await w.agent({
      extensionTools: [{ installationId: f.clinicId, name: 'find_slots' }],
    });
    const id = await w.start(agent.id);
    const session = required(await w.claim(id));
    await session.open();
    f.pause(true);
    const saved = await session.save(call('find_slots', {}));
    if (saved.ended) throw new Error('the run ended');
    const { actionId } = required(saved.calls[0]);
    const carry = () => w.runtime.carry(session.lease, actionId);
    const first = carry();
    const child = await w.waitFor(async () =>
      required((await w.actions(id)).find((action) => action.id === actionId)?.extension_job_id),
    );
    // Its worker died, and the first request does not look again for a while.
    // Both at once, so no request sees one without the other.
    await w.owner.begin(async (tx) => {
      await tx`update extension_jobs set status='cancelled' where id=${child}`;
      await tx`update assignment_actions set status='unknown',dispatch_state='submitted',
        dispatch_nonce=${randomUUID()} where id=${actionId}`;
    });
    f.pause(false);
    let at = 9;
    f.answer(async () => ({ at: String(++at) }));
    for (const answered of await Promise.all([carry(), carry(), carry(), first]))
      expect(JSON.stringify(answered)).toContain('{"at":"10"}');
    // A request that saw the read as lost comes to reopen it only now.
    const kept = await inWorkspace(w.sql, w.workspaceId, (tx) =>
      reopenAction(tx, session.lease, actionId),
    );
    expect(kept).toMatchObject({ status: 'done', result: { at: '10' } });
    expect(f.asked).toHaveLength(1);
  }, 60_000);

  it('ask a read again that an earlier run lost', async () => {
    const f = await fixture();
    const { w } = f;
    const agent = await w.agent({
      extensionTools: [{ installationId: f.clinicId, name: 'find_slots' }],
    });
    const id = await w.start(agent.id);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.answer(async () => held.then(() => ({ at: 'too late' })));
    const session = required(await w.claim(id));
    await session.open();
    const saved = await session.save(call('find_slots', {}));
    if (saved.ended) throw new Error('the run ended');
    const lost = w.runtime.carry(session.lease, required(saved.calls[0]).actionId).catch(() => {});
    await w.waitFor(async () => expect(f.asked).toHaveLength(1));
    await w.expireLease(id);
    await lost;
    // The other attempts fail before they reach the read, which the extension finishes for nobody.
    const due = () =>
      w.owner`update assignments set next_run_at=clock_timestamp(),retry_after=null where id=${id}`;
    for (let attempt = 2; attempt <= 3; attempt++) {
      await due();
      const { lease } = await w.waitFor(async () => required(await w.claim(id)));
      expect(lease.runId).toBe(session.lease.runId);
      await w.engine.fail(lease, 'agent_runtime_unavailable');
      release();
    }
    await w.waitFor(async () =>
      expect(
        await w.owner`select 1 from extension_jobs where workspace_id=${w.workspaceId}
          and status='succeeded'`,
      ).toHaveLength(1),
    );
    f.answer(async () => ({ at: 'ten' }));
    await due();
    const { turns, lease } = await w.run(id, [
      (turn) => {
        expect(turn.context).toMatch(/find_slots[^\n]*→[^\n]*ten/);
        return finish();
      },
    ]);
    expect(lease.runId).not.toBe(session.lease.runId);
    expect(turns).toHaveLength(1);
    expect(f.asked).toHaveLength(2);
  }, 60_000);

  it('take up a call again that still waited when an earlier run ended', async () => {
    const f = await fixture();
    const { w } = f;
    const agent = await w.agent({
      extensionTools: [{ installationId: f.clinicId, name: 'find_slots' }],
    });
    const id = await w.start(agent.id);
    // Another workspace job holds the extension, so the call waits in its queue.
    f.pause(true);
    const session = required(await w.claim(id));
    await session.open();
    const saved = await session.save(call('find_slots', {}));
    if (saved.ended) throw new Error('the run ended');
    const waiting = w.runtime
      .carry(session.lease, required(saved.calls[0]).actionId)
      .catch(() => {});
    const queued = () => w.owner<{ status: string }[]>`select status from extension_jobs
      where workspace_id=${w.workspaceId}`;
    await w.waitFor(async () => expect(await queued()).toHaveLength(1));
    const due = () =>
      w.owner`update assignments set next_run_at=clock_timestamp(),retry_after=null where id=${id}`;
    await w.engine.fail(session.lease, 'agent_runtime_unavailable');
    await waiting;
    for (let attempt = 2; attempt <= 3; attempt++) {
      await due();
      const { lease } = await w.waitFor(async () => required(await w.claim(id)));
      await w.engine.fail(lease, 'agent_runtime_unavailable');
    }
    // Its caller is gone, so the queue cancels it.
    f.pause(false);
    await w.waitFor(async () => expect((await queued())[0]?.status).toBe('cancelled'));
    await due();
    const { lease } = await w.run(id, [
      (turn) => {
        expect(turn.context).toMatch(/find_slots[^\n]*→[^\n]*find_slots/);
        return finish();
      },
    ]);
    expect(lease.runId).not.toBe(session.lease.runId);
    expect(f.asked).toHaveLength(1);
  }, 60_000);

  it('are added by the owner of their account, and kept by another member', async () => {
    const { w, diaryId, connect } = await fixture();
    const adas = await connect(w.ada);
    const entry = { installationId: diaryId, name: 'diary_add', connectionId: adas };
    const eve = w.callerOf(w.eve);
    const definition = w.definition({ extensionTools: [entry] });
    const agent = await w.agent();
    await expect(w.agents.saveVersion(eve, agent.id, { definition })).rejects.toMatchObject({
      code: 'not_your_account',
    });
    await expect(
      w.agents.saveVersion(w.caller, agent.id, {
        definition: w.definition({
          extensionTools: [{ installationId: diaryId, name: 'diary_add' }],
        }),
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await w.agents.saveVersion(w.caller, agent.id, { definition });
    // Unchanged, so Eve may save around it.
    const saved = await w.agents.saveVersion(eve, agent.id, {
      definition: { ...definition, instructions: 'Shorter.' },
    });
    expect(saved.version.live).toBe(true);

    const mine = await inWorkspace(w.sql, w.workspaceId, (tx) =>
      required(w.extensions).capabilities(tx, w.workspaceId, w.ada.id),
    );
    expect(mine.find(({ name }) => name === 'diary_add')).toMatchObject({
      connectionId: adas,
      account: 'Ada Admin',
      unavailable: null,
    });
    // Ada's app and her CLI are told the same as she is.
    const { userId: _user, ...rest } = w.caller;
    const person = { id: w.ada.id, name: w.ada.name, check: async () => true };
    const app = { ...rest, actor: { type: 'agent' as const, id: 'app' }, person };
    const listed = (await w.agents.capabilities(app as unknown as Caller)).extensionTools;
    expect(listed.find(({ name }) => name === 'diary_add')).toMatchObject({
      connectionId: adas,
      unavailable: null,
    });
    const eves = await inWorkspace(w.sql, w.workspaceId, (tx) =>
      required(w.extensions).capabilities(tx, w.workspaceId, w.eve.id),
    );
    expect(eves.find(({ name }) => name === 'diary_add')?.unavailable).toContain('Connect');
  }, 40_000);

  it('are not opened to the model by another member', async () => {
    const { w, diaryId, connect } = await fixture();
    const eve = w.callerOf(w.eve);
    const entry = {
      installationId: diaryId,
      name: 'diary_add',
      connectionId: await connect(w.ada),
      codeOnly: true,
    };
    const agent = await w.agent({ extensionTools: [entry] });
    const { codeOnly: _, ...open } = entry;
    await expect(
      w.agents.saveVersion(eve, agent.id, { definition: w.definition({ extensionTools: [open] }) }),
    ).rejects.toMatchObject({ code: 'not_your_account' });
    // Ada opens it and closes it again. Eve cannot bring the open version back either.
    const opened = await w.agents.saveVersion(w.caller, agent.id, {
      definition: w.definition({ extensionTools: [open] }),
    });
    await w.agents.saveVersion(w.caller, agent.id, {
      definition: w.definition({ extensionTools: [entry] }),
    });
    await expect(w.agents.restoreVersion(eve, agent.id, opened.version.id)).rejects.toMatchObject({
      code: 'not_your_account',
    });
  }, 40_000);

  it('keep the code that limits them until their owner changes it', async () => {
    const { w, diaryId, connect } = await fixture();
    w.work();
    const eve = w.callerOf(w.eve);
    const entry = {
      installationId: diaryId,
      name: 'diary_add',
      connectionId: await connect(w.ada),
      codeOnly: true,
    };
    const definition = (body: string, changes = {}) =>
      w.definition({
        extensionTools: [entry],
        code: `export const routines = { async act() { ${body} } };`,
        ...changes,
      });
    // The worker beside this test may take the check first.
    const checked = async () => {
      await w.worker.check(w.workspaceId, AbortSignal.timeout(20_000));
      await w.waitFor(async () =>
        expect((await w.agents.get(w.caller, agent.id)).pendingVersion).toBeNull(),
      );
    };
    const agent = await w.agent({ extensionTools: [entry] });
    const refused = { code: 'not_your_account' };
    // Code beside a tool that had none is a change too.
    await expect(
      w.agents.saveVersion(eve, agent.id, { definition: definition('return;') }),
    ).rejects.toMatchObject(refused);
    const first = await w.agents.saveVersion(w.caller, agent.id, {
      definition: definition('return;'),
    });
    await checked();
    const outcome = `return { outcome: 'other' };`;
    await expect(
      w.agents.saveVersion(eve, agent.id, { definition: definition(outcome) }),
    ).rejects.toMatchObject(refused);
    // What is around the code is anyone's, and so is an agent without the tool.
    await w.agents.saveVersion(eve, agent.id, {
      definition: definition('return;', { instructions: 'Shorter.' }),
    });
    await checked();
    await w.agents.saveVersion(w.caller, agent.id, { definition: definition(outcome) });
    await checked();
    await expect(w.agents.restoreVersion(eve, agent.id, first.version.id)).rejects.toMatchObject(
      refused,
    );
    const without = await w.agents.saveVersion(eve, agent.id, {
      definition: definition('return;', { extensionTools: [] }),
    });
    expect(without.version.number).toBeGreaterThan(first.version.number);
  }, 60_000);

  it('never move a call to another member’s account', async () => {
    const f = await fixture();
    const { w } = f;
    w.work();
    const adas = await f.connect(w.ada);
    const eves = await f.connect(w.eve);
    const on = (connectionId: string) => ({
      extensionTools: [{ installationId: f.diaryId, name: 'diary_add', connectionId }],
    });
    const code = `export const tools = { act: tool({
      description: 'Act.',
      input: { type: 'object', properties: {}, additionalProperties: false },
      async run(_input, ctx) {
        await ctx.email_send('mail', { to: ['${DANA}'], subject: 'Hi', text: 'Hello' });
        try { await ctx.diary_add('note', { at: 'nine' }); return 'added'; }
        catch (error) { return (error as Error).message; }
      },
    }) };`;
    const agent = await w.codeAgent(code, on(adas));
    const calling = await w.start(agent.id);
    w.mail.mode = 'lose';
    const ask = call('ask', { question: 'Did it arrive?' });
    await w.run(calling, [call('act', {}), ask]);
    await w.agents.saveVersion(w.callerOf(w.eve), agent.id, {
      definition: w.definition({ code, ...on(eves) }),
    });
    await w.waitFor(async () =>
      expect((await w.agents.get(w.caller, agent.id)).versionNumber).toBe(2),
    );
    const step = required((await w.actions(calling)).find((a) => a.effect_class === 'send'));
    await w.agents.resolveAction(w.caller, calling, step.id, { outcome: 'done' });
    await w.run(calling, [ask]).catch(() => {});
    expect((await w.callOf(calling)).result).toMatch(/another diary account/);
    expect(f.asked).toEqual([]);
  }, 60_000);

  it('a lost account answers for itself and does not stop email', async () => {
    const f = await fixture();
    const { w } = f;
    const connectionId = await f.connect(w.ada);
    const agent = await w.agent({
      extensionTools: [{ installationId: f.diaryId, name: 'diary_add', connectionId }],
    });
    const id = await w.start(agent.id);
    await w.owner`update extension_connections set state='disconnected' where id=${connectionId}`;
    await w.run(id, [
      {
        calls: [
          { tool: 'diary_add', input: { at: 'nine' } },
          { tool: 'email_send', input: { to: [DANA], subject: 'Hi', text: 'Hello' } },
        ],
      },
      (turn) => {
        expect(result(turn).error).toMatchObject({
          code: 'account_unavailable',
          message: expect.stringContaining('Ada Admin'),
        });
        expect(result(turn, 1)).toMatchObject({ sent: true });
        return call('wait', { for: 'reply', note: 'Waiting.' });
      },
    ]);
    // Reconnected, it works again with no new version.
    await f.connect(w.ada);
    await w.agents.messageAssignment(w.caller, id, { text: 'Again.', idempotencyKey: 'again' });
    await w.run(id, [
      call('diary_add', { at: 'nine' }),
      (turn) => {
        expect(turn.results[0]).toEqual({ at: 'diary_add' });
        return finish();
      },
    ]);
  }, 40_000);

  it('hold the next booking also after the member connected again', async () => {
    const f = await fixture();
    const { w } = f;
    w.work();
    const first = await f.connect(w.ada);
    const agent = await w.codeAgent(
      `export const tools = {
        add: tool({
          description: 'Add a visit.',
          input: { type: 'object', properties: {}, additionalProperties: false },
          async run(_input, ctx) {
            await ctx.diary_add('visit', { at: 'eleven' });
            return 'added';
          },
        }),
      };`,
      { extensionTools: [{ installationId: f.diaryId, name: 'diary_add', connectionId: first }] },
    );
    const id = await w.start(agent.id);
    f.answer(async () => 'broken');
    await w.run(id, [
      call('diary_add', { at: 'nine' }),
      (turn) => {
        expect(result(turn).error?.code).toBe('effect_unresolved');
        return call('ask', { question: 'Was nine added?' });
      },
    ]);
    await w.owner`update extension_connections set state='disconnected' where id=${first}`;
    await f.connect(w.ada);
    f.answer(async (name) => ({ at: name }));
    await w.agents.messageAssignment(w.caller, id, { text: 'Go on.', idempotencyKey: 'on' });
    await w.run(id, [
      call('diary_add', { at: 'ten' }),
      (turn) => {
        expect(result(turn).error?.code).toBe('effect_unresolved');
        return call('add', {});
      },
      (turn) => {
        expect(JSON.stringify(turn.results[0])).toContain('effect_unresolved');
        return call('ask', { question: 'Was nine added?' });
      },
    ]);
    expect(f.asked).toEqual([{ tool: 'diary_add', input: { at: 'nine' } }]);
  }, 60_000);

  it('give a call carried on what it already did, also once the extension is off', async () => {
    const f = await fixture();
    const { w } = f;
    const agent = await w.codeAgent(
      `export const tools = {
        book: tool({
          description: 'Book nine.',
          input: { type: 'object', properties: {}, additionalProperties: false },
          async run(_input, ctx) {
            let booked;
            try {
              booked = await ctx.book_slot('book', { at: 'nine' });
            } catch (error) {
              return 'not booked: ' + String(error);
            }
            try {
              await ctx.find_slots('more', {});
              return 'both';
            } catch (error) {
              return ('at' in booked ? booked.at : 'settled') + ' ' + (error as any).code;
            }
          },
        }),
      };`,
      { extensionTools: both(f.clinicId) },
    );
    const id = await w.start(agent.id);
    let lost = false;
    w.hooks.after = async () => {
      if (lost) return;
      lost = true;
      await w.owner`update extension_installations set state='disabled' where id=${f.clinicId}`;
      await w.expireLease(id);
    };
    w.work();
    await w.run(id, [call('book', {})]).catch(() => {});
    await w.run(id, [finish()]);
    expect(await w.callOf(id)).toMatchObject({
      status: 'done',
      result: 'book_slot account_unavailable',
    });
    expect(f.asked).toEqual([{ tool: 'book_slot', input: { at: 'nine' } }]);
  }, 60_000);

  it.each(['queued', 'not queued yet'])(
    'never carry a booking out on another member’s account, when it was %s',
    async (at) => {
      const f = await fixture();
      const { w } = f;
      w.work();
      const on = (connectionId: string) => ({
        extensionTools: [{ installationId: f.diaryId, name: 'diary_add', connectionId }],
      });
      const code = `export const tools = { act: tool({
        description: 'Act.',
        input: { type: 'object', properties: {}, additionalProperties: false },
        async run(_input, ctx) {
          try { await ctx.diary_add('note', { at: 'nine' }); return 'added'; }
          catch (error) { return (error as any).code; }
        },
      }) };`;
      const agent = await w.codeAgent(code, on(await f.connect(w.ada)));
      const eves = await f.connect(w.eve);
      const id = await w.start(agent.id);
      f.pause(true);
      const session = required(await w.claim(id));
      await session.open();
      const saved = await session.save(call('act', {}));
      if (saved.ended) throw new Error('the run ended');
      const carried = w.runtime
        .carry(session.lease, required(saved.calls[0]).actionId)
        .catch(() => {});
      const step = await w.waitFor(async () =>
        required(
          (await w.actions(id)).find((action) => action.parent_id && action.extension_job_id),
        ),
      );
      await w.engine.fail(session.lease, 'agent_runtime_unavailable');
      await carried;
      const due = () =>
        w.owner`update assignments set next_run_at=clock_timestamp(),retry_after=null where id=${id}`;
      for (let attempt = 2; attempt <= 3; attempt++) {
        await due();
        const { lease } = await w.waitFor(async () => required(await w.claim(id)));
        await w.engine.fail(lease, 'agent_runtime_unavailable');
      }
      if (at === 'not queued yet') {
        // As if the server had died between reserving the step and queueing it.
        await w.owner`update assignment_actions set extension_job_id=null where id=${step.id}`;
        await w.owner`delete from extension_jobs where id=${step.extension_job_id}`;
      }
      await w.agents.saveVersion(w.callerOf(w.eve), agent.id, {
        definition: w.definition({ code, ...on(eves) }),
      });
      await w.waitFor(async () =>
        expect((await w.agents.get(w.caller, agent.id)).versionNumber).toBe(2),
      );
      f.pause(false);
      await due();
      await w.run(id, [finish()]);
      expect(await w.callOf(id)).toMatchObject({ status: 'done', result: 'account_unavailable' });
      expect(f.asked).toEqual([]);
    },
    60_000,
  );

  it.each([0, 25_000])(
    'ask a read again whose worker died while its caller went on, %d ms in',
    async (after) => {
      const f = await fixture();
      const { w } = f;
      const agent = await w.agent({
        extensionTools: [{ installationId: f.clinicId, name: 'find_slots' }],
      });
      const id = await w.start(agent.id);
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.answer(async () => held.then(() => ({ at: 'too late' })));
      const running = w.run(id, [
        call('find_slots', {}),
        (turn) => {
          expect(turn.results[0]).toEqual({ at: 'ten' });
          return finish();
        },
      ]);
      await w.waitFor(async () => expect(f.asked).toHaveLength(1));
      // Past the first request for the result, or within it.
      await new Promise((resolve) => setTimeout(resolve, after));
      const [lost] = await w.owner<{ id: string }[]>`update extension_jobs
        set lease_until=clock_timestamp()-interval '1 second',
          run_until=clock_timestamp()-interval '1 second'
        where workspace_id=${w.workspaceId} and status='running' returning id`;
      expect(await f.queue.claim(w.workspaceId, required(lost).id, 'another')).toBeNull();
      f.answer(async () => ({ at: 'ten' }));
      release();
      expect((await running).ended.state).toBe('done');
      expect(f.asked).toHaveLength(2);
    },
    90_000,
  );
});
