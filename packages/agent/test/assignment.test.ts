import type {
  AgentRunLoad,
  AgentRunResult,
  AgentRunSaved,
  AgentRunSettlement,
  AgentRunStep,
} from '@retainer/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentApp } from '../src/app.js';
import { type AssignmentApi, RunLostError, runAssignment } from '../src/assignment.js';
import { setLogSink } from '../src/logger.js';
import { FakeAnthropic } from './fake-anthropic.js';

let anthropic: FakeAnthropic;

beforeAll(async () => {
  setLogSink(() => {});
  anthropic = await new FakeAnthropic().start();
  process.env.ANTHROPIC_BASE_URL = anthropic.url;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-key';
});
afterAll(async () => {
  await anthropic?.stop();
});
beforeEach(() => anthropic.reset());

const DONE: AgentRunSettlement = { state: 'done', retrying: false };
const ENDINGS = new Set(['wait', 'ask', 'finish']);
const tool = (name: string) => ({
  name,
  description: `${name}.`,
  inputSchema: { type: 'object', properties: {}, additionalProperties: true },
});

/** The server's side of a run, scripted: it records the order of every call. */
function fakeServer(
  options: {
    events?: Record<number, string>;
    ended?: AgentRunSettlement;
    onSave?: (step: AgentRunStep) => AgentRunSaved | undefined;
    onCarry?: (tool: string) => AgentRunResult | undefined;
    typing?: true;
  } = {},
) {
  const log: string[] = [];
  const steps: AgentRunStep[] = [];
  const actions = new Map<string, string>();
  let seq = 4;
  const load: AgentRunLoad = {
    model: 'anthropic/claude-sonnet-5-6',
    system: 'You are the follow-up agent.',
    context: 'Goal: ask Dana how the visit went.',
    tools: ['email_send', 'get_record', 'wait', 'finish'].map(tool),
    seq: String(seq),
    nextNumber: 1,
    deadline: new Date(Date.now() + 60_000).toISOString(),
    ...(options.typing && { typing: true }),
  };
  const api: AssignmentApi = {
    async load() {
      log.push('load');
      return options.ended ? { ended: options.ended } : load;
    },
    async save(step) {
      log.push(`save ${step.number}`);
      steps.push(step);
      const scripted = options.onSave?.(step);
      if (scripted) return scripted;
      if (!step.calls.length) return { ended: { state: 'failed', retrying: false } };
      return {
        calls: step.calls.map((call, index) => {
          const actionId = `action-${step.number}-${index}`;
          actions.set(actionId, call.tool);
          return { actionId, tool: call.tool, id: call.id ?? null };
        }),
      };
    },
    async carry(actionId) {
      const name = actions.get(actionId) ?? '?';
      log.push(`carry ${name}`);
      const scripted = options.onCarry?.(name);
      if (scripted) return scripted;
      if (ENDINGS.has(name)) return { output: { ended: true }, ended: DONE };
      return { output: { ok: name } };
    },
    async next(after) {
      log.push(`next ${after}`);
      const events = options.events?.[steps.length] ?? null;
      if (events) seq++;
      return { events, seq: String(seq) };
    },
    async fail(code) {
      log.push(`fail ${code}`);
      return { state: 'failed', retrying: false };
    },
  };
  return { api, log, steps };
}

const use = (id: string, name: string, input: unknown = {}) => ({
  type: 'tool_use' as const,
  id,
  name,
  input,
});
const answer = (...blocks: ReturnType<typeof use>[]) => ({
  blocks,
  stopReason: 'tool_use',
  usage: {
    input_tokens: 120,
    output_tokens: 30,
    cache_read_input_tokens: 400,
    cache_creation_input_tokens: 30,
    cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 },
  },
});
const lastUserText = (index: number) =>
  JSON.stringify(
    (
      (anthropic.requests[index]?.body.messages ?? []) as { role: string; content: unknown }[]
    ).filter((m) => m.role === 'user'),
  );

describe('one run of an assignment', () => {
  it.each(['end_turn', 'max_tokens', 'timeout'])(
    'charges the summary and reloads after %s',
    async (stopReason) => {
      const server = fakeServer({
        onSave: (step) => (step.summary !== undefined ? { calls: [] } : undefined),
      });
      const load = server.api.load;
      server.api.load = async () => {
        const base = await load();
        if (base.ended || base.pending) return base;
        if (server.steps.length)
          return {
            ...base,
            nextNumber: 2,
            context: server.steps[0]?.summary?.text ?? 'Missing older messages. Use history_read.',
          };
        return {
          ...base,
          ...(stopReason === 'timeout' && {
            deadline: new Date(Date.now() + 15_250).toISOString(),
          }),
          compact: {
            input: 'Use a blue label every time.',
            cursor: { count: 1, digest: 'd'.repeat(64), through: new Date().toISOString() },
          },
        };
      };
      anthropic.enqueue(
        {
          blocks: [{ type: 'text', text: 'Keep blue labels.' }],
          stopReason,
          ...(stopReason === 'timeout' && { delayMs: 800 }),
        },
        answer(use('done', 'finish')),
      );
      expect(await runAssignment({ api: server.api })).toEqual(DONE);
      const first = server.steps[0];
      expect(first?.summary?.text ?? null).toBe(
        stopReason === 'end_turn' ? 'Keep blue labels.' : null,
      );
      if (stopReason === 'timeout')
        expect(first?.usage?.inputTokens).toBe(
          Math.ceil('Use a blue label every time.'.length / 4),
        );
      else expect(first?.usage?.outputTokens).toBeGreaterThan(0);
      expect(lastUserText(1)).toContain(
        stopReason === 'end_turn' ? 'Keep blue labels.' : 'history_read',
      );
      expect(server.steps[1]?.number).toBe(2);
    },
  );

  it('keeps a saved extension named web_search on the ordinary action log', async () => {
    const { api, log } = fakeServer();
    const load = api.load;
    api.load = async () => {
      const current = await load();
      if ('tools' in current) current.tools.push(tool('web_search'));
      return current;
    };
    anthropic.enqueue(answer(use('t1', 'web_search')), answer(use('t2', 'finish')));
    expect(await runAssignment({ api })).toEqual(DONE);
    expect(log).toContain('carry web_search');
  });

  it('asks again while a function or the load is still at work, and shows the model its result', async () => {
    const waits = { load: 1, carry: 2, next: 1 };
    const { api, log } = fakeServer();
    const { load, carry, next } = api;
    api.load = async () => (waits.load-- > 0 ? { pending: true } : load());
    api.carry = async (id) => (waits.carry-- > 0 ? { pending: true, output: null } : carry(id));
    api.next = async (after) => (waits.next-- > 0 ? { pending: true } : next(after));
    anthropic.enqueue(answer(use('t1', 'get_record')), answer(use('t2', 'finish')));
    expect(await runAssignment({ api })).toEqual(DONE);
    expect(waits).toEqual({ load: -1, carry: -2, next: -1 });
    expect(log.filter((line) => line === 'carry get_record')).toHaveLength(1);
    expect(JSON.stringify(anthropic.requests[1])).toContain('get_record');
  });

  it('shows typing only to a person in a chat, and goes on when that fails', async () => {
    for (const asked of [true, false]) {
      const { api } = fakeServer(asked ? { typing: true } : {});
      const typing = vi.fn(async () => {
        throw new Error('Twilio is away');
      });
      api.typing = typing;
      anthropic.enqueue(answer(use('t1', 'finish')));
      expect(await runAssignment({ api })).toEqual(DONE);
      expect(typing).toHaveBeenCalledTimes(asked ? 1 : 0);
    }
  });

  it.each(['http_503', 'stale_lease'])(
    'keeps the run only after a transient heartbeat failure (%s)',
    async (code) => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const { api } = fakeServer();
      const load = api.load;
      const beat = vi
        .fn()
        .mockRejectedValueOnce(new RunLostError(code))
        .mockResolvedValue(undefined);
      api.heartbeat = beat;
      api.load = async () => {
        await vi.advanceTimersByTimeAsync(60_000);
        return load();
      };
      try {
        anthropic.enqueue(answer(use('t1', 'finish')));
        const ended = await runAssignment({ api });
        if (code === 'http_503') {
          expect(beat).toHaveBeenCalledTimes(2);
          expect(ended).toEqual(DONE);
        } else {
          expect(beat).toHaveBeenCalledTimes(1);
          expect(anthropic.requests).toHaveLength(0);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['stop', 'events', 'continue'])(
    'rechecks the budget after a provider-only answer (%s)',
    async (mode) => {
      const { api, steps } = fakeServer({
        onSave: (step) => (step.web?.length ? { calls: [] } : undefined),
      });
      api.next = vi.fn(async () =>
        mode === 'stop'
          ? { ended: DONE }
          : { events: mode === 'events' ? 'Check the second website too' : null, seq: '7' },
      );
      const load = api.load;
      api.load = async () => {
        const current = await load();
        if ('tools' in current) current.tools.push({ ...tool('web_search'), hostedWeb: true });
        return current;
      };
      anthropic.enqueue(
        {
          blocks: [
            {
              type: 'server_tool_use',
              id: 'srvtoolu_1',
              name: 'web_search',
              input: { query: 'Acme' },
            },
            { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [] },
            { type: 'text', text: 'Nothing here.' },
          ],
          stopReason: 'end_turn',
        },
        answer(use('t2', 'finish')),
      );
      expect(await runAssignment({ api })).toEqual(DONE);
      expect(api.next).toHaveBeenCalledWith('4');
      if (mode === 'stop') {
        expect(anthropic.requests).toHaveLength(1);
        return;
      }
      expect(JSON.stringify(anthropic.requests[1]?.body.messages)).toContain(
        mode === 'events' ? 'Check the second website too' : 'Continue the assignment.',
      );
      expect(anthropic.requests[1]?.body.messages.at(-1)).toMatchObject({ role: 'user' });
      expect(steps.map((step) => step.calls.map((call) => call.tool))).toEqual([[], ['finish']]);
      expect(steps.map((step) => step.number)).toEqual([1, 2]);
      expect(JSON.stringify(anthropic.requests[1]?.body.messages)).toContain(
        'web_search_tool_result',
      );
    },
  );

  it.each(['pause_turn', 'tool_use'])(
    'interrupts a pending web turn for the last budgeted answer after %s',
    async (stopReason) => {
      const { api, steps } = fakeServer({
        onSave: (step) => (!step.calls.length ? { calls: [] } : undefined),
      });
      const load = api.load;
      api.load = async () => {
        const current = await load();
        if ('tools' in current) current.tools.push({ ...tool('web_search'), hostedWeb: true });
        return current;
      };
      api.next = vi.fn(async () => ({
        seq: '10',
        handover: true as const,
        events: 'The model budget is spent. This is your only remaining answer.',
      }));
      anthropic.enqueue(
        {
          blocks: [
            {
              type: 'server_tool_use',
              id: 'srvtoolu_1',
              name: 'web_search',
              input: { query: 'Acme' },
            },
            ...(stopReason === 'tool_use' ? [use('t1', 'get_record')] : []),
          ],
          stopReason,
          usage: { server_tool_use: { web_search_requests: 0 } },
        },
        answer(use('final', 'finish')),
      );
      expect(await runAssignment({ api })).toEqual(DONE);
      const messages = anthropic.requests[1]?.body.messages;
      expect(JSON.stringify(messages)).not.toContain('server_tool_use');
      expect(JSON.stringify(messages)).toContain('only remaining answer');
      expect(messages?.at(-1)?.role).toBe('user');
      expect(steps[1]?.seq).toBe('10');
      expect(anthropic.requests).toHaveLength(2);
    },
  );

  it.each(['pause_turn', 'tool_use'])(
    'resumes a delayed web result after %s without injecting new events',
    async (stopReason) => {
      const { api, steps } = fakeServer({
        onSave: (step) => (!step.calls.length ? { calls: [] } : undefined),
      });
      const load = api.load;
      api.load = async () => {
        const current = await load();
        if ('tools' in current) current.tools.push({ ...tool('web_search'), hostedWeb: true });
        return current;
      };
      api.next = vi.fn(async () => ({ seq: '10', events: 'A delivery arrived during research.' }));
      anthropic.enqueue(
        {
          blocks: [
            {
              type: 'server_tool_use',
              id: 'srvtoolu_1',
              name: 'web_search',
              input: { query: 'Acme' },
            },
            ...(stopReason === 'tool_use' ? [use('t1', 'get_record')] : []),
          ],
          stopReason,
          usage: { server_tool_use: { web_search_requests: 0 } },
        },
        {
          blocks: [
            {
              type: 'web_search_tool_result',
              tool_use_id: 'srvtoolu_1',
              content: [
                {
                  type: 'web_search_result',
                  url: 'https://example.org/',
                  title: 'The delayed answer',
                  encrypted_content: 'opaque',
                  page_age: null,
                },
              ],
            },
            { type: 'text', text: 'I found it.' },
          ],
          stopReason: 'end_turn',
          usage: { server_tool_use: { web_search_requests: 1 } },
        },
        answer(use('t3', 'finish')),
      );
      const outcome = await runAssignment({ api });
      const resumed = anthropic.requests[1]?.body.messages;
      expect(JSON.stringify(resumed)).toContain('server_tool_use');
      expect(JSON.stringify(resumed)).not.toContain('A delivery arrived');
      expect(resumed?.at(-1)?.role).toEqual(stopReason === 'pause_turn' ? 'assistant' : 'user');
      expect(steps[0]?.web).toBeUndefined();
      expect(steps[0]?.webPending).toBe(true);
      expect(steps[0]?.message).toContain('Acme');
      expect(steps[1]?.webPending).toBeUndefined();
      expect(steps[1]?.web).toHaveLength(1);
      expect(steps[1]?.web?.[0]?.input).toMatchObject({ query: 'Acme' });
      expect(JSON.stringify(steps[1]?.web)).toContain('The delayed answer');
      expect(steps[1]?.usage?.webSearches).toBe(1);
      expect(JSON.stringify(anthropic.requests[2]?.body.messages)).toContain('A delivery arrived');
      expect(outcome).toEqual(DONE);
    },
  );

  it('keeps provider reads on the next request and out of local dispatch', async () => {
    const { api, steps } = fakeServer();
    const load = api.load;
    api.load = async () => {
      const run = await load();
      if ('tools' in run)
        run.tools.push(
          { ...tool('web_search'), hostedWeb: true },
          { ...tool('web_fetch'), hostedWeb: true },
        );
      return run;
    };
    anthropic.enqueue(
      {
        blocks: [
          {
            type: 'server_tool_use',
            id: 'srvtoolu_1',
            name: 'web_search',
            input: { query: 'acme' },
          },
          {
            type: 'web_search_tool_result',
            tool_use_id: 'srvtoolu_1',
            content: [
              {
                type: 'web_search_result',
                url: 'https://example.org/',
                title: 'Acme',
                encrypted_content: 'opaque',
                page_age: null,
              },
            ],
          },
          {
            type: 'server_tool_use',
            id: 'srvtoolu_2',
            name: 'web_fetch',
            input: { url: 'https://example.org/' },
          },
          {
            type: 'web_fetch_tool_result',
            tool_use_id: 'srvtoolu_2',
            content: {
              type: 'web_fetch_result',
              url: 'https://example.org/',
              retrieved_at: '2026-12-31T00:00:00Z',
              content: {
                type: 'document',
                title: 'About',
                source: { type: 'text', media_type: 'text/plain', data: 'Founded in Portland' },
              },
            },
          },
          ...Array.from({ length: 21 }, (_, index) => [
            {
              type: 'server_tool_use',
              id: `srvtoolu_denied${index}`,
              name: 'web_search',
              input: { query: 'denied' },
            },
            {
              type: 'web_search_tool_result',
              tool_use_id: `srvtoolu_denied${index}`,
              content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' },
            },
          ]).flat(),
          use('t1', 'get_record'),
        ],
        stopReason: 'tool_use',
        usage: { server_tool_use: { web_search_requests: 2 } },
      },
      answer(use('t2', 'finish')),
    );
    expect(await runAssignment({ api })).toEqual(DONE);
    expect(steps[0]?.calls.map((call) => call.tool)).toEqual(['get_record']);
    expect(steps[0]?.usage?.webSearches).toBe(2);
    expect(steps[0]?.web).toHaveLength(2);
    expect(JSON.stringify(steps[0]?.web)).toContain('acme');
    expect(JSON.stringify(steps[0]?.web)).toContain('Founded in Portland');
    expect(JSON.stringify(anthropic.requests[1]?.body.messages)).toContain('web_fetch_tool_result');
    expect(JSON.stringify(anthropic.requests[1]?.body.messages)).toContain(
      'web_search_tool_result',
    );
  });

  it('saves each answer before its calls, carries them in order, and stops on the ending', async () => {
    const server = fakeServer();
    anthropic.enqueue(
      answer(use('t1', 'get_record', { id: 'r1' }), use('t2', 'email_send', { body: 'Hi' })),
      answer(use('t3', 'finish', { outcome: 'Asked.' })),
    );

    expect(await runAssignment({ api: server.api })).toEqual(DONE);
    expect(server.log).toEqual([
      'load',
      'save 1',
      'carry get_record',
      'carry email_send',
      'next 4',
      'save 2',
      'carry finish',
    ]);
    expect(anthropic.requests).toHaveLength(2);
    expect(server.steps[0]).toMatchObject({
      number: 1,
      seq: '4',
      calls: [
        { id: 't1', tool: 'get_record', input: { id: 'r1' } },
        { id: 't2', tool: 'email_send', input: { body: 'Hi' } },
      ],
      // Plain input apart from what the cache served.
      usage: {
        model: 'anthropic/claude-sonnet-5-6',
        inputTokens: 120,
        outputTokens: 30,
        cacheReadTokens: 400,
        cacheWriteTokens: 30,
        cacheWrite1hTokens: 20,
      },
    });

    // The prompt: the cached system part, the context, and the server's results for the calls.
    const first = anthropic.requests[0]?.body as { system: unknown; tools: { name: string }[] };
    expect(JSON.stringify(first.system)).toContain('You are the follow-up agent.');
    expect(JSON.stringify(first.system)).toContain('cache_control');
    expect(first.tools.map((t) => t.name)).toEqual(['email_send', 'get_record', 'wait', 'finish']);
    expect(lastUserText(0)).toContain('Goal: ask Dana how the visit went.');
    expect(lastUserText(1)).toContain('get_record');
    expect(lastUserText(1)).toContain('email_send');
  });

  it('shows the model the server’s result even for input Mastra would refuse', async () => {
    const server = fakeServer();
    // `strict` wants `to`, and the server has carried the call out by its own check.
    const original = server.api.load;
    server.api.load = async () => {
      const load = await original();
      if (load.ended) return load;
      return {
        ...load,
        tools: [
          {
            name: 'email_send',
            description: 'Send.',
            inputSchema: {
              type: 'object',
              properties: { to: { type: 'string' } },
              required: ['to'],
              additionalProperties: false,
            },
          },
          tool('finish'),
        ],
      };
    };
    anthropic.enqueue(
      answer(use('t1', 'email_send', { recipient: 'dana@example.com' })),
      answer(use('t2', 'finish', { outcome: 'Done.' })),
    );
    expect(await runAssignment({ api: server.api })).toEqual(DONE);
    expect(lastUserText(1)).toContain('ok');
    expect(lastUserText(1)).not.toContain('validation failed');
  });

  it('shows the next step what arrived in between, and saves the new cursor', async () => {
    const server = fakeServer({ events: { 1: 'Dana replied: it went well.' } });
    anthropic.enqueue(
      answer(use('t1', 'email_send')),
      answer(use('t2', 'finish', { outcome: 'Done.' })),
    );

    expect(await runAssignment({ api: server.api })).toEqual(DONE);
    expect(lastUserText(1)).toContain('Dana replied: it went well.');
    expect(server.steps.map((step) => step.seq)).toEqual(['4', '5']);
  });

  it('asks the model nothing when the run has ended at load', async () => {
    const server = fakeServer({ ended: { state: 'stopped', retrying: false } });
    expect(await runAssignment({ api: server.api })).toEqual({ state: 'stopped', retrying: false });
    expect(anthropic.requests).toHaveLength(0);
    expect(server.log).toEqual(['load']);
  });

  it('carries nothing out when the save ends the run', async () => {
    const server = fakeServer({ onSave: () => ({ ended: { state: 'stopped', retrying: false } }) });
    anthropic.enqueue(answer(use('t1', 'email_send')));
    expect(await runAssignment({ api: server.api })).toEqual({ state: 'stopped', retrying: false });
    expect(server.log).toEqual(['load', 'save 1']);
    expect(anthropic.requests).toHaveLength(1);
  });

  it('carries out nothing after a call that ended the run', async () => {
    const server = fakeServer({
      onCarry: (name) =>
        name === 'get_record'
          ? { output: null, ended: { state: 'stopped', retrying: false } }
          : undefined,
    });
    anthropic.enqueue(answer(use('t1', 'get_record'), use('t2', 'email_send')));
    expect(await runAssignment({ api: server.api })).toEqual({ state: 'stopped', retrying: false });
    expect(server.log).toEqual(['load', 'save 1', 'carry get_record']);
  });

  it('saves an answer with no call, which the server ends', async () => {
    const server = fakeServer();
    anthropic.enqueue({ blocks: [{ type: 'text', text: 'All good.' }], stopReason: 'end_turn' });
    expect(await runAssignment({ api: server.api })).toEqual({ state: 'failed', retrying: false });
    expect(server.steps[0]).toMatchObject({ number: 1, message: 'All good.', calls: [] });
    expect(server.log).toEqual(['load', 'save 1']);
  });

  it('stops without a word when the server no longer knows the run', async () => {
    const server = fakeServer({
      onSave: () => {
        throw new RunLostError('stale_lease');
      },
    });
    anthropic.enqueue(answer(use('t1', 'email_send')), answer(use('t2', 'finish')));
    expect(await runAssignment({ api: server.api })).toBeUndefined();
    expect(server.log).toEqual(['load', 'save 1']);
    expect(anthropic.requests).toHaveLength(1);
  });

  it('reports a model that cannot be reached', async () => {
    const server = fakeServer();
    anthropic.enqueue({ error: { status: 400, type: 'invalid_request_error', message: 'no' } });
    expect(await runAssignment({ api: server.api })).toEqual({ state: 'failed', retrying: false });
    expect(server.log).toEqual(['load', 'fail model_unavailable']);
  });
});

describe('the run route', () => {
  const SECRET = 'r'.repeat(32);
  const requests: { url: string; authorization: string | null }[] = [];
  const app = createAgentApp({
    apiOrigin: 'http://retainer.test',
    runtimeSecret: SECRET,
    mastraUrl: 'postgres://unused',
    // The server answers that the run has ended, so the model is never asked.
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(input),
        authorization: new Headers(init?.headers).get('authorization'),
      });
      return Response.json({ ended: { state: 'done', retrying: false } });
    }) as typeof fetch,
  });
  const post = (authorization: string, body: unknown) =>
    app.request('/assignments/run', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('takes a run only with the runtime credential', async () => {
    expect((await post('Bearer wrong', { runToken: 'run-token' })).status).toBe(401);
    expect((await post(`Bearer ${SECRET}`, {})).status).toBe(400);
    expect(requests).toEqual([]);
  });

  it('answers at once and drives the run with the run credential, not its own', async () => {
    expect((await post(`Bearer ${SECRET}`, { runToken: 'run-token' })).status).toBe(202);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toEqual({
      url: 'http://retainer.test/v1/assignments/runtime/load',
      authorization: 'Bearer run-token',
    });
  });
});
