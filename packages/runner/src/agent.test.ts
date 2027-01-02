import { randomUUID } from 'node:crypto';
import {
  type AgentCodeTool,
  type AgentFunctionInvocation,
  type AgentStepRequest,
  type AgentStepResult,
  agentCodeDeclarations,
} from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import { checkAgentCode, executeAgentFunction } from './agent.js';

const text = { type: 'string' };
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const TOOLS: AgentCodeTool[] = [
  { name: 'get_context', effect: 'read', inputSchema: object({ record: text }) },
  {
    name: 'email_send',
    effect: 'send',
    inputSchema: object({ to: { type: 'array', items: text }, subject: text, text }),
  },
  { name: 'wakeup_set', effect: 'write', inputSchema: object({ at: text, reason: text }) },
  {
    name: 'history_read',
    effect: 'read',
    inputSchema: object({ limit: { type: 'integer' }, data: { type: 'boolean' } }, []),
  },
];
const types = agentCodeDeclarations(TOOLS);
const check = (code: string) => checkAgentCode(code, types, AbortSignal.timeout(20_000));

const LETTER = `
export const tools = {
  sendLetter: tool({
    description: 'Send the letter.',
    input: {
      type: 'object',
      properties: { patientId: { type: 'string' }, kind: { type: 'string', enum: ['a', 'b'] }, tries: { type: 'integer' } },
      required: ['patientId', 'kind'],
      additionalProperties: false,
    },
    async run(input, ctx) {
      const kind: 'a' | 'b' = input.kind;
      const tries: number | undefined = input.tries;
      const patient = await ctx.get_context('patient', { record: input.patientId });
      const email = patient.record.fields.email;
      if (!email) refuse('This patient has no email address.');
      const sent = await ctx.email_send('letter', { to: [email.value], subject: kind, text: String(tries) });
      return { sent, at: ctx.now, clock: new Date().toISOString(), random: Math.random(), id: crypto.randomUUID() };
    },
  }),
};
export const routines = {
  async confirm(event: RoutineEvent, ctx: Ctx) {
    if (!event.wakeup) return { wait: { at: ctx.now, reason: 'again' } };
    return { outcome: 'confirmed' };
  },
};
export async function context(ctx: Ctx) { return 'about ' + ctx.assignment.about; }
`;

async function call(
  code: string,
  target: AgentFunctionInvocation['call'],
  answer: (
    request: AgentStepRequest,
  ) => AgentStepResult | Response | Promise<AgentStepResult | Response>,
  {
    state = () => new Response('{}'),
    signal = AbortSignal.timeout(20_000),
    now = '2026-12-30T10:00:00.000Z',
  } = {},
) {
  const checked = await check(code);
  expect(checked.problems).toEqual([]);
  if (!checked.artifact) throw new Error('expected an artifact');
  const invocation: AgentFunctionInvocation = {
    kind: 'agent_function',
    protocolVersion: 1,
    releaseDigest: 'a'.repeat(64),
    apiOrigin: 'https://retainer.invalid',
    deadline: new Date(Date.now() + 20_000).toISOString(),
    runId: randomUUID(),
    actionId: randomUUID(),
    token: 'secret-token',
    artifact: checked.artifact,
    call: target,
    inputs: {
      now,
      timeZone: 'UTC',
      seed: 'seed',
      assignment: { id: randomUUID(), goal: 'Send it', about: null, notes: '' },
    },
    tools: TOOLS.map((tool) => tool.name),
  };
  return executeAgentFunction(invocation, signal, (async (url: URL, init: RequestInit) => {
    expect(init.headers).toMatchObject({ authorization: 'Bearer secret-token' });
    if (url.pathname.endsWith('/state')) return state();
    const result = await answer(JSON.parse(init.body as string) as AgentStepRequest);
    return result instanceof Response ? result : Response.json(result);
  }) as typeof fetch);
}
const patient = { record: { fields: { email: { value: 'dana@example.com' } } } };
const answers = (request: AgentStepRequest): AgentStepResult => ({
  status: 'done',
  result: request.tool === 'get_context' ? patient : { sent: true },
});

describe('the check', () => {
  it('reads what the file exports', async () => {
    const checked = await check(LETTER);
    expect(checked.problems).toEqual([]);
    expect(checked.manifest).toMatchObject({
      tools: [{ name: 'sendLetter', description: 'Send the letter.' }],
      routines: ['confirm'],
      context: true,
    });
  }, 30_000);

  it.each([
    ['a wrong input', LETTER.replace('to: [email.value]', 'to: 5'), 'TS2322'],
    ['an unknown tool', LETTER.replace('ctx.email_send', 'ctx.email_sent'), 'TS2551'],
    ['no exports', 'export const other = 1;', 'invalid_exports'],
    ['an import', "import fs from 'node:fs'; export const routines = { a() {} };", 'TS2591'],
    [
      'code that throws as it loads',
      "throw new Error('no'); export const routines = {};",
      'load_failed',
    ],
  ])(
    'refuses %s',
    async (_name, code, expected) => {
      const checked = await check(code);
      expect(checked.artifact).toBeUndefined();
      expect(checked.problems.map((problem) => problem.code)).toContain(expected);
    },
    30_000,
  );

  it('says where a type error is', async () => {
    const { problems } = await check(
      `export const routines = {\n  a(): number { return 'x'; },\n};`,
    );
    expect(problems[0]).toMatchObject({ line: 2 });
  }, 30_000);
});

describe('a call', () => {
  const target = {
    kind: 'tool' as const,
    name: 'sendLetter',
    input: { patientId: 'p', kind: 'a' },
  };

  it('makes its steps in order and gives every attempt the same clock and random values', async () => {
    const asked: string[] = [];
    const run = () =>
      call(LETTER, target, (request) => {
        asked.push(request.step);
        return answers(request);
      });
    const first = await run();
    expect(first).toMatchObject({
      status: 'succeeded',
      output: { ok: true, result: { sent: { sent: true }, clock: '2026-12-30T10:00:00.000Z' } },
    });
    expect(asked).toEqual(['patient', 'letter']);
    expect(await run()).toEqual(first);
  }, 40_000);

  it('formats the date of the call when a formatter is given none', async () => {
    const result = await call(
      `export const routines = { a(event: RoutineEvent, ctx: Ctx) {
        const day = new Intl.DateTimeFormat('en-US', { timeZone: ctx.timeZone });
        const { format } = day;
        return { outcome: [
          format(), day.format(undefined), format(new Date(0)), format(0),
          day.formatToParts().map((part) => part.value).join(''),
          day.formatToParts(0).map((part) => part.value).join(''),
          new Date().toLocaleDateString('en-US', { timeZone: 'UTC' }),
          String(day.format === day.format),
        ].join(' ') };
      } };`,
      { kind: 'routine', name: 'a', input: {} },
      answers,
      { now: '2001-02-03T12:00:00.000Z' },
    );
    expect(result).toMatchObject({
      output: {
        ok: true,
        result: { outcome: '2/3/2001 2/3/2001 1/1/1970 1/1/1970 2/3/2001 1/1/1970 2/3/2001 true' },
      },
    });
  }, 40_000);

  it('knows what get_context returns for the workspace and for a person', async () => {
    const reads = (record: string, rest: string) =>
      check(`export const routines = { async a(event: RoutineEvent, ctx: Ctx) {
        const found = await ctx.get_context('one', { record: ${record} });
        return { outcome: String(${rest}) };
      } };`);
    expect((await reads(`'workspace'`, 'found.facts.length + found.profile')).problems).toEqual([]);
    expect((await reads(`'me'`, 'found.record.fields')).problems).not.toEqual([]);
    expect((await reads('ctx.assignment.goal', 'found.record.fields.email')).problems).toEqual([]);
  }, 40_000);

  it('types history as text, or as fields only when the code says so', async () => {
    const reads = (input: string, rest: string, before = '') =>
      check(`export const routines = { async a(event: RoutineEvent, ctx: Ctx) {
        ${before}
        const { items } = await ctx.history_read('past', ${input});
        return { outcome: String(items.map((x) => ${rest})) };
      } };`);
    const asText = 'x.text.trim()';
    const asFields = `x.kind === 'action' ? x.status : x.kind === 'event' ? x.number : x.from`;
    const [plain, fields, mixed, stored, dynamic] = await Promise.all([
      reads('{ limit: 5 }', asText),
      reads('{ data: true }', asFields),
      reads('{ data: true }', asText),
      // An action has no text, so a flag the check cannot read must not pass as the text form.
      reads('options', asText, 'const options = { data: true };'),
      reads('{ data: !!event.wakeup }', asText),
    ]);
    expect([plain.problems, fields.problems]).toEqual([[], []]);
    for (const { problems } of [mixed, stored, dynamic]) expect(problems).not.toEqual([]);
  }, 40_000);

  it('asks again while a step is pending and after the server failed', async () => {
    let asked = 0;
    const result = await call(LETTER, target, (request) => {
      asked++;
      if (asked === 1) return { status: 'pending' };
      if (asked === 2) return new Response('', { status: 503 });
      return answers(request);
    });
    expect(result).toMatchObject({ status: 'succeeded', output: { ok: true } });
    expect(asked).toBe(4);
  }, 40_000);

  it('returns a refusal, and a step error the code can catch', async () => {
    expect(
      await call(LETTER, target, () => ({ status: 'done', result: { record: { fields: {} } } })),
    ).toMatchObject({ output: { ok: false, code: 'refused', message: /no email/ } });
    const caught = await call(
      `export const routines = { async a(event: RoutineEvent, ctx: Ctx) {
        try { await ctx.email_send('one', { to: [], subject: '', text: '' }); }
        catch (error) { return { outcome: (error as { code: string }).code }; }
      } };`,
      { kind: 'routine', name: 'a', input: { trigger: 't', at: '' } },
      () => ({ status: 'failed', code: 'send_gap', message: 'wait' }),
    );
    expect(caught).toMatchObject({ output: { ok: true, result: { outcome: 'send_gap' } } });
  }, 40_000);

  it('says what the code threw, without a code of its own', async () => {
    expect(
      await call(
        `export const routines = { a() { throw new Error('the calendar is closed'); } };`,
        { kind: 'routine', name: 'a', input: {} },
        answers,
      ),
    ).toMatchObject({
      output: { ok: false, code: 'function_failed', message: 'the calendar is closed' },
    });
  }, 40_000);

  it('ends the sandbox when the server fences a step or says the call may not go on', async () => {
    const fenced = () => Response.json({ error: { code: 'stale_lease' } }, { status: 409 });
    expect(await call(LETTER, target, fenced)).toEqual({
      status: 'failed',
      code: 'function_fenced',
    });
    const endless = `export const routines = { async a() { for (;;) {} } };`;
    expect(
      await call(endless, { kind: 'routine', name: 'a', input: {} }, answers, { state: fenced }),
    ).toEqual({ status: 'failed', code: 'function_fenced' });
  }, 40_000);

  it('refuses text the database cannot store, and not its spelling', async () => {
    const say = (text: string) =>
      call(
        `export const routines = { async a(): Promise<{ outcome: string }> { return { outcome: ${text} }; } };`,
        { kind: 'routine', name: 'a', input: {} },
        answers,
      );
    expect(await say(String.raw`'a\0b'`)).toMatchObject({
      output: { ok: false, code: 'invalid_text' },
    });
    expect(await say(`'Thanks 😀'.slice(0, 8)`)).toMatchObject({
      output: { ok: false, code: 'invalid_text' },
    });
    for (const fine of [String.raw`'a\\u0000b'`, String.raw`'\\ud83d'`, `'Thanks 😀'`])
      expect(await say(fine)).toMatchObject({ output: { ok: true } });
  }, 40_000);

  it.each([
    ['half an emoji', `ctx.get_context('two', { record: '😀'.slice(0, 1) })`, 'invalid_text'],
    ['a step without a name', `ctx.get_context('', { record: 'a' })`, 'invalid_step'],
    ['too much output', `ctx.get_context('two', { record: 'x'.repeat(9_000_000) })`, null],
  ])(
    'waits for the step under way when it ends the call for %s',
    async (_name, second, code) => {
      let saved = false;
      const found = await call(
        `export const routines = { async a(_: RoutineEvent, ctx: Ctx) {
          await Promise.all([ctx.get_context('one', { record: 'a' }), ${second}]);
          return { outcome: '' };
        } };`,
        { kind: 'routine', name: 'a', input: {} },
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 500));
          saved = true;
          return { status: 'done', result: {} };
        },
      );
      expect(found).toMatchObject({ output: { ok: false, ...(code && { code }) } });
      expect(saved).toBe(true);
    },
    40_000,
  );

  it('shows the author a long error of a file that does not load', async () => {
    const { problems } = await check(
      `throw new Error('x'.repeat(3000)); export const routines = { async a() { return { outcome: '' }; } };`,
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ code: 'load_failed' });
    expect(problems[0]?.message.length).toBeLessThanOrEqual(2000);
  }, 40_000);

  it('fails a step that is too large, which the code can catch', async () => {
    const asked: string[] = [];
    const found = await call(
      `export const routines = { async a(_: RoutineEvent, ctx: Ctx) {
        try { await ctx.get_context('big', { record: 'x'.repeat(1_200_000) }); }
        catch (error) { return { outcome: (error as { code: string }).code }; }
        return { outcome: 'sent' };
      } };`,
      { kind: 'routine', name: 'a', input: {} },
      (request) => {
        asked.push(request.step);
        return { status: 'done', result: {} };
      },
    );
    expect(found).toMatchObject({ output: { ok: true, result: { outcome: 'input_too_large' } } });
    expect(asked).toEqual([]);
  }, 40_000);

  it('refuses a result that is too large', async () => {
    expect(
      await call(
        `export const routines = { async a(): Promise<{ outcome: string }> { return { outcome: 'x'.repeat(70000) }; } };`,
        { kind: 'routine', name: 'a', input: {} },
        answers,
      ),
    ).toMatchObject({ output: { ok: false, code: 'result_too_large' } });
  }, 40_000);
});
