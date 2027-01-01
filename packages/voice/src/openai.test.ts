import type { EventEmitter } from 'node:events';
import type { CustomerSession } from '@retainer/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { connectOpenAI } from './openai.js';

type Sent = { type: string } & Record<string, unknown>;
const sockets = vi.hoisted(() => [] as (EventEmitter & { sent: Sent[]; close: () => void })[]);

vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  class Socket extends EventEmitter {
    static OPEN = 1;
    readyState = Socket.OPEN;
    sent: Sent[] = [];
    constructor() {
      super();
      sockets.push(this);
    }
    send(value: string) {
      this.sent.push(JSON.parse(value) as Sent);
    }
    close() {
      this.readyState = 3;
      this.emit('close');
    }
  }
  return { WebSocket: Socket };
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const parameters: CustomerSession['tools'][number]['parameters'] = {
  type: 'object',
  properties: {},
  required: [],
  additionalProperties: false,
};

function fixture(started = true, backendInstructions?: string) {
  const session: CustomerSession = {
    instructions: 'Answer customer questions.',
    ...(backendInstructions && { backendInstructions }),
    opening: { greeting: 'Hello.' },
    tools: [
      { name: 'book', description: 'Book a visit', effect: 'write', parameters },
      { name: 'note', description: 'Take a message', effect: 'write', message: true, parameters },
      { name: 'hang_up', description: 'End', effect: 'none', end: true, parameters },
    ],
    limits: { deadline: new Date().toISOString(), silenceSeconds: 60, replyLength: 1500, steps: 8 },
    model: { provider: 'openai', model: 'voice-fixture', voice: 'gleam' },
    recording: false,
  };
  const emit = vi.fn();
  const model = connectOpenAI('unused-fixture-key', session, emit);
  const socket = sockets.pop();
  if (!socket) throw new Error('Missing socket fixture');
  const receive = (event: object) => socket.emit('message', Buffer.from(JSON.stringify(event)));
  socket.emit('open');
  const [start] = socket.sent.splice(0);
  if (started) {
    receive({ type: 'session.started' });
    emit.mockClear();
  }
  return { model, emit, sent: socket.sent, receive, start, socket, session };
}

it('keeps the socket open for final events until session.closed', async () => {
  const { model, emit, sent, receive, socket } = fixture();
  const close = vi.spyOn(socket, 'close');
  const done = model.close();
  expect(sent).toEqual([{ type: 'session.close' }]);
  expect(close).not.toHaveBeenCalled();
  receive({ type: 'session.input_transcript.delta', delta: ' Bye', start_ms: 10, end_ms: 300 });
  receive({
    type: 'response.event',
    event: {
      type: 'response.completed',
      response: { usage: { input_tokens: 9, output_tokens: 3 } },
    },
  });
  receive({ type: 'session.closed' });
  await done;
  expect(close).toHaveBeenCalledOnce();
  expect(emit.mock.calls).toEqual([
    [expect.objectContaining({ type: 'transcript', text: ' Bye' })],
    [{ type: 'usage', inputTokens: 9, outputTokens: 3 }],
  ]);
});

it('bounds the wait for a missing session.closed', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { model, socket, emit } = fixture();
  const close = vi.spyOn(socket, 'close');
  const done = model.close();
  expect(close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2000);
  await done;
  expect(close).toHaveBeenCalledOnce();
  expect(emit).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledOnce();
});

it('settles a pending close once if the connection drops during finalization', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { model, socket, emit, sent } = fixture();
  const done = model.close();
  expect(model.close()).toBe(done);
  socket.emit('close');
  await done;
  expect(sent).toEqual([{ type: 'session.close' }]);
  expect(emit).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('closes immediately when the caller leaves before session startup', async () => {
  const { model, socket, emit, sent } = fixture(false);
  const close = vi.spyOn(socket, 'close');
  await model.close();
  expect(close).toHaveBeenCalledOnce();
  expect(sent).toEqual([]);
  expect(emit).not.toHaveBeenCalled();
});

it('starts with the agent’s model and voice, and gives its actions to the backend', () => {
  const { start } = fixture();
  expect(start).toMatchObject({
    type: 'session.start',
    session: {
      model: 'voice-fixture',
      speech_eagerness: 'low',
      instructions: expect.stringMatching(
        /^Answer customer questions\.[\s\S]*delegate hang_up in that same turn/,
      ),
      audio: { format: { type: 'audio/pcm', rate: 24_000 }, output: { voice: 'gleam' } },
      delegation: {
        responses: { tools: [{ name: 'book' }, { name: 'note' }, { name: 'hang_up' }] },
      },
    },
  });
});

it('asks for an action once its response is complete, and then returns the result', () => {
  const { model, emit, sent, receive } = fixture();
  const backend = (event: object) =>
    receive({ type: 'response.event', delegation_id: 'task', event });
  const item = { type: 'function_call', call_id: 'c1', name: 'book', arguments: '{"day":"Tue"}' };
  backend({ type: 'response.output_item.done', item });
  expect(emit).not.toHaveBeenCalled();
  backend({
    type: 'response.completed',
    response: { usage: { input_tokens: 10, output_tokens: 3 } },
  });
  expect(emit.mock.calls).toEqual([
    [{ type: 'usage', inputTokens: 10, outputTokens: 3 }],
    [
      {
        type: 'actions',
        actions: [{ id: 'c1', name: 'book', input: { day: 'Tue' }, handoff: 'task' }],
      },
    ],
  ]);
  model.results([{ id: 'c1', result: { outcome: 'done' } }]);
  expect(sent).toEqual([
    {
      type: 'session.thinking.append',
      delegation_id: null,
      content: expect.stringContaining('book request is PENDING'),
    },
    {
      type: 'session.thinking.append',
      delegation_id: null,
      content: expect.stringContaining('book tool returned done'),
    },
    {
      type: 'response.item.create',
      item: { type: 'function_call_output', call_id: 'c1', output: '{"outcome":"done"}' },
    },
    { type: 'response.create' },
  ]);
});

it('follows a hand-off until its backend has answered', () => {
  const { emit, receive } = fixture();
  const states = () => {
    const calls = emit.mock.calls.flatMap(([event]) => (event.type === 'handoff' ? [event] : []));
    emit.mockClear();
    return calls.map(({ id, state, text }) => [id, state, ...(text ? [text] : [])]);
  };
  const backend = (type: string, rest: object = {}, id = 'a') =>
    receive({ type: 'response.event', delegation_id: id, event: { type, ...rest } });
  receive({ type: 'session.delegation.created', delegation: { id: 'a', target: 'responses' } });
  backend('response.created');
  backend('response.output_item.done', {
    item: { type: 'function_call', call_id: 'c1', name: 'book', arguments: '{}' },
  });
  backend('response.completed');
  expect(states()).toEqual([
    ['a', 'open'],
    ['a', 'open'],
  ]);
  // The result goes back, and the same hand-off goes on in a second response.
  backend('response.created');
  backend('response.output_text.done', { text: 'Booked.' });
  backend('response.completed');
  expect(states()).toEqual([
    ['a', 'open'],
    ['a', 'open', 'Booked.'],
    ['a', 'completed'],
  ]);
  backend('response.failed', {}, 'b');
  backend('response.incomplete', {}, 'c');
  expect(states()).toEqual([
    ['b', 'failed'],
    ['c', 'failed'],
  ]);
});

it('allows "one moment" only with a hand-off', () => {
  const { start } = fixture();
  expect(start).toMatchObject({
    session: {
      instructions: expect.stringMatching(
        /When you delegate, you may say .*one moment.*never say it when you are thinking/,
      ),
    },
  });
});

it('reports what each side said with its time', () => {
  const { emit, receive } = fixture();
  receive({ type: 'session.input_transcript.delta', delta: ' hi', start_ms: 200, end_ms: 400 });
  expect(emit).toHaveBeenCalledExactlyOnceWith({
    type: 'transcript',
    role: 'customer',
    text: ' hi',
    startMs: 200,
    endMs: 400,
  });
});

it('keeps the session after a rejected request, and logs no customer text', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { emit, receive } = fixture();
  receive({ type: 'error', error: { type: 'invalid_request_error', code: 'Dana said no' } });
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'unknown');
  expect(emit).not.toHaveBeenCalled();
  receive({ type: 'error', error: { type: 'server_error' } });
  expect(emit).toHaveBeenCalledExactlyOnceWith({ type: 'lost' });
});

it('reports a session that cannot start', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { emit, receive } = fixture(false);
  receive({ type: 'error', error: { code: 'invalid_model' } });
  expect(emit).toHaveBeenCalledExactlyOnceWith({ type: 'lost' });
});

it('reviews a call outside the conversation', async () => {
  const review = { state: 'over', summary: 'Booked.' };
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({
      status: 'completed',
      output: [{ content: [{ text: JSON.stringify(review) }] }],
      usage: { input_tokens: 4, output_tokens: 2 },
    }),
  );
  const { model, sent } = fixture();
  const transcript = [{ role: 'customer' as const, text: 'Bye', at: new Date().toISOString() }];
  expect(await model.review(transcript, AbortSignal.timeout(1000))).toEqual({
    ...review,
    inputTokens: 4,
    outputTokens: 2,
  });
  expect(sent).toEqual([]);
  expect(JSON.parse(String(request.mock.lastCall?.[1]?.body))).toMatchObject({ store: false });
});

it('tells the summary which messages are known to be saved', async () => {
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json({
      status: 'completed',
      output: [{ content: [{ text: '{"state":"over","summary":""}' }] }],
    }),
  );
  const { model } = fixture();
  const asked = () => JSON.parse(String(request.mock.lastCall?.[1]?.body));
  await model.review([], AbortSignal.timeout(1000));
  expect(asked().instructions).not.toContain('not confirmed as saved');
  expect(asked().input).toBe('[]');
  const saved = [{ name: 'note', input: { text: 'Call' }, result: { outcome: 'done' as const } }];
  await model.review([], AbortSignal.timeout(1000), saved);
  expect(asked().instructions).toContain('not confirmed as saved');
  expect(JSON.parse(asked().input)).toEqual({ saved: [{ text: 'Call' }], transcript: [] });
});

it('asks for a promised message with only the message actions', async () => {
  const call = { type: 'function_call', call_id: 'c9', name: 'note', arguments: '{"text":"Call"}' };
  const request = vi.spyOn(globalThis, 'fetch');
  const reply = (output: object[]) =>
    request.mockResolvedValueOnce(
      Response.json({ status: 'completed', output, usage: { input_tokens: 4, output_tokens: 2 } }),
    );
  const { model } = fixture();
  const transcript = [{ role: 'customer' as const, text: 'Yes', at: new Date().toISOString() }];
  const ran = [{ name: 'note', input: {}, result: { outcome: 'refused' as const } }];
  const usage = { inputTokens: 4, outputTokens: 2 };
  const promised = () => model.promised(transcript, ran, AbortSignal.timeout(1000));
  reply([{ type: 'reasoning' }, call]);
  expect(await promised()).toEqual({
    action: { id: 'c9', name: 'note', input: { text: 'Call' } },
    ...usage,
  });
  const body = JSON.parse(String(request.mock.lastCall?.[1]?.body));
  expect(body).toMatchObject({
    store: false,
    tool_choice: 'required',
    tools: [{ name: 'note' }, { name: 'nothing-promised' }],
  });
  expect(body.tools).toHaveLength(2);
  expect(body.instructions).toContain('Answer customer questions.');
  expect(body.instructions).toContain('No message for the team was saved');
  expect(JSON.parse(body.input)).toEqual({
    saved: [],
    actions: ran,
    transcript: [{ role: 'customer', text: 'Yes' }],
  });
  reply([{ ...call, name: 'nothing-promised', arguments: '{}' }]);
  expect(await promised()).toEqual(usage);
  reply([{ ...call, name: 'book' }]);
  await expect(promised()).rejects.toThrow();
  for (const output of [
    [],
    [call, call],
    [{ ...call, arguments: '{' }],
    [{ type: 'message', content: [{ type: 'refusal' }] }],
  ]) {
    reply(output);
    await expect(promised()).rejects.toThrow();
  }
  request.mockResolvedValueOnce(Response.json({ status: 'incomplete', output: [call] }));
  await expect(promised()).rejects.toThrow();
  const saved = { name: 'note', input: { text: 'Call' }, result: { outcome: 'unknown' as const } };
  reply([{ ...call, name: 'nothing-promised', arguments: '{}' }]);
  await model.promised(transcript, [saved], AbortSignal.timeout(1000));
  const after = JSON.parse(String(request.mock.lastCall?.[1]?.body));
  expect(after.instructions).toContain('worse than a missed one');
  expect(JSON.parse(after.input).saved).toEqual([saved]);
  // A long call loses its start. What was saved stays, or it would be saved again.
  const long = Array.from({ length: 200 }, (_, n) => ({
    role: 'customer' as const,
    at: new Date().toISOString(),
    text: `${n} ${'\u05d0'.repeat(500)}`,
  }));
  reply([{ ...call, name: 'nothing-promised', arguments: '{}' }]);
  await model.promised(long, [saved], AbortSignal.timeout(1000));
  const cut = JSON.parse(JSON.parse(String(request.mock.lastCall?.[1]?.body)).input);
  expect(cut.saved).toEqual([saved]);
  expect(cut.transcript.length).toBeLessThan(200);
  expect(cut.transcript.at(-1).text).toMatch(/^199 /);
  request.mockResolvedValueOnce(new Response(null, { status: 500 }));
  await expect(promised()).rejects.toThrow();
});

it('stops when Live rejects delegation settings after startup', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { emit, receive } = fixture();
  receive({ type: 'error', error: { code: 'responses_validation_failed' } });
  expect(emit).toHaveBeenCalledExactlyOnceWith({ type: 'lost' });
});

it('does not turn broken arguments into a valid hang-up', () => {
  const { emit, receive } = fixture();
  receive({
    type: 'response.event',
    delegation_id: 'task',
    event: {
      type: 'response.output_item.done',
      item: { type: 'function_call', name: 'hang_up', call_id: 'bad', arguments: '{' },
    },
  });
  receive({ type: 'response.event', delegation_id: 'task', event: { type: 'response.completed' } });
  expect(emit).toHaveBeenCalledExactlyOnceWith({
    type: 'actions',
    actions: [{ id: 'bad', name: 'hang_up', handoff: 'task', input: {}, invalidArguments: true }],
  });
});

it('gives the backend OpenAI’s own web search instead of a function', () => {
  const { session } = fixture();
  connectOpenAI(
    'unused-fixture-key',
    {
      ...session,
      tools: [
        ...session.tools,
        {
          name: 'web_search',
          description: 'Find imaging centers.',
          effect: 'read',
          parameters,
          webSearch: true,
        },
      ],
    },
    vi.fn(),
  );
  const socket = sockets.pop();
  socket?.emit('open');
  const [start] = socket?.sent ?? [];
  expect(start).toMatchObject({
    session: {
      // The live model must know it can hand a search over.
      instructions: expect.stringContaining('- web_search: Find imaging centers.'),
      delegation: {
        responses: {
          instructions: expect.stringContaining('You run web_search yourself'),
          tools: [
            { type: 'function', name: 'book' },
            { type: 'function', name: 'note' },
            { type: 'function', name: 'hang_up' },
            { type: 'web_search', search_context_size: 'low' },
          ],
        },
      },
    },
  });
});

it('keeps tool procedures off the live prompt and speech style out of the executor', () => {
  const { start } = fixture(true, 'Updates include only new details.');
  const { session } = start as unknown as {
    session: { instructions: string; delegation: { responses: { instructions: string } } };
  };
  const backend = session.delegation.responses;
  expect(backend).toMatchObject({ reasoning: { effort: 'low' }, parallel_tool_calls: false });
  expect(backend.instructions).toContain('Updates include only new details.');
  expect(backend.instructions).not.toContain('Answer customer questions.');
  expect(session.instructions).not.toContain('Updates include only new details.');
  expect(session.instructions).toContain('Keep listening and answering independent questions');
});

it.each(['refused', 'unknown'] as const)(
  'redirects an unconfirmed write (%s) without exposing input or replaying it',
  (outcome) => {
    const { model, sent, receive } = fixture();
    const item = {
      type: 'function_call',
      call_id: 'c2',
      name: 'note',
      arguments: '{"detail":"private"}',
    };
    receive({
      type: 'response.event',
      delegation_id: 'd',
      event: { type: 'response.output_item.done', item },
    });
    receive({ type: 'response.event', delegation_id: 'd', event: { type: 'response.completed' } });
    model.results([{ id: 'c2', result: { outcome } }]);
    expect(sent.map((e) => e.type)).toEqual([
      'session.thinking.append',
      'session.thinking.append',
      'response.item.create',
      'response.create',
    ]);
    expect(sent[1]?.content).toContain(outcome);
    expect(JSON.stringify(sent)).not.toContain('private');
  },
);
