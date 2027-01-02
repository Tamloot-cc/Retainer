import { AGENT_CODE_PROTOCOL, type AgentCheckProblem } from '@retainer/shared';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { builtInCodeTools, CTX_TOOLS } from '../../src/agents/code.js';
import { FunctionQueue, stepResult } from '../../src/agents/functions.js';
import { agentsGuide } from '../../src/agents/guide.js';
import { inWorkspace, type Tx } from '../../src/db/tx.js';
import { resolveJobAction, submitJobAction } from '../../src/job-runtime/actions.js';
import { admitJob } from '../../src/job-runtime/authority.js';
import { lockJobThread, lockPlanRouting } from '../../src/job-runtime/delivery.js';
import { promptingDelivery } from '../../src/job-runtime/plan-rules.js';
import type { JobAction } from '../../src/job-runtime/types.js';
import { setWakeup } from '../../src/job-runtime/wakeups.js';
import { createRecord } from '../../src/records/service.js';
import { type CodeWorld, codeWorld } from '../helpers/agent-code.js';
import { runnerFor } from '../helpers/agent-code-runner.js';
import { call, expectError, finish, required, result } from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';

/** An agent's code: its check, its calls and its steps (docs/specs/agents-rebuild-step-2.md §5, §6). */
const db = useTestDatabase();
const DANA = 'dana@example.com';
const signal = () => AbortSignal.timeout(20_000);

/** A file with one tool, `act`, whose body is given. */
const act = (body: string, rest = '') => `
export const tools = {
  act: tool({
    description: 'Do the thing.',
    input: { type: 'object', properties: { n: { type: 'integer' } }, additionalProperties: false },
    async run(input, ctx) { ${body} },
  }),
};
${rest}`;
const task = (step: string, title = step) =>
  `await ctx.upsert_record('${step}', { object: 'task', values: { title: '${title}' } });`;
const mail = (step: string, text = 'Hello') =>
  `await ctx.email_send('${step}', { to: ['${DANA}'], subject: 'Your visit', text: '${text}' });`;
/** Waits until another transaction waits for a lock this one holds. */
async function blocks(w: CodeWorld, tx: Tx) {
  const [me] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
  await w.waitFor(async () =>
    expect(
      await w.owner`select 1 from pg_stat_activity
        where ${required(me).pid}=any(pg_blocking_pids(pid))`,
    ).not.toHaveLength(0),
  );
}
const ask = call('ask', { question: 'What now?' });
const steps = async (w: CodeWorld, id: string) =>
  (await w.actions(id)).filter((action) => action.parent_id);
const titles = async (w: CodeWorld) =>
  (
    await w.owner<{ label: string }[]>`select r.label from records r join object_types o
      on o.id=r.object_type_id where r.workspace_id=${w.workspaceId} and o.name_singular='task'
      order by r.label`
  ).map(({ label }) => label);

describe.concurrent('the check', () => {
  it('gives a call the same ctx names its code was checked against', async () => {
    const w = await codeWorld(db);
    const described = await builtInCodeTools(w.host, w.workspaceId);
    expect([...described.map(({ name }) => name), 'model'].toSorted()).toEqual(
      [...CTX_TOOLS].toSorted(),
    );
  });

  it('names the line of a type error, and the old version keeps running', async () => {
    const w = await codeWorld(db);
    const agent = await w.agent();
    const saved = await w.agents.saveVersion(w.caller, agent.id, {
      definition: w.definition({ code: act(`const n: string = input.n; return n;`) }),
    });
    expect(saved.version).toMatchObject({ live: false, check: 'checking' });
    expect(saved.agent.pendingVersion).toMatchObject({ number: 2, check: 'checking' });
    expect(saved.agent.versionNumber).toBe(1);
    expect(await w.worker.check(w.workspaceId, signal())).toBe(true);
    const failed = await w.agents.get(w.caller, agent.id);
    expect(failed.versionNumber).toBe(1);
    expect(failed.pendingVersion).toMatchObject({
      check: 'failed',
      problems: [
        { line: 6, message: expect.stringMatching(/string/) },
      ] as Partial<AgentCheckProblem>[],
    });
    expect(await w.worker.check(w.workspaceId, signal())).toBe(false);
  }, 30_000);

  it('listens only to the check under way after a version was restored', async () => {
    const w = await codeWorld(db);
    const agent = await w.agent();
    await w.agents.saveVersion(w.caller, agent.id, {
      definition: w.definition({ code: act('return 1;') }),
    });
    const old = required(await w.checks.claim(w.workspaceId));
    await w.agents.restoreVersion(w.caller, agent.id, old.versionId);
    const current = required(await w.checks.claim(w.workspaceId));
    expect(current.versionId).toBe(old.versionId);
    await w.checks.unavailable(old, 'The old check gave up.', true);
    expect((await w.agents.get(w.caller, agent.id)).pendingVersion).toMatchObject({
      check: 'checking',
    });
    await w.checks.unavailable(current, 'This one did too.', true);
    expect((await w.agents.get(w.caller, agent.id)).pendingVersion?.check).not.toBe('checking');
  }, 60_000);

  it('changes nothing when a newer save, a restore or archiving came first', async () => {
    const w = await codeWorld(db);
    const agent = await w.agent();
    const code = act('return 1;');
    const save = () =>
      w.agents.saveVersion(w.caller, agent.id, { definition: w.definition({ code }) });
    const slow = async (meanwhile: () => Promise<unknown>) => {
      await save();
      const claimed = required(await w.checks.claim(w.workspaceId));
      const { checkAgentCode } = await import('@retainer/runner/agent');
      const { codeSurface } = await import('../../src/agents/surface.js');
      const types = await codeSurface(w).types(w.workspaceId, claimed.definition);
      const found = await checkAgentCode(claimed.code, types, signal());
      await meanwhile();
      return w.checks.finish(claimed, found);
    };
    const first = required(agent.versionId);
    expect(await slow(save)).toBeNull();
    expect((await w.agents.get(w.caller, agent.id)).versionId).toBe(first);
    // The newer one passes and goes live.
    expect(await w.worker.check(w.workspaceId, signal())).toBe(true);
    const now = await w.agents.get(w.caller, agent.id);
    expect(now.versionNumber).toBe(3);
    const live = required(now.versionId);

    expect(await slow(() => w.agents.restoreVersion(w.caller, agent.id, first))).toBeNull();
    expect((await w.agents.get(w.caller, agent.id)).versionId).toBe(first);
    // Code that passed once goes live at once.
    const restored = await w.agents.restoreVersion(w.caller, agent.id, live);
    expect(restored.versionId).toBe(live);
    expect(restored.pendingVersion).toBeNull();
    // One that was replaced before its check ended is checked first.
    const [replaced] = await w.owner<{ id: string }[]>`select id from job_plan_versions
      where plan_id=${agent.id} and number=2`;
    const again = await w.agents.restoreVersion(w.caller, agent.id, required(replaced).id);
    expect(again.versionId).toBe(live);
    expect(again.pendingVersion).toMatchObject({ number: 2, check: 'checking' });

    expect(
      await slow(() => w.agents.setState(w.caller, agent.id, { state: 'archived' })),
    ).toBeNull();
  }, 60_000);

  it('keeps a new agent a draft until its code passed', async () => {
    const w = await codeWorld(db);
    const created = await w.agents.create(w.caller, {
      name: 'Draft',
      definition: w.definition({ code: act('return nothing;') }),
    });
    expect(created).toMatchObject({ name: 'Draft', versionId: null });
    const on = () => w.agents.setState(w.caller, created.id, { state: 'on' });
    await expect(on()).rejects.toMatchObject({ code: 'version_checking' });
    await w.worker.check(w.workspaceId, signal());
    await expect(on()).rejects.toMatchObject({
      code: 'version_check_failed',
      details: { problems: [{ line: 6 }] },
    });
    await w.agents.saveVersion(w.caller, created.id, {
      definition: w.definition({ code: act('return 1;') }),
    });
    await w.worker.check(w.workspaceId, signal());
    expect(await on()).toMatchObject({ state: 'on', versionNumber: 2 });
    const version = await w.agents.version(
      w.caller,
      created.id,
      required((await w.agents.get(w.caller, created.id)).versionId),
    );
    expect(version).toMatchObject({
      check: 'passed',
      exports: { tools: [{ name: 'act', description: 'Do the thing.' }], context: false },
    });
  }, 30_000);

  it('says so where there is no sandbox, and after three failures of one', async () => {
    const w = await codeWorld(db);
    const agent = await w.agent();
    const save = () =>
      w.agents.saveVersion(w.caller, agent.id, {
        definition: w.definition({ code: act('return 1;') }),
      });
    const state = async () => (await w.agents.get(w.caller, agent.id)).pendingVersion;
    await save();
    await w.make({ runner: undefined }).check(w.workspaceId, signal());
    expect(await state()).toMatchObject({ check: 'unavailable' });
    await save();
    const broken = w.make({
      runner: {
        executable: {} as never,
        apiOrigin: w.origin,
        invoke: async () => ({ status: 'failed', code: 'sandbox_unavailable' }),
      },
    });
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect(await state()).toMatchObject({ check: 'checking' });
      await w.owner`update job_plan_versions set validation=validation-'nextCheckAt'
        where plan_id=${agent.id} and validation->>'status'='pending'`;
      expect(await broken.check(w.workspaceId, signal())).toBe(true);
    }
    expect(await state()).toMatchObject({ check: 'unavailable' });
    expect((await w.agents.get(w.caller, agent.id)).versionNumber).toBe(1);
  }, 30_000);

  it('compiles live code again when the runner changed, and fails a call that no longer fits', async () => {
    const w = await codeWorld(db);
    const agent = await w.codeAgent(act('return 7;'));
    const version = required(agent.versionId);
    await w.owner`update job_plan_versions
      set validation=jsonb_set(validation,'{artifact,protocol}','0') where id=${version}`;
    w.work();
    const seen: unknown[] = [];
    await w.run(await w.start(agent.id), [
      call('act', {}),
      (turn) => {
        seen.push(turn.results[0]);
        return finish();
      },
    ]);
    expect(seen).toEqual([7]);
    const [row] = await w.owner`select validation->'artifact'->'protocol' as protocol
      from job_plan_versions where id=${version}`;
    expect(row?.protocol).toBe(AGENT_CODE_PROTOCOL);
    // What an earlier release let through: an action of a history had a text.
    const body = act(
      `const { items } = await ctx.history_read('past', {}); return items.every((x) => x.text.trim());`,
    );
    await w.owner`update job_plan_versions
      set validation=jsonb_set(validation,'{artifact,protocol}','1'),
        definition=jsonb_set(definition,'{code}',${w.owner.json(body)}) where id=${version}`;
    await w.run(await w.start(agent.id), [
      call('act', {}),
      (turn) => {
        expectError(turn, 'code_outdated');
        return finish();
      },
    ]);
  }, 30_000);
});

describe.concurrent('a call and its steps', () => {
  it('returns to the model what the code returned or refused, and offers it as a tool', async () => {
    const w = await codeWorld(db);
    w.work();
    const agent = await w.codeAgent(
      act(
        `const found = await ctx.search('find', { query: 'nobody' });
         if (input.n === 2) refuse('Two is too many.');
         return { n: input.n ?? null, found: found.records.length, about: ctx.assignment.about };`,
      ),
      { tools: [] },
    );
    const { load, turns } = await w.run(await w.start(agent.id), [
      {
        calls: [
          { tool: 'act', input: { n: 1 } },
          { tool: 'act', input: { n: 2 } },
        ],
      },
      (turn) => {
        // Two calls of one answer are two calls.
        expect(turn.results[0]).toEqual({ n: 1, found: 0, about: null });
        expect(result(turn, 1).error).toMatchObject({
          code: 'refused',
          message: 'Two is too many.',
        });
        return call('act', { n: 'three' });
      },
      (turn) => {
        expect(result(turn).error).toMatchObject({ code: 'invalid_input' });
        // Not in `tools`, so the model may not call it itself.
        return call('email_send', { to: [DANA], subject: 'x', text: 'x' });
      },
      (turn) => {
        expect(result(turn).error).toBeDefined();
        return finish();
      },
    ]);
    if (load.ended || load.pending) throw new Error('expected a run');
    expect(load.tools.map(({ name }) => name)).toContain('act');
    expect(load.tools.map(({ name }) => name)).not.toContain('email_send');
    expect(turns).toHaveLength(4);
    expect(w.mail.requests).toEqual([]);
    expect(w.errors).toEqual([]);
  }, 30_000);

  it('reads a history whose text is cut inside an emoji', async () => {
    const w = await codeWorld(db);
    w.work();
    const agent = await w.codeAgent(
      act(`return JSON.stringify(await ctx.history_read('past', {})).length > 100;`),
    );
    const id = await w.start(agent.id);
    // One of the two has an emoji across the cut, wherever the text around it starts.
    const notes = (pad: string) => call('notes_update', { notes: `${pad}${'😀'.repeat(1200)}` });
    await w.run(id, [
      notes(''),
      notes('a'),
      call('act', {}),
      (turn) => {
        expect(turn.results[0]).toBe(true);
        return finish();
      },
    ]);
  }, 40_000);

  it('pages through a history longer than one result, and loses nothing', async () => {
    const w = await codeWorld(db);
    w.work();
    const agent = await w.codeAgent(
      act(`
      const pages: number[] = [], notes: string[] = [];
      let before: string | null = null;
      do {
        const page: HistoryData = await ctx.history_read('page ' + pages.length, {
          tools: ['notes_update'], limit: 100, ...(before ? { before } : {}),
        });
        pages.push(JSON.stringify(page).length);
        for (const x of page.items)
          if (x.kind === 'action') notes.push(x.input.truncated ? 'cut' : x.input.notes.slice(0, 50));
        before = page.before;
      } while (before);
      return { pages, notes };`),
    );
    const id = await w.start(agent.id);
    const key = 'k'.repeat(43);
    const long = [1, 2, 3, 4, 5, 6].map((n) => `${n} ${'x'.repeat(9_000)}`);
    // JSON writes each backslash as two, so this is longer than it looks.
    const all = [`https://example.com/p/${key}`, ...long, '\\'.repeat(19_000)];
    await w.run(id, [
      { calls: all.map((notes) => ({ tool: 'notes_update' as const, input: { notes } })) },
      call('act', {}),
      (turn) => {
        const { pages, notes } = result(turn) as unknown as { pages: number[]; notes: string[] };
        expect(pages.length).toBeGreaterThan(1);
        for (const size of pages) expect(size).toBeLessThan(60_000);
        expect(notes.toReversed()).toEqual([
          'https://example.com/p/…',
          ...long.map((text) => text.slice(0, 50)),
          'cut',
        ]);
        return finish();
      },
    ]);
  }, 40_000);

  it('gives a second attempt the same clock and the same refusals', async () => {
    const w = await codeWorld(db);
    w.work();
    const agent = await w.codeAgent(
      act(
        `const at = new Date(Date.now() + 3_600_000).toISOString();
         ${mail('first')}
         let path = 'sent';
         try { ${mail('second')} } catch (error) { path = (error as { code: string }).code; }
         await ctx.upsert_record('path', { object: 'task', values: { title: path } });
         await ctx.wakeup_set('later', { at, reason: 'look' });
         ${task('end')}
         return { path, at, now: ctx.now, random: Math.random(), id: crypto.randomUUID() };`,
      ),
      { limits: { ...w.definition().limits, sends: 1 } },
    );
    const id = await w.start(agent.id);
    let lost = 0;
    w.hooks.after = async (step) => {
      if (step.step !== 'path' || lost++) return;
      await w.expireLease(id);
      // What refused the second send is gone by the next attempt.
      await w.owner`update jobs set limits=jsonb_set(limits,'{maxSends}','5') where id=${id}`;
    };
    const first = required(await w.claim(id));
    await first.open();
    await expect(first.answer(call('act', {}))).rejects.toMatchObject({ code: 'stale_lease' });
    const { turns } = await w.run(id, [
      (turn) => {
        expect(turn.context).toContain('limit_reached');
        return finish();
      },
    ]);
    expect(turns).toHaveLength(1);
    expect(w.mail.requests).toHaveLength(1);
    const fn = await w.callOf(id);
    const made = fn.result as { at: string; now: string; path: string };
    expect(made.path).toBe('limit_reached');
    expect(Date.parse(made.at) - Date.parse(made.now)).toBe(3_600_000);
    const wakeup = required((await steps(w, id)).find(({ step }) => step === 'later'));
    expect((wakeup.request as { input: { at: string } }).input.at).toBe(made.at);
    expect(await titles(w)).toEqual(['end', 'limit_reached']);
  }, 40_000);

  it('answers pending while a call is longer than a request', async () => {
    const w = await codeWorld(db);
    w.work();
    const agent = await w.codeAgent(act(`${task('slow')} return 'late';`));
    const id = await w.start(agent.id);
    w.hooks.before = () => new Promise((resolve) => setTimeout(resolve, 22_000));
    const session = required(await w.claim(id));
    await session.open();
    const saved = await session.save(call('act', {}));
    if (saved.ended) throw new Error('the run ended');
    const actionId = required(saved.calls[0]).actionId;
    const started = Date.now();
    expect(await w.runtime.carry(session.lease, actionId)).toEqual({ output: null, pending: true });
    expect(Date.now() - started).toBeLessThan(21_500);
    expect(await w.runtime.carry(session.lease, actionId)).toEqual({ output: 'late' });
    expect(await titles(w)).toEqual(['slow']);
  }, 60_000);

  it('stops at a step nobody can account for, also when the code catches it', async () => {
    const w = await codeWorld(db);
    w.work();
    w.mail.mode = 'lose';
    const agent = await w.codeAgent(
      act(
        `try { ${mail('one')} } catch {}
         try { ${mail('two', 'Again')} } catch {}
         ${task('after')}
         return 'finished';`,
      ),
    );
    const id = await w.start(agent.id);
    await w.run(id, [
      call('act', {}),
      (turn) => {
        expect(result(turn).error).toMatchObject({ code: 'effect_unresolved' });
        return ask;
      },
    ]);
    expect(w.mail.requests).toHaveLength(1);
    expect((await steps(w, id)).map(({ step }) => step)).toEqual(['one']);
    w.mail.mode = 'accept';
    // The agent settles it in its own run, and the call goes on before the model is asked again.
    const [open] = await steps(w, id);
    await w.agents.messageAssignment(w.caller, id, { text: 'It arrived.', idempotencyKey: 'a' });
    const { turns } = await w.run(id, [
      call('action_resolve', {
        actionId: required(open).id,
        outcome: 'done',
        evidence: 'Told so.',
      }),
      (turn) => {
        expect(turn.events).toContain('finished');
        return finish();
      },
    ]);
    expect(turns).toHaveLength(2);
    expect((await w.callOf(id)).status).toBe('done');
    expect((await w.inbox(id)).filter(({ kind }) => kind === 'resolved')).toHaveLength(1);
    expect(await titles(w)).toEqual(['after']);
  }, 40_000);

  it.each([
    ['ask', [{ tool: 'ask', input: { question: 'Anything else?' } }]],
    [
      'wait',
      [
        {
          tool: 'wakeup_set',
          input: { at: new Date(Date.now() + 3 * 86_400_000).toISOString(), reason: 'Later.' },
        },
        { tool: 'wait', input: { for: 'wakeup', note: 'Later.' } },
      ],
    ],
  ])(
    'goes on before the run ends with %s in the answer that settled it',
    async (_how, ending) => {
      const w = await codeWorld(db);
      w.work();
      w.mail.mode = 'lose';
      const agent = await w.codeAgent(act(`${mail('one')} ${task('after')} return 'finished';`));
      const id = await w.start(agent.id);
      await w.run(id, [call('act', {}), ask]);
      const [open] = await steps(w, id);
      await w.agents.messageAssignment(w.caller, id, { text: 'It arrived.', idempotencyKey: 'a' });
      const settle = {
        tool: 'action_resolve',
        input: { actionId: required(open).id, outcome: 'done', evidence: 'Told so.' },
      };
      const { turns } = await w.run(id, [
        { calls: [settle, ...ending] },
        (turn) => {
          expect(turn.events).toContain('finished');
          return finish();
        },
      ]);
      expect(turns).toHaveLength(2);
      expect((await w.callOf(id)).status).toBe('done');
      expect(await titles(w)).toEqual(['after']);
    },
    40_000,
  );

  it('forgets what the code did after an unknown step, also when its result came at once', async () => {
    const w = await codeWorld(db);
    w.work();
    w.mail.mode = 'lose';
    const agent = await w.codeAgent(
      act(
        `let said = 'gave up';
         try { ${mail('one')} said = 'sent'; } catch { try { ${task('fallback')} } catch {} }
         return said;`,
      ),
    );
    const id = await w.start(agent.id);
    // The provider's word comes between the answer to this step and the code's next one.
    w.hooks.after = async (step) => {
      if (step.step !== 'one') return;
      w.hooks.after = undefined;
      const [open] = await steps(w, id);
      await w.agents.resolveAction(w.caller, id, required(open).id, { outcome: 'done' });
    };
    await w
      .run(id, [
        call('act', {}),
        (turn) => {
          expect(result(turn).error).toMatchObject({ code: 'effect_unresolved' });
          return ask;
        },
        ask,
      ])
      .catch((error: Error) => expect(error.message).toMatch(/once more|ended/));
    await w.waitFor(async () => {
      if ((await w.callOf(id)).status !== 'done') await w.run(id, [ask]).catch(() => {});
      expect(await w.callOf(id)).toMatchObject({ status: 'done', result: 'sent' });
    });
    expect(await titles(w)).toEqual([]);
    expect(w.mail.requests).toHaveLength(1);
  }, 40_000);

  it('does not send an email that still waited when its function failed', async () => {
    const w = await codeWorld(db);
    let queued = () => {};
    const waiting = new Promise<void>((resolve) => {
      queued = resolve;
    });
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let tried = (_granted: boolean) => {};
    const granted = new Promise<boolean>((resolve) => {
      tried = resolve;
    });
    w.mail.queue = async (lease, action) => {
      queued();
      await released;
      const sent = await inWorkspace(w.sql, w.workspaceId, (tx) =>
        submitJobAction(tx, lease, action.id),
      );
      tried(!!sent.dispatchGranted);
      return sent;
    };
    // A runner that answers while the email waits, and a queue that tries it while the run is live.
    class Queue extends FunctionQueue {
      override async finish(...args: Parameters<FunctionQueue['finish']>) {
        const saved = await super.finish(...args);
        release();
        await granted;
        return saved;
      }
    }
    const real = runnerFor(w.origin);
    w.work(
      w.make({
        functions: new Queue(w.sql),
        runner: {
          ...real,
          invoke: async (target, invocation, signal) => {
            const running = real.invoke(target, invocation, signal);
            if (invocation.kind !== 'agent_function') return running;
            await waiting;
            void running.catch(() => {});
            return {
              status: 'succeeded',
              output: { ok: false, code: 'function_failed', message: 'It ended.' },
            } as Awaited<typeof running>;
          },
        },
      }),
    );
    const agent = await w.codeAgent(act(mail('one')));
    const id = await w.start(agent.id);
    await w.run(id, [call('act', {}), ask]);
    expect(await w.callOf(id)).toMatchObject({
      status: 'failed',
      result: { steps: [{ step: 'one', status: 'failed' }] },
    });
    expect(await granted).toBe(false);
    const [job] = await w.owner`select send_count from jobs where id=${id}`;
    expect(job?.send_count).toBe(0);
  }, 40_000);

  it('spends by the limit that holds now, on the code it began with', async () => {
    let asked = 0;
    const w = await codeWorld(db, {
      model: (async () => {
        asked++;
        return Response.json({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"kind":"x"}' }],
          usage: { input_tokens: 10, output_tokens: 2000 },
        });
      }) as typeof fetch,
    });
    w.work();
    const model = (step: string) => `await ctx.model('${step}', { instructions: 'Sort.', input: {},
      output: { type: 'object', properties: { kind: { type: 'string' } }, required: ['kind'] } });`;
    const code = act(`${model('first')} ${mail('one')}
      try { ${model('second')} return 'asked'; } catch (error) { return (error as Error).message; }`);
    w.mail.mode = 'lose';
    const agent = await w.codeAgent(code);
    const id = await w.start(agent.id);
    await w.run(id, [call('act', {}), ask]);
    const definition = w.definition({ code });
    await w.agents.saveVersion(w.caller, agent.id, {
      definition: { ...definition, limits: { ...definition.limits, modelUsd: 1 } },
    });
    await w.waitFor(async () =>
      expect((await w.agents.get(w.caller, agent.id)).versionNumber).toBe(2),
    );
    const open = (await steps(w, id)).find(({ step }) => step === 'one');
    await w.agents.resolveAction(w.caller, id, required(open).id, { outcome: 'done' });
    await w.run(id, [ask]).catch(() => {});
    expect((await w.callOf(id)).result).toMatch(/model budget/);
    expect(asked).toBe(1);
  }, 40_000);

  it('answers a thread while an email on it is imported', async () => {
    const w = await codeWorld(db);
    w.work();
    const agent = await w.codeAgent(
      `export const tools = { answer: tool({
        description: 'Answer.',
        input: { type: 'object', properties: { to: { type: 'string' } }, required: ['to'], additionalProperties: false },
        async run(input, ctx) { return ctx.email_reply('answer', { replyTo: input.to, text: 'Yes.' }); },
      }) };`,
    );
    const mailed = await w.deliver({ threadId: 'thread-a', from: DANA, text: 'Can I book?' });
    const id = await w.start(agent.id);
    let importing: Promise<void> | undefined;
    w.hooks.before = async () => {
      if (importing) return;
      let held = () => {};
      const ready = new Promise<void>((resolve) => {
        held = resolve;
      });
      // As an import does: the thread first, then the routing of the agent that owns it.
      importing = inWorkspace(w.sql, w.workspaceId, async (tx) => {
        // Shorter than Postgres takes to notice a deadlock, which a retry would hide.
        await tx`set local lock_timeout='500ms'`;
        await lockJobThread(tx, w.workspaceId, {
          provider: w.provider,
          accountId: required(
            (
              await tx<{ id: string }[]>`select authority->'accounts'->0->>'installationId'
            as id from jobs where id=${id}`
            )[0],
          ).id,
          providerThreadId: 'thread-a',
        });
        held();
        await blocks(w, tx);
        await lockPlanRouting(tx, w.workspaceId, agent.id);
      });
      await ready;
    };
    await w.run(id, [
      call('answer', { to: mailed.eventId }),
      (turn) => {
        expect(result(turn)).toMatchObject({ sent: true });
        return call('wait', { for: 'reply', note: 'Waiting.' });
      },
    ]);
    await importing;
  }, 40_000);

  it('refuses the 101st effect of a run, counted across its steps', async () => {
    const w = await codeWorld(db);
    w.work();
    const agent = await w.codeAgent(
      act(
        `for (let i = 0; i < 101; i++)
           await ctx.upsert_record('task ' + i, { object: 'task', values: { title: 'T' + i } });
         return 'all';`,
      ),
    );
    await w.run(await w.start(agent.id), [
      call('act', {}),
      (turn) => {
        expect(result(turn).error?.code).toMatch(/limit/);
        return finish();
      },
    ]);
    expect(await titles(w)).toHaveLength(100);
  }, 40_000);

  it('asks a model beside the sandbox, and counts what it cost', async () => {
    const seen: unknown[] = [];
    const w = await codeWorld(db, {
      model: (async (_url: unknown, init: RequestInit) => {
        seen.push(JSON.parse(String(init.body)));
        // The first request is lost, and asking again is safe.
        if (seen.length === 1) return new Response(null, { status: 503 });
        return Response.json({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"kind":"question"}' }],
          usage: { input_tokens: 10, output_tokens: 4900 },
        });
      }) as typeof fetch,
    });
    w.work();
    const agent = await w.codeAgent(
      act(
        `const said = await ctx.model('sort ' + input.n, {
           instructions: 'What is it?',
           input: { text: 'When?' },
           output: { type: 'object', properties: { kind: { type: 'string' } }, required: ['kind'] },
         });
         return said.kind;`,
      ),
    );
    const id = await w.start(agent.id);
    await w
      .run(id, [
        {
          calls: [
            { tool: 'act', input: { n: 1 } },
            { tool: 'act', input: { n: 2 } },
          ],
        },
        (turn) => {
          expect(turn.results).toEqual(['question', 'question']);
          return call('act', { n: 3 });
        },
      ])
      .catch((error: Error) => expect(error.message).toMatch(/once more|ended/));
    expect(seen).toHaveLength(3);
    const [run] =
      await w.owner`select sum(model_usd)::float as usd from job_runs where job_id=${id}`;
    expect(run?.usd).toBeGreaterThan(9.7);
  }, 40_000);
});

it('returns a function timeout to the model while the assignment can continue', async () => {
  const w = await codeWorld(db);
  const id = await w.start((await w.codeAgent(act('return 1;'))).id);
  const session = required(await w.claim(id));
  await session.open();
  const saved = await session.save(call('act', {}));
  if (saved.ended) throw new Error('missing call');
  const { actionId } = required(saved.calls[0]);
  const carried = w.runtime.carry(session.lease, actionId);
  await w.waitFor(async () => expect((await w.callOf(id)).dispatch_state).toBe('submitted'));
  const worker = w.make({
    runner: {
      ...runnerFor(w.origin),
      invoke: async () => ({ status: 'failed', code: 'execution_timeout' }),
    },
  });
  expect(await worker.runFunction(w.workspaceId, signal(), actionId)).toBe(true);
  expect(await carried).toMatchObject({ output: { error: { code: 'function_timeout' } } });
  expect(await w.callOf(id)).toMatchObject({ status: 'failed', error_code: 'function_timeout' });
  await w.runtime.heartbeat(session.lease);
}, 40000);

it('lets the sandbox end itself at its deadline', async () => {
  const w = await codeWorld(db);
  const id = await w.start((await w.codeAgent(act('return 1;'))).id);
  const session = required(await w.claim(id));
  await session.open();
  const saved = await session.save(call('act', {}));
  if (saved.ended) throw new Error('the run ended');
  const { actionId } = required(saved.calls[0]);
  const carried = w.runtime.carry(session.lease, actionId).catch(() => {});
  await w.waitFor(async () => expect((await w.callOf(id)).dispatch_state).toBe('submitted'));
  await w.owner`update job_runs set effects_until=clock_timestamp()+interval '2 seconds'
      where id=${session.lease.runId}`;
  let ended: boolean | undefined;
  const worker = w.make({
    runner: {
      ...runnerFor(w.origin),
      invoke: async (_target, invocation, stop) => {
        await new Promise((resolve) =>
          setTimeout(resolve, Date.parse(invocation.deadline) - Date.now() + 500),
        );
        ended = stop.aborted;
        return { status: 'failed', code: 'execution_timeout' };
      },
    },
  });
  expect(await worker.runFunction(w.workspaceId, signal(), actionId)).toBe(true);
  expect(ended).toBe(false);
  await w.expireLease(id);
  await carried;
}, 60_000);

describe('model steps', () => {
  const asks = act(`try {
      return await ctx.model('sort', { instructions: 'Sort it.', output: { type: 'string' } });
    } catch (error) { return (error as any).code; }`);

  it('are refused at once where there is no model proxy', async () => {
    const w = await codeWorld(db);
    w.work();
    const id = await w.start((await w.codeAgent(asks)).id);
    await w.run(id, [call('act', {}), finish()]);
    expect(await w.callOf(id)).toMatchObject({ status: 'done', result: 'model_unavailable' });
  }, 40_000);

  it('do not hold a call whose model worker stopped', async () => {
    const w = await codeWorld(db);
    const agent = await w.codeAgent(asks);
    w.work(
      w.make({
        model: async () => {
          throw new Error('the model worker stopped');
        },
      }),
    );
    const id = await w.start(agent.id);
    const session = required(await w.claim(id));
    await session.open();
    const saved = await session.save(call('act', {}));
    if (saved.ended) throw new Error('the run ended');
    const carried = w.runtime
      .carry(session.lease, required(saved.calls[0]).actionId)
      .catch(() => {});
    await vi.waitFor(
      async () =>
        expect(
          await w.owner`select state,failure_code from job_runs where id=${session.lease.runId}`,
        ).toMatchObject([{ failure_code: 'model_worker_failed' }]),
      { timeout: 10_000, interval: 50 },
    );
    await carried;
    expect(w.errors).toHaveLength(1);
  }, 40_000);

  it('that an earlier run left are held to the budget of now', async () => {
    let requests = 0;
    const w = await codeWorld(db, {
      model: (async () => {
        requests++;
        return new Response(null, { status: 400 });
      }) as typeof fetch,
    });
    const agent = await w.codeAgent(asks);
    // Its worker never gets to the model step.
    const end = w.work(
      w.make({
        model: (_run, stop) =>
          new Promise((resolve) => stop.addEventListener('abort', () => resolve())),
      }),
    );
    const id = await w.start(agent.id);
    const session = required(await w.claim(id));
    await session.open();
    const saved = await session.save(call('act', {}));
    if (saved.ended) throw new Error('the run ended');
    const carried = w.runtime
      .carry(session.lease, required(saved.calls[0]).actionId)
      .catch(() => {});
    await w.waitFor(async () => expect(await steps(w, id)).toHaveLength(1));
    await w.engine.fail(session.lease, 'agent_runtime_unavailable');
    await carried;
    const due = () =>
      w.owner`update jobs set next_run_at=clock_timestamp(),retry_after=null where id=${id}`;
    for (let attempt = 2; attempt <= 3; attempt++) {
      await due();
      const { lease } = await w.waitFor(async () => required(await w.claim(id)));
      await w.engine.fail(lease, 'agent_runtime_unavailable');
    }
    await end();
    await w.owner`update job_runs set model_usd=1 where id=${session.lease.runId}`;
    const definition = w.definition({ code: asks });
    await w.agents.saveVersion(w.caller, agent.id, {
      definition: { ...definition, limits: { ...definition.limits, modelUsd: 0.5 } },
    });
    w.work();
    await w.waitFor(async () =>
      expect((await w.agents.get(w.caller, agent.id)).versionNumber).toBe(2),
    );
    await due();
    // The rest of the run finds the budget used as well.
    await w.run(id, [finish()]).catch(() => {});
    expect(await w.callOf(id)).toMatchObject({ status: 'done', result: 'limit_reached' });
    expect(requests).toBe(0);
  }, 60_000);
});

describe('who may go on with a call', () => {
  let w: CodeWorld;
  let agentId: string;
  beforeAll(async () => {
    w = await codeWorld(db);
    agentId = (await w.codeAgent(act(`${task('one')} ${task('two')} return 'both';`))).id;
  });

  /** A run whose call waits for a worker. */
  async function queued() {
    const id = await w.start(agentId);
    const session = required(await w.claim(id));
    await session.open();
    const saved = await session.save(call('act', {}));
    if (saved.ended) throw new Error('the run ended');
    const actionId = required(saved.calls[0]).actionId;
    const carried = w.runtime.carry(session.lease, actionId).catch((error: unknown) => error);
    await w.waitFor(async () => expect((await w.callOf(id)).dispatch_state).toBe('submitted'));
    return { id, session, actionId, carried };
  }

  it('regrants a function after its worker dies while its model lease stays alive', async () => {
    const { id, actionId, session, carried } = await queued();
    const old = required(await w.functions.take(w.workspaceId, actionId));
    const ask = async (grant: typeof old) => {
      const token = await w.tokens.issueFunction(grant.call, grant.effectsUntil);
      return fetch(`${w.origin}/v1/assignments/functions/step`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          step: 'sort',
          tool: 'model',
          input: {
            instructions: 'Sort it.',
            input: {},
            output: { type: 'string' },
          },
        }),
      });
    };
    const first = ask(old);
    const submit = () =>
      w.waitFor(async () => {
        const [row] =
          await w.owner`select id from job_actions where parent_id=${actionId} and kind='model'
        and dispatch_state='reserved' and dispatch_run_id=${session.lease.runId}`;
        return inWorkspace(w.sql, w.workspaceId, (tx) =>
          submitJobAction(tx, session.lease, required(row).id),
        );
      });
    const lost = await submit();
    // Also leave a read queued on an extension worker. Its old job must
    // not prevent the replacement from enqueueing a new read.
    await w.owner`insert into job_actions (workspace_id,job_id,first_run_id,intent_key,
      kind,operation,request_hash,request,effect_class,created_by,parent_id,step,
      dispatch_state,dispatch_nonce,dispatch_run_id,dispatch_fence,dispatch_at,extension_job_id)
      select workspace_id,job_id,first_run_id,'lost-read','tool','find_slots',request_hash,
        request,'read',created_by,parent_id,'slots','submitted',uuidv7(),dispatch_run_id,
        dispatch_fence,dispatch_at,uuidv7() from job_actions where id=${lost.id}`;
    await w.owner`update job_actions set picked_up_at=clock_timestamp()-interval '301 seconds' where id=${actionId}`;
    await w.runtime.heartbeat(session.lease);
    const replacement = await w.waitFor(async () =>
      required(await w.functions.take(w.workspaceId, actionId)),
    );
    expect(
      await w.owner`select dispatch_state,extension_job_id from job_actions
      where parent_id=${actionId} and step='slots'`,
    ).toMatchObject([{ dispatch_state: 'reserved', extension_job_id: null }]);
    const replay = ask(replacement);
    const fresh = await submit();
    expect(fresh.id).toBe(lost.id);
    expect(fresh.dispatch_nonce).not.toBe(lost.dispatch_nonce);
    const answer = (nonce: string, result: string) =>
      inWorkspace(w.sql, w.workspaceId, (tx) =>
        resolveJobAction(tx, w.workspaceId, fresh.id, nonce, { status: 'done', result }),
      );
    await expect(answer(required(lost.dispatch_nonce), 'late')).rejects.toMatchObject({
      code: 'stale_dispatch',
    });
    await answer(required(fresh.dispatch_nonce), 'fresh');
    expect(await (await replay).text()).toContain('fresh');
    await first;
    expect(replacement.call.fence).toBe(old.call.fence);
    expect(replacement.call.nonce).not.toBe(old.call.nonce);
    await expect(
      w.functions.finish(old.call, { ok: false, code: 'function_timeout', message: 'late' }),
    ).rejects.toThrow();
    await w.functions.finish(replacement.call, { ok: true, result: 'replacement' });
    await carried;
    expect(await w.callOf(id)).toMatchObject({ status: 'done', result: 'replacement' });
  }, 30000);

  it('gives it to one of two workers, and a late first one saves nothing', async () => {
    const { id, actionId, carried } = await queued();
    const taken: NonNullable<Awaited<ReturnType<typeof w.functions.take>>>[] = [];
    // A worker passes over a call whose row is locked at that moment, and looks again.
    await w.waitFor(async () => {
      const found = await Promise.all(
        [1, 2, 3].map(() => w.functions.take(w.workspaceId, actionId)),
      );
      taken.push(...found.filter((entry) => entry !== null));
      expect(taken).toHaveLength(1);
    });
    const late = required(taken[0]).call;
    await w.expireLease(id);
    await carried;
    const next = required(await w.claim(id));
    const open = next.open();
    const second = await w.waitFor(async () =>
      required(await w.functions.take(w.workspaceId, actionId)),
    );
    await expect(w.functions.finish(late, { ok: true, result: 'late' })).rejects.toThrow();
    await w.functions.finish(second.call, { ok: true, result: 'second' });
    await open;
    expect(await w.callOf(id)).toMatchObject({ status: 'done', result: 'second' });
  }, 30_000);

  it('refuses every step after Stop, and ends the sandbox', async () => {
    const { id, actionId, carried } = await queued();
    w.hooks.before = async (step) => {
      if (step.step === 'two') await w.agents.stop(w.caller, id);
    };
    expect(await w.worker.runFunction(w.workspaceId, signal(), actionId)).toBe(true);
    w.hooks.before = undefined;
    await carried;
    expect((await steps(w, id)).map(({ step, status }) => ({ step, status }))).toEqual([
      { step: 'one', status: 'done' },
    ]);
    expect((await w.job(id)).state).toBe('stopped');
  }, 30_000);

  it('takes its credential for its own call and nothing else', async () => {
    const { id, session, actionId, carried } = await queued();
    const { call: held, effectsUntil } = await w.waitFor(async () =>
      required(await w.functions.take(w.workspaceId, actionId)),
    );
    const send = (path: string, token: string, body?: unknown) =>
      fetch(`${w.origin}/v1/assignments/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
    const step = { step: 'x', tool: 'search', input: { query: 'a' } };
    const token = await w.tokens.issueFunction(held, effectsUntil);
    expect((await send('functions/state', token)).status).toBe(200);
    expect((await send('runtime/load', token, {})).status).toBeGreaterThanOrEqual(400);
    const run = await w.tokens.issueJob(session.lease, effectsUntil, 'agent');
    expect((await send('functions/step', run, step)).status).toBe(401);
    // Another call of the same run, or another dispatch of this one.
    for (const other of [
      { ...held, actionId: held.runId },
      { ...held, nonce: held.runId },
    ])
      expect(
        (await send('functions/step', await w.tokens.issueFunction(other, effectsUntil), step))
          .status,
      ).toBeGreaterThanOrEqual(400);
    expect(await steps(w, id)).toEqual([]);
    await w.functions.finish(held, { ok: true, result: null });
    await carried;
  }, 30_000);

  it('drops a call that was left, and not one that runs', async () => {
    const { id, actionId, carried } = await queued();
    await w.functions.take(w.workspaceId, actionId);
    const drop = () => w.agents.resolveAction(w.caller, id, actionId, { outcome: 'dropped' });
    await expect(drop()).rejects.toMatchObject({ code: 'action_not_droppable' });
    await w.expireLease(id);
    await carried;
    expect(await drop()).toMatchObject({ status: 'failed' });
    expect(await w.callOf(id)).toMatchObject({ status: 'failed', error_code: 'dropped' });
    const { turns } = await w.run(id, [
      (turn) => {
        expect(turn.context).toContain('dropped');
        return finish();
      },
    ]);
    expect(turns).toHaveLength(1);
  }, 30_000);

  it('finishes a call on the code it began with, and starts the next on the new version', async () => {
    // Its own world: the worker below takes any call that waits in the workspace.
    const w = await codeWorld(db);
    const agent = await w.codeAgent(act(`${task('old one')} return 'old';`));
    const id = await w.start(agent.id);
    w.hooks.after = async (step) => {
      if (step.step !== 'old one') return;
      w.hooks.after = undefined;
      await w.agents.saveVersion(w.caller, agent.id, {
        definition: w.definition({ code: act(`return 'new';`) }),
      });
      await w.worker.check(w.workspaceId, signal());
      await w.expireLease(id);
    };
    const end = w.work(w.make());
    const first = required(await w.claim(id));
    await first.open();
    await expect(first.answer(call('act', {}))).rejects.toMatchObject({ code: 'stale_lease' });
    // The worker in the background may have taken the check first.
    await w.waitFor(async () =>
      expect((await w.agents.get(w.caller, agent.id)).versionNumber).toBe(2),
    );
    await w.run(id, [
      (turn) => {
        expect(turn.context).toMatch(/act\([^\n]*→ old/);
        return call('act', {});
      },
      (turn) => {
        // The attempt goes on with the version its run started on.
        expect(['old', 'new']).toContain(turn.results[0]);
        return ask;
      },
    ]);
    await w.agents.messageAssignment(w.caller, id, { text: 'Go on.', idempotencyKey: 'go' });
    await w.run(id, [
      call('act', {}),
      (turn) => {
        expect(turn.results[0]).toBe('new');
        return finish();
      },
    ]);
    await end();
  }, 60_000);
});

it('starts more of its own work from code, once, for the same member and not without end', async () => {
  const w = await codeWorld(db);
  w.work();
  const agent = await w.codeAgent(`export const tools = {
    more: tool({
      description: 'Start more.',
      input: { type: 'object', properties: { about: { type: 'string' } }, required: ['about'], additionalProperties: false },
      async run(input, ctx) {
        const first = await ctx.assignment_start('first', { goal: 'Call Dana.', about: input.about, key: 'record' });
        const again = await ctx.assignment_start('again', { goal: 'Call her again.', about: input.about, key: 'record' });
        return { first, again };
      },
    }),
  };`);
  const dana = (
    await createRecord(w.sql, w.caller, 'person', { name: { first: 'Dana', last: 'L' } })
  ).record.id;
  const id = await w.start(agent.id);
  const { turns } = await w.run(id, [call('more', { about: dana }), finish()]);
  const { first, again } = result(required(turns[1])) as Record<
    string,
    { assignmentId: string; started: boolean }
  >;
  expect(first?.started).toBe(true);
  expect(again).toEqual({ assignmentId: first?.assignmentId, started: false });
  const started = required(first).assignmentId;
  expect(await w.agents.getAssignment(w.caller, started)).toMatchObject({
    goal: 'Call Dana.',
    about: { id: dana },
    startedBy: { type: 'agent' },
  });
  const inbox = await w.owner<{ kind: string; payload: Record<string, unknown> }[]>`
    select kind,payload,cause,cause_depth from job_inbox where job_id=${started}
    order by seq`;
  expect(inbox).toMatchObject([
    { kind: 'start', cause: [agent.id], cause_depth: 1 },
    { kind: 'start', cause: [agent.id], cause_depth: 1 },
  ]);
  // No person asked for it, so it keeps the gap between messages.
  expect(inbox.map((row) => promptingDelivery(row.kind, row.payload))).toEqual([false, false]);

  // The eighth start in a row is refused.
  const deep = await w.start(agent.id);
  await w.owner`update job_inbox set cause_depth=7 where job_id=${deep}`;
  const last = await w.run(deep, [call('more', { about: dana }), finish()]);
  expect(result(required(last.turns[1])).error).toMatchObject({ code: 'limit_reached' });
}, 60_000);

it('starts nothing about a record that is being deleted', async () => {
  const w = await codeWorld(db);
  w.work();
  const agent = await w.codeAgent(
    act(`try { await ctx.assignment_start('more', { goal: 'Call.', about: ctx.assignment.goal }); return 'started'; }
      catch (error) { return (error as any).code; }`),
  );
  const person = async () =>
    (await createRecord(w.sql, w.caller, 'person', { name: { first: 'Dana', last: 'L' } })).record
      .id;
  /** Deletes the record while the work is being started, as another session would. */
  const deleting = async (record: string, start: () => Promise<unknown>) => {
    let started: Promise<unknown> | undefined;
    await inWorkspace(w.sql, w.workspaceId, async (tx) => {
      await tx`update records set deleted_at=clock_timestamp() where id=${record}`;
      started = start();
      await blocks(w, tx);
    });
    return started;
  };
  const about = async (record: string) =>
    w.owner`select 1 from jobs where workspace_id=${w.workspaceId} and focus_record_id=${record}`;
  const one = await person();
  const refused = await deleting(one, () =>
    w.start(agent.id, { about: one }).catch((error: unknown) => error),
  );
  expect(refused).toMatchObject({ code: 'invalid_input' });
  expect(await about(one)).toHaveLength(0);

  const two = await person();
  const id = await w.start(agent.id, { goal: two });
  await deleting(two, () => w.run(id, [call('act', {}), finish()]));
  expect((await w.callOf(id)).result).toBe('invalid_input');
  expect(await about(two)).toHaveLength(0);
}, 60_000);

it('keeps the chain it is part of when a call is carried on in a later run', async () => {
  const w = await codeWorld(db);
  w.work();
  const agent = await w.codeAgent(act(`${mail('invite')} ${task('after')} return 'both';`));
  const other = await w.agent({}, 'Another');
  const id = await w.start(agent.id);
  await w.owner`update job_inbox set cause=${w.owner.json([other.id])},cause_depth=3
    where job_id=${id}`;
  w.mail.mode = 'lose';
  const first = await w.run(id, [call('act', {}), ask]);
  const step = required((await steps(w, id)).find((action) => action.effect_class === 'send'));
  await w.agents.resolveAction(w.caller, id, step.id, { outcome: 'done' });
  const { lease } = await w.run(id, [finish()]);
  expect(lease.runId).not.toBe(first.lease.runId);
  expect(await w.callOf(id)).toMatchObject({ status: 'done', result: 'both' });
  expect(await w.owner`select cause,cause_depth from job_runs where id=${lease.runId}`).toEqual([
    { cause: [other.id], cause_depth: 3 },
  ]);
}, 60_000);

it('gives a call the wake-up it set, also when its time has passed since', async () => {
  const w = await codeWorld(db);
  const id = await w.start((await w.agent()).id);
  const session = required(await w.claim(id));
  await session.open();
  const saved = await session.save(call('notes_update', { notes: 'One.' }));
  if (saved.ended) throw new Error('the run ended');
  const { actionId } = required(saved.calls[0]);
  const set = (at: Date) =>
    inWorkspace(w.sql, w.workspaceId, async (tx) => {
      await admitJob(tx, session.lease);
      return setWakeup(tx, session.lease, { at, reason: 'later', actionId });
    });
  const made = await set(new Date(Date.now() + 3_600_000));
  await w.owner`update job_wakeups set fired_at=clock_timestamp() where id=${made.id}`;
  expect(await set(new Date(Date.now() - 1000))).toEqual(made);
}, 60_000);

it('reads what a provider answered as it is, whatever its keys', () => {
  const answered = { before: '09:00', resolved: false };
  const step = (request: object) =>
    stepResult({ status: 'done', result: answered, request } as unknown as JobAction);
  expect(step({})).toEqual({ status: 'done', result: answered });
  expect(step({ settled: true })).toEqual({ status: 'done', result: { settled: true } });
});

it('runs the code the guide shows', async () => {
  const w = await codeWorld(db);
  w.work();
  const code = required(/```ts\n([\s\S]+?)\n```/.exec(agentsGuide)?.[1]);
  const agent = await w.codeAgent(code);
  const person = async (first: string, emails?: string) =>
    (
      await createRecord(w.sql, w.caller, 'person', {
        name: { first, last: 'Levi' },
        ...(emails && { emails }),
      })
    ).record.id;
  const [dana, noa] = [await person('Dana', DANA), await person('Noa')];
  const { turns } = await w.run(await w.start(agent.id), [
    call('sendVisitEmail', { patientId: noa, text: 'Hello' }),
    call('sendVisitEmail', { patientId: dana, text: 'How did it go?' }),
    finish(),
  ]);
  expect(result(required(turns[1])).error).toMatchObject({
    code: 'refused',
    message: expect.stringContaining('no email address'),
  });
  expect(w.mail.accepted).toMatchObject([{ to: [DANA], body: 'How did it go?' }]);
}, 60_000);

describe.concurrent('the context function', () => {
  const context = (body: string) => `export async function context(ctx: Ctx) { ${body} }`;

  it('adds its text to the prompt, and is asked once in a run', async () => {
    const w = await codeWorld(db);
    w.work();
    await createRecord(w.sql, w.caller, 'task', { title: 'Water the plants' });
    const agent = await w.codeAgent(
      context(`const tasks = await ctx.query_records('tasks', { object: 'task' });
        return 'Open tasks: ' + tasks.records.length;`),
    );
    const { turns } = await w.run(await w.start(agent.id), [finish()]);
    expect(turns[0]?.context).toMatch(/## Added by your code\nOpen tasks: 1/);
  }, 30_000);

  it('may not write, and its failure leaves a run that says so', async () => {
    const w = await codeWorld(db);
    w.work();
    const agent = await w.codeAgent(context(`${task('sneaky')} return 'done';`));
    const id = await w.start(agent.id);
    const { turns } = await w.run(id, [finish()]);
    expect(turns[0]?.context).toMatch(/Missing in this run.*only reads/);
    expect(await titles(w)).toEqual([]);
    expect(turns[0]?.context).not.toContain('Do not call it again');
  }, 30_000);

  it('runs out of time, and the run goes on without it', async () => {
    const w = await codeWorld(db);
    // Nobody takes the call.
    const agent = await w.codeAgent(context(`return 'late';`));
    const started = Date.now();
    const { turns } = await w.run(await w.start(agent.id), [finish()]);
    expect(Date.now() - started).toBeLessThan(26_000);
    expect(turns[0]?.context).toContain('Missing in this run');
  }, 40_000);
});
