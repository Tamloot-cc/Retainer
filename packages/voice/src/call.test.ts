import { CustomerRuntimeError, type CustomerSession, customerFinish } from '@retainer/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { type CallReview, openCustomerCall, type VoiceEvent, type VoiceModel } from './call.js';

const session = (seconds: number, silenceSeconds: number): CustomerSession => ({
  instructions: 'Test instructions',
  model: { provider: 'fake', model: 'fake' },
  recording: false,
  opening: { greeting: 'Good morning' },
  limits: {
    deadline: new Date(Date.now() + seconds * 1000).toISOString(),
    silenceSeconds,
    replyLength: 1500,
    steps: 8,
  },
  tools: [
    {
      name: 'lookup',
      description: '',
      effect: 'read',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    },
    {
      name: 'end',
      description: '',
      effect: 'none',
      end: true,
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    },
  ],
});

const parameters: CustomerSession['tools'][number]['parameters'] = {
  type: 'object',
  properties: {},
  required: [],
  additionalProperties: false,
};
const messageTool: CustomerSession['tools'][number] = {
  name: 'message',
  description: '',
  effect: 'write',
  message: true,
  parameters,
};

const outboundSession = (): CustomerSession => ({
  ...session(120, 60),
  recording: true,
  opening: { greeting: 'Hello, this is the clinic', outbound: true },
  tools: [
    {
      name: 'voicemail',
      description: '',
      effect: 'none',
      voicemail: true,
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    },
    {
      name: 'book',
      description: '',
      effect: 'write',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    },
  ],
});

async function fixture({
  seconds = 120,
  silenceSeconds = 60,
  actionMs = 50,
  outbound = false,
  message = false,
  reviewMs = undefined as number | undefined,
  early = [] as Buffer[],
} = {}) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  let emit: (value: VoiceEvent) => void = () => undefined;
  const model = {
    audio: vi.fn(),
    say: vi.fn(),
    results: vi.fn(),
    review: vi.fn<VoiceModel['review']>(async () => ({
      state: 'open',
      summary: 'The customer asked a question.',
      inputTokens: 5,
      outputTokens: 2,
    })),
    promised: vi.fn<VoiceModel['promised']>(async () => ({ inputTokens: 7, outputTokens: 3 })),
    close: vi.fn(),
  };
  const open = outbound ? outboundSession() : session(seconds, silenceSeconds);
  if (message) open.tools.push(messageTool);
  const transport = { play: vi.fn(), mark: vi.fn(), close: vi.fn() };
  const api = {
    claim: vi.fn().mockResolvedValue({ token: 'conv', session: open }),
    action: vi.fn().mockResolvedValue({ outcome: 'done' }),
    finish: vi.fn().mockResolvedValue({ outcome: 'answered', eventId: null }),
  };
  const recording = { input: vi.fn(), output: vi.fn(), stop: vi.fn(), seal: vi.fn(async () => {}) };
  const call = await openCustomerCall({
    id: 'id',
    record: () => recording,
    admission: 'admitted',
    api,
    transport,
    connect: (_, events) => {
      emit = events;
      return model;
    },
    timeout: { actionMs, goodbyeMs: 1000, quietMs: 200, reviewMs },
  });
  const event = async (value: VoiceEvent) => {
    emit(value);
    await vi.advanceTimersByTimeAsync(0);
  };
  for (const pcm of early) call?.audio(pcm);
  await event({ type: 'ready' });
  const speak = () => event({ type: 'audio', pcm: voice });
  const words = (role: 'customer' | 'agent', text: string, startMs: number, endMs: number) =>
    event({ type: 'transcript', role, text, startMs, endMs });
  const act = (name: string, key = name, handoff?: string) =>
    event({ type: 'actions', actions: [{ id: key, name, input: {}, handoff }] });
  const finished = () => api.finish.mock.lastCall?.[2];
  return { recording, call, api, transport, model, event, speak, words, act, finished };
}

const voice = Buffer.alloc(960, 0x20);
const quiet = Buffer.alloc(960);
const mailbox = {
  state: 'mailbox' as CallReview['state'],
  summary: 'A mailbox answered.',
  inputTokens: 1,
  outputTokens: 1,
};

afterEach(() => vi.useRealTimers());

it('greets first, runs an action, and hangs up once its goodbye has been heard', async () => {
  const { call, api, model, transport, event, speak, words, act, finished } = await fixture();
  expect(model.say).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'Good morning');
  await speak();
  await words('customer', ' Can I', 1000, 1400);
  await words('customer', ' book?', 1400, 1800);
  await act('lookup');
  expect(model.results).toHaveBeenLastCalledWith([{ id: 'lookup', result: { outcome: 'done' } }]);
  await act('end');
  expect(model.results).toHaveBeenLastCalledWith([{ id: 'end', result: { outcome: 'done' } }]);
  await speak();
  await vi.advanceTimersByTimeAsync(150);
  await speak();
  await event({ type: 'audio', pcm: quiet });
  await vi.advanceTimersByTimeAsync(150);
  expect(transport.mark).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60);
  expect(transport.mark).toHaveBeenCalledTimes(1);
  // The agent goes on before the mark comes back, so that mark ends nothing.
  const early = transport.mark.mock.lastCall?.[0];
  await speak();
  call?.played(early);
  await vi.advanceTimersByTimeAsync(0);
  expect(transport.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(210);
  expect(transport.mark).toHaveBeenCalledTimes(2);
  call?.played(transport.mark.mock.lastCall?.[0]);
  await vi.advanceTimersByTimeAsync(0);
  expect(transport.close).toHaveBeenCalledTimes(1);
  expect(api.action).toHaveBeenCalledTimes(1);
  expect(finished()).toMatchObject({
    outcome: 'answered',
    summary: 'The customer asked a question.',
    transcript: [{ role: 'customer', text: 'Can I book?' }],
    usage: { inputTokens: 5, outputTokens: 2 },
  });
});

it('keeps both sides of overlapping speech in their own lines', async () => {
  const { call, words, finished } = await fixture();
  await words('customer', ' I am not', 1000, 1600);
  await words('agent', ' Sure.', 1500, 1900);
  await words('customer', ' sure', 1900, 2200);
  await words('customer', ' Tuesday?', 6000, 6400);
  await call?.stop();
  expect(finished().transcript.map((line: { text: string }) => line.text)).toEqual([
    'I am not sure',
    'Sure.',
    'Tuesday?',
  ]);
});

it('keeps quick answers after the question they answer', async () => {
  const { call, words, finished } = await fixture();
  await words('customer', ' Yes.', 1000, 1300);
  await words('agent', ' Also cancel Tuesday?', 1400, 2000);
  await words('customer', ' No.', 2100, 2300);
  await call?.stop();
  expect(finished().transcript.map((line: { text: string }) => line.text)).toEqual([
    'Yes.',
    'Also cancel Tuesday?',
    'No.',
  ]);
});

it('returns unknown from a slow action without replaying it', async () => {
  const { api, model, act, speak, call } = await fixture();
  api.action.mockReturnValue(new Promise(() => {}));
  await speak();
  await act('lookup', 'slow');
  await vi.advanceTimersByTimeAsync(60);
  expect(model.results).toHaveBeenCalledWith([{ id: 'slow', result: { outcome: 'unknown' } }]);
  await act('lookup', 'slow');
  expect(api.action).toHaveBeenCalledTimes(1);
  expect(model.results).toHaveBeenCalledTimes(1);
  await call?.stop();
});

it('counts silence only while nobody speaks and no action runs', async () => {
  const { api, act, speak, model } = await fixture({ silenceSeconds: 1, actionMs: 2500 });
  await speak();
  await vi.advanceTimersByTimeAsync(900);
  await speak();
  await vi.advanceTimersByTimeAsync(900);
  api.action.mockImplementationOnce(
    () => new Promise((resolve) => setTimeout(() => resolve({ outcome: 'done' }), 2000)),
  );
  await act('lookup');
  await vi.advanceTimersByTimeAsync(2000);
  expect(model.say).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(model.say).toHaveBeenLastCalledWith(expect.stringContaining('line has been quiet'));
});

it('hangs up by itself when a quiet call is over, and not while the person is thinking', async () => {
  const { model, transport, speak, words } = await fixture();
  await speak();
  await words('customer', 'Let me think', 1000, 1500);
  await vi.advanceTimersByTimeAsync(3000);
  expect(model.review).toHaveBeenCalledTimes(1);
  expect(transport.close).not.toHaveBeenCalled();
  const over = { state: 'over' as const, summary: 'Done.', inputTokens: 0, outputTokens: 0 };
  // The person speaks while the review runs, so its answer is out of date.
  let answer: (value: typeof over) => void = () => undefined;
  model.review.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await speak();
  await vi.advanceTimersByTimeAsync(3000);
  await words('customer', 'One more thing', 9000, 9500);
  answer(over);
  await vi.advanceTimersByTimeAsync(0);
  expect(transport.close).not.toHaveBeenCalled();
  model.review.mockResolvedValue(over);
  await vi.advanceTimersByTimeAsync(3000);
  expect(transport.close).toHaveBeenCalledTimes(1);
});

it('says goodbye before its time limit, and handles a lost API', async () => {
  const { api, speak, model, transport } = await fixture({ seconds: 6 });
  api.finish.mockRejectedValue(new Error('API offline'));
  await speak();
  await vi.advanceTimersByTimeAsync(4800);
  expect(model.say).toHaveBeenLastCalledWith(expect.stringContaining('time limit'));
  await vi.advanceTimersByTimeAsync(1300);
  expect(transport.close).toHaveBeenCalledTimes(1);
  // Once more, with everything it kept. Then it gives up.
  expect(api.finish).toHaveBeenCalledTimes(2);
  expect(api.finish.mock.calls[0]?.[2]).toHaveProperty('trace');
  expect(api.finish.mock.lastCall?.[2]).toEqual(api.finish.mock.calls[0]?.[2]);
});

it('sends the conversation without its trace to an API that refuses it', async () => {
  const { api, call, words } = await fixture();
  api.finish.mockRejectedValueOnce(new CustomerRuntimeError(400));
  await words('customer', 'Hello', 0, 900);
  await call?.stop();
  expect(api.finish).toHaveBeenCalledTimes(2);
  const body = api.finish.mock.lastCall?.[2];
  expect(body).not.toHaveProperty('trace');
  expect(body.transcript).toEqual([{ role: 'customer', text: 'Hello', at: expect.any(String) }]);
});

it('does not hold a call open when the agent says nothing', async () => {
  const { transport, finished } = await fixture();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(transport.close).toHaveBeenCalledExactlyOnceWith(
    'The agent could not start speaking. Please try again.',
  );
  expect(finished()).toMatchObject({ outcome: 'failed' });
});

it('fails a call whose model is lost', async () => {
  const { event, speak, finished } = await fixture();
  await speak();
  await event({ type: 'lost' });
  expect(finished()).toMatchObject({ outcome: 'failed' });
});

it('lets the person a call was placed to speak first, keeping what they said before the model was ready', async () => {
  const hello = Buffer.from([1, 2, 3, 4]);
  const { model, words, recording } = await fixture({ outbound: true, early: [hello] });
  expect(model.audio).toHaveBeenCalledExactlyOnceWith(hello);
  expect(recording.input).toHaveBeenCalledExactlyOnceWith(hello);
  await words('customer', 'Hello?', 0, 400);
  await vi.advanceTimersByTimeAsync(2500);
  // The model answers speech by itself; Retainer asks for no second opening.
  expect(model.say).not.toHaveBeenCalled();
});

it('opens a placed call itself after two seconds of silence', async () => {
  const { call, model, finished } = await fixture({ outbound: true });
  await vi.advanceTimersByTimeAsync(1900);
  expect(model.say).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  expect(model.say).toHaveBeenCalledExactlyOnceWith(
    expect.any(String),
    expect.stringContaining('Hello, this is the clinic'),
  );
  await call?.stop();
  expect(finished()).toMatchObject({ outcome: 'abandoned' });
});

it('hangs up on a mailbox in silence, with no summary and no saved audio', async () => {
  const { model, event, words, transport, api, recording, finished } = await fixture({
    outbound: true,
  });
  await words('customer', 'Leave a message', 0, 900);
  await event({
    type: 'actions',
    actions: [
      { id: 'vm', name: 'voicemail', input: {} },
      { id: 'book', name: 'book', input: {} },
    ],
  });
  expect(transport.close).toHaveBeenCalledOnce();
  expect(model.say).not.toHaveBeenCalled();
  expect(model.review).not.toHaveBeenCalled();
  expect(recording.seal).not.toHaveBeenCalled();
  expect(api.action).not.toHaveBeenCalled();
  expect(finished()).toMatchObject({ outcome: 'voicemail', summary: '' });
});

it('checks a long first line for a mailbox before the agent speaks', async () => {
  const { model, words, recording, finished } = await fixture({ outbound: true });
  model.review.mockResolvedValue(mailbox);
  await words('customer', 'Hello, you have', 0, 900);
  expect(model.review).not.toHaveBeenCalled();
  await words('customer', ' reached the mailbox of', 900, 2700);
  expect(recording.seal).not.toHaveBeenCalled();
  expect(finished()).toMatchObject({ outcome: 'voicemail', summary: '' });
});

it('does not act on a review while the customer speaks or an action runs', async () => {
  const { api, act, call, model, transport, speak, words } = await fixture({ actionMs: 9000 });
  model.review.mockResolvedValue({ ...mailbox, state: 'over' });
  await speak();
  await words('customer', 'Bye', 1000, 1300);
  await vi.advanceTimersByTimeAsync(2800);
  // Heard on the line, and not in the transcript yet.
  for (let frame = 0; frame < 12; frame++) call?.audio(Buffer.alloc(960, 0x20));
  await vi.advanceTimersByTimeAsync(300);
  expect(model.review).toHaveBeenCalledTimes(1);
  expect(transport.close).not.toHaveBeenCalled();
  let answer: (value: typeof mailbox) => void = () => undefined;
  model.review.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await vi.advanceTimersByTimeAsync(3000);
  expect(model.review).toHaveBeenCalledTimes(2);
  api.action.mockReturnValueOnce(new Promise(() => {}));
  await act('lookup');
  answer({ ...mailbox, state: 'over' });
  await vi.advanceTimersByTimeAsync(0);
  expect(transport.close).not.toHaveBeenCalled();
});

it('keeps a person who picks up over a recording', async () => {
  const { model, transport, words } = await fixture({ outbound: true });
  let answer: (value: typeof mailbox) => void = () => undefined;
  model.review.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await words('customer', 'Please hold while we connect your call', 0, 2700);
  await words('customer', ' Hi, Dana here', 2800, 3400);
  const first = answer;
  model.review.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  first(mailbox);
  await vi.advanceTimersByTimeAsync(0);
  await words('customer', ' Hello?', 3400, 3700);
  answer(mailbox);
  await vi.advanceTimersByTimeAsync(0);
  expect(model.review).toHaveBeenCalledTimes(3);
  expect(transport.close).not.toHaveBeenCalled();
});

it('fails a placed call whose agent never answers the person', async () => {
  const { words, finished, transport } = await fixture({ outbound: true });
  await words('customer', 'Hello?', 0, 400);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(transport.close).toHaveBeenCalledExactlyOnceWith(undefined);
  expect(finished()).toMatchObject({ outcome: 'failed' });
});

it('hangs up silently and checks the final transcript when a mailbox outlasts the greeting deadline', async () => {
  const { words, model, transport, recording, finished } = await fixture({ outbound: true });
  model.review.mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(mailbox);
  let drained!: () => void;
  model.close.mockReturnValue(new Promise<void>((resolve) => (drained = resolve)));
  for (let second = 1; second <= 9; second++) {
    await vi.advanceTimersByTimeAsync(1000);
    await words('customer', ' Please hold', (second - 1) * 1000, second * 1000);
  }
  expect(model.review).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1000);
  expect(transport.close).toHaveBeenCalledExactlyOnceWith(undefined);
  expect(finished()).toBeUndefined();
  await words('customer', ' Leave a message', 9000, 9900);
  drained();
  await vi.advanceTimersByTimeAsync(0);
  expect(model.review.mock.lastCall?.[0].at(-1)?.text).toContain('Leave a message');
  expect(finished()).toMatchObject({ outcome: 'voicemail', summary: '' });
  expect(recording.seal).not.toHaveBeenCalled();
});

it.each([false, true])('keeps the first speech deadline fixed (outbound %s)', async (outbound) => {
  const { words, finished } = await fixture({ outbound });
  for (let n = 1; n <= 3; n++) {
    await vi.advanceTimersByTimeAsync(3000);
    await words('customer', 'Hello?', n * 3000 - 500, n * 3000);
  }
  expect(finished()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1000);
  expect(finished()).toMatchObject({ outcome: 'failed' });
});

it.each([1, 30])('waits for the transcript of %i voiced frames at the opening', async (frames) => {
  const { call, model, words } = await fixture({ outbound: true });
  const start = 2000 - frames * 20;
  await vi.advanceTimersByTimeAsync(start);
  for (let i = 0; i < frames; i++) {
    call?.audio(voice);
    await vi.advanceTimersByTimeAsync(20);
  }
  expect(model.say).not.toHaveBeenCalled();
  await words('customer', 'Hello?', start, 2300);
  await vi.advanceTimersByTimeAsync(3000);
  expect(model.say).not.toHaveBeenCalled();
  await call?.stop();
});

it('still opens after a short noise when nobody answers', async () => {
  const { call, model } = await fixture({ outbound: true });
  await vi.advanceTimersByTimeAsync(1980);
  call?.audio(voice);
  await vi.advanceTimersByTimeAsync(1500);
  expect(model.say).toHaveBeenCalledExactlyOnceWith(
    expect.any(String),
    'Hello, this is the clinic',
  );
  await call?.stop();
});

it('waits for a person speaking over a mailbox before acting on the review', async () => {
  const { call, model, words, transport, finished } = await fixture({ outbound: true });
  let answer!: (result: CallReview) => void;
  model.review.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await words('customer', 'Please hold while we connect you', 0, 2800);
  for (let i = 0; i < 15; i++) call?.audio(voice);
  answer(mailbox);
  await vi.advanceTimersByTimeAsync(600);
  expect(transport.close).not.toHaveBeenCalled();
  await words('customer', ' Dana here', 2800, 3100);
  await vi.advanceTimersByTimeAsync(3000);
  expect(model.review.mock.lastCall?.[0].at(-1)?.text).toContain('Dana here');
  expect(transport.close).not.toHaveBeenCalled();
  await call?.stop();
  expect(finished().outcome).toBe('answered');
});

it('drains final words and usage without playing audio or running actions after disconnect', async () => {
  const { call, model, recording, words, event, api, act, speak, transport, finished } =
    await fixture({ outbound: true });
  let drained!: () => void;
  model.close.mockReturnValue(new Promise<void>((resolve) => (drained = resolve)));
  const stopped = call?.stop();
  expect(recording.stop).toHaveBeenCalledOnce();
  await words('customer', 'Wrong number', 0, 500);
  await event({ type: 'usage', inputTokens: 3, outputTokens: 1 });
  await act('book');
  await speak();
  expect(transport.play).not.toHaveBeenCalled();
  expect(api.action).not.toHaveBeenCalled();
  expect(api.finish).not.toHaveBeenCalled();
  expect(model.review).not.toHaveBeenCalled();
  drained();
  await stopped;
  await call?.stop();
  expect(api.finish).toHaveBeenCalledOnce();
  expect(model.review.mock.calls[0]?.[0]).toMatchObject([{ text: 'Wrong number' }]);
  expect(finished()).toMatchObject({
    outcome: 'answered',
    transcript: [{ text: 'Wrong number' }],
    usage: { inputTokens: 8, outputTokens: 3 },
  });
});

it('traces a hand-off across two responses with the action it asked for', async () => {
  const { call, event, speak, words, act, finished } = await fixture();
  const start = Date.now();
  await speak();
  await words('customer', 'When?', 1000, 1400);
  await event({ type: 'handoff', id: 'h1', state: 'open' });
  await vi.advanceTimersByTimeAsync(500);
  await act('lookup', 'c1', 'h1');
  await vi.advanceTimersByTimeAsync(700);
  await event({ type: 'handoff', id: 'h1', state: 'open', text: 'Tuesday at ten.' });
  await event({ type: 'handoff', id: 'h1', state: 'completed' });
  // The agent said "let me check", and the backend had nothing to run.
  await event({ type: 'handoff', id: 'h2', state: 'open' });
  await event({ type: 'handoff', id: 'h2', state: 'completed', text: 'No action is needed.' });
  await event({ type: 'handoff', id: 'h3', state: 'failed' });
  await event({ type: 'handoff', id: 'h4', state: 'open' });
  await act('end', 'c2', 'h4');
  await call?.stop();
  const time = (ms: number) => new Date(start + ms).toISOString();
  const { trace, transcript } = finished();
  expect(trace).toEqual([
    {
      type: 'handoff',
      id: 'h1',
      at: time(0),
      endedAt: time(1200),
      state: 'completed',
      text: 'Tuesday at ten.',
    },
    {
      type: 'action',
      key: 'c1',
      name: 'lookup',
      handoff: 'h1',
      at: time(500),
      endedAt: time(500),
      outcome: 'done',
    },
    expect.objectContaining({ id: 'h2', state: 'completed', text: 'No action is needed.' }),
    expect.objectContaining({ id: 'h3', state: 'failed', text: '' }),
    { type: 'handoff', id: 'h4', at: time(1200), state: 'open', text: '' },
    expect.objectContaining({ key: 'c2', name: 'end', handoff: 'h4', outcome: 'done' }),
  ]);
  expect(transcript).toEqual([
    { role: 'customer', text: 'When?', at: time(1000), endedAt: time(1400) },
  ]);
  expect(customerFinish.safeParse(finished()).success).toBe(true);
});

it('times the transcript from the first audio the model was sent', async () => {
  const { call, words, finished } = await fixture({ early: Array(50).fill(quiet) });
  const ready = Date.now();
  await words('customer', 'Hello?', 200, 600);
  await call?.stop();
  expect(finished().transcript[0].at).toBe(new Date(ready - 800).toISOString());
});

it('keeps an action that was still running at hang-up, without an end', async () => {
  const { api, act, call, finished } = await fixture();
  api.action.mockReturnValue(new Promise(() => {}));
  await act('lookup');
  await call?.stop();
  expect(finished().trace).toEqual([
    expect.objectContaining({ key: 'lookup', outcome: 'unknown' }),
  ]);
  expect(finished().trace[0]).not.toHaveProperty('endedAt');
});

it('drops the oldest of a trace that is too large, and never the transcript', async () => {
  const { call, event, words, finished } = await fixture();
  for (let n = 0; n < 250; n++)
    await words(n % 2 ? 'agent' : 'customer', '\u05d0'.repeat(200), n * 5000, n * 5000 + 900);
  for (let n = 0; n < 320; n++)
    await event({ type: 'handoff', id: `h${n}`, state: 'completed', text: '\u05d0'.repeat(5000) });
  await call?.stop();
  const body = finished();
  expect(customerFinish.safeParse(body).success).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(256 * 1024);
  expect(body.transcript).toHaveLength(250);
  expect(body.trace.length).toBeGreaterThan(10);
  expect(body.trace.at(-1)).toMatchObject({ id: 'h319' });
});

const callback = { id: 'late', name: 'message', input: { text: 'Call Dana' } };
const promise = { action: callback, inputTokens: 7, outputTokens: 3 };

it('saves a promised callback once the line is down', async () => {
  const { api, call, model, speak, words, transport, event, finished } = await fixture({
    message: true,
  });
  model.promised.mockResolvedValue(promise);
  await speak();
  await words('agent', 'Reception will call you, all right?', 0, 900);
  await words('customer', 'Yes', 1000, 1300);
  await event({ type: 'lost' });
  expect(transport.close).toHaveBeenCalledOnce();
  await call?.stop();
  expect(api.action).toHaveBeenCalledExactlyOnceWith(
    'id',
    'conv',
    'message',
    'late',
    callback.input,
    expect.any(AbortSignal),
  );
  expect(api.action.mock.invocationCallOrder[0]).toBeLessThan(
    api.finish.mock.invocationCallOrder[0] ?? 0,
  );
  expect(transport.close.mock.invocationCallOrder[0]).toBeLessThan(
    model.promised.mock.invocationCallOrder[0] ?? 0,
  );
  expect(finished()).toMatchObject({
    trace: [{ key: 'late', name: 'message', outcome: 'done', afterCall: true }],
    usage: { inputTokens: 7, outputTokens: 3 },
  });
});

it('hangs up before it looks for a promise, and reviews the call meanwhile', async () => {
  const { act, call, model, speak, words, transport, finished } = await fixture({ message: true });
  let answer!: (value: typeof promise) => void;
  model.promised.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  await speak();
  await words('customer', 'Yes, call me', 0, 900);
  // The agent is already saying goodbye, which must not stop the save.
  await act('end');
  await speak();
  await vi.advanceTimersByTimeAsync(200);
  call?.played(transport.mark.mock.lastCall?.[0]);
  await vi.advanceTimersByTimeAsync(0);
  expect(transport.close).toHaveBeenCalledOnce();
  expect(model.promised).toHaveBeenCalledOnce();
  expect(model.review).toHaveBeenCalledOnce();
  expect(finished()).toBeUndefined();
  answer(promise);
  await call?.stop();
  expect(finished()).toMatchObject({
    outcome: 'answered',
    summary: 'The customer asked a question.',
    trace: [{ name: 'end' }, { key: 'late', outcome: 'done', afterCall: true }],
    usage: { inputTokens: 12, outputTokens: 5 },
  });
  expect(model.review).toHaveBeenCalledOnce();
});

it('saves nothing when nothing was promised', async () => {
  const { api, call, model, speak, words, finished } = await fixture({ message: true });
  await speak();
  await words('customer', 'No need, thanks', 0, 900);
  await call?.stop();
  expect(model.promised).toHaveBeenCalledOnce();
  expect(api.action).not.toHaveBeenCalled();
  expect(finished()).toMatchObject({ outcome: 'answered', trace: [], usage: { inputTokens: 12 } });
});

it.each(['done', 'pending_review', 'unknown'])(
  'checks a call whose message came back %s with that message in view',
  async (outcome) => {
    const { api, act, call, model, speak, words, finished } = await fixture({ message: true });
    api.action.mockResolvedValue({ outcome });
    await speak();
    await words('customer', 'Call me', 0, 900);
    await act('message');
    await call?.stop();
    const ran = { name: 'message', input: {}, result: { outcome } };
    expect(model.promised.mock.calls.map(([, actions]) => actions)).toEqual([[ran]]);
    expect(api.action).toHaveBeenCalledOnce();
    // Only an unknown one leaves the summary in doubt.
    expect(model.review.mock.calls.map(([, , saved]) => saved)).toEqual(
      outcome === 'unknown' ? [undefined, []] : [undefined],
    );
    expect(finished().outcome).toBe('answered');
  },
);

it('saves a second promise that no saved message covers', async () => {
  const { api, act, call, model, speak, words, finished } = await fixture({ message: true });
  model.promised.mockResolvedValue(promise);
  await speak();
  await words('customer', 'Call me, and move my visit', 0, 900);
  await act('message');
  await call?.stop();
  expect(api.action).toHaveBeenCalledTimes(2);
  expect(finished().trace).toMatchObject([
    { key: 'message', outcome: 'done' },
    { key: 'late', outcome: 'done', afterCall: true },
  ]);
});

it('waits for a message that was being saved at hang-up', async () => {
  const { api, act, call, model, speak, words, finished } = await fixture({ message: true });
  let saved!: (value: object) => void;
  api.action.mockReturnValue(new Promise((resolve) => (saved = resolve)));
  await speak();
  await words('customer', 'Call me', 0, 900);
  await act('message');
  const stopped = call?.stop();
  await vi.advanceTimersByTimeAsync(10);
  expect(finished()).toBeUndefined();
  saved({ outcome: 'done' });
  await stopped;
  expect(model.promised.mock.calls[0]?.[1]).toMatchObject([{ result: { outcome: 'done' } }]);
  expect(finished().trace).toMatchObject([{ key: 'message', outcome: 'done' }]);
});

it('saves a message that was refused during the call, correcting it once if needed', async () => {
  const { api, act, call, model, speak, words, finished } = await fixture({ message: true });
  const refusal = { outcome: 'refused', reason: 'Give the phone number with +' };
  api.action.mockResolvedValueOnce(refusal).mockResolvedValueOnce(refusal);
  const seen: string[][] = [];
  model.promised.mockImplementation(async (_lines, ran) => {
    seen.push(ran.map(({ result }) => result.outcome));
    return { ...promise, action: { ...callback, id: `late-${seen.length}` } };
  });
  await speak();
  await words('customer', 'Call me', 0, 900);
  await act('message');
  await call?.stop();
  expect(seen).toEqual([['refused'], ['refused', 'refused']]);
  expect(model.promised.mock.calls[0]?.[1][0]?.result).toEqual(refusal);
  expect(model.review).toHaveBeenCalledOnce();
  expect(finished().trace).toMatchObject([
    { key: 'message', outcome: 'refused' },
    { key: 'late-1', outcome: 'refused', afterCall: true },
    { key: 'late-2', outcome: 'done', afterCall: true },
  ]);
});

it.each([
  ['refused', 2],
  ['unknown', 1],
])('tells the summary when a promised message came back %s', async (outcome, tries) => {
  const { api, call, model, speak, words, finished } = await fixture({ message: true });
  api.action.mockResolvedValue({ outcome });
  model.promised.mockResolvedValue(promise);
  model.review.mockImplementation(async (_lines, _signal, saved) => ({
    state: 'over',
    summary: saved ? 'Staff must still call back.' : 'A callback was saved.',
    inputTokens: 1,
    outputTokens: 1,
  }));
  await speak();
  await words('customer', 'Call me', 0, 900);
  await call?.stop();
  expect(api.action).toHaveBeenCalledTimes(tries);
  expect(finished().summary).toBe('Staff must still call back.');
});

it('finishes a call whose promise check fails, with a summary that claims nothing', async () => {
  for (const check of [
    () => Promise.reject(new Error('Backend down')),
    (_lines: unknown, _actions: unknown, signal: AbortSignal) =>
      new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason)),
      ),
  ]) {
    const { api, call, model, speak, words, finished } = await fixture({
      message: true,
      reviewMs: 20,
    });
    model.promised.mockImplementation(check);
    await speak();
    await words('customer', 'Call me', 0, 900);
    await call?.stop();
    expect(api.action).not.toHaveBeenCalled();
    expect(model.review.mock.calls.map(([, , saved]) => saved)).toEqual([undefined, []]);
    expect(finished()).toMatchObject({
      outcome: 'answered',
      summary: 'The customer asked a question.',
      transcript: [{ text: 'Call me' }],
    });
  }
});

it('ends a call at its limit early enough to save a message', async () => {
  const { api, model, speak, words, transport, finished } = await fixture({
    message: true,
    seconds: 60,
  });
  model.promised.mockResolvedValue(promise);
  await speak();
  await words('customer', 'Call me', 0, 900);
  // The person goes on, so the line is never quiet.
  for (let second = 1; second < 52; second++) {
    await vi.advanceTimersByTimeAsync(1000);
    await speak();
  }
  expect(transport.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  expect(transport.close).toHaveBeenCalledOnce();
  expect(api.action).toHaveBeenCalledOnce();
  expect(finished()).toMatchObject({ outcome: 'answered', trace: [{ afterCall: true }] });
});

it('does not save a message for a mailbox the agent spoke to', async () => {
  const { api, call, model, speak, words, finished } = await fixture({
    outbound: true,
    message: true,
  });
  model.promised.mockResolvedValue(promise);
  model.review.mockResolvedValue(mailbox);
  await words('customer', 'Leave a message', 0, 900);
  await speak();
  await call?.stop();
  expect(api.action).not.toHaveBeenCalled();
  expect(finished()).toMatchObject({ outcome: 'voicemail', trace: [] });
});

const nearDeadline = async (slowMessage = false) => {
  const call = await fixture({ message: true, seconds: 60, actionMs: 20_000 });
  await call.speak();
  await call.words('customer', 'Call me', 0, 900);
  // The line goes down at the call's limit, eight seconds before its deadline.
  for (let second = 1; second <= 51; second++) {
    await vi.advanceTimersByTimeAsync(1000);
    await call.speak();
    if (slowMessage && second === 43) {
      call.api.action.mockReturnValueOnce(new Promise(() => {}));
      await call.act('message', 'slow');
    }
  }
  return call;
};

it('does not wait for a slow message past its share of the time, nor repeat it', async () => {
  const { api, model, transport, finished } = await nearDeadline(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(transport.close).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(3900);
  expect(model.promised).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  expect(model.promised.mock.calls[0]?.[1]).toMatchObject([{ result: { outcome: 'unknown' } }]);
  expect(api.action).toHaveBeenCalledOnce();
  expect(model.review.mock.lastCall?.[2]).toEqual([]);
  expect(finished().trace).toMatchObject([{ key: 'slow', outcome: 'unknown' }]);
});

it('stops a slow check while an action would still be in time', async () => {
  const timeouts = vi.spyOn(AbortSignal, 'timeout');
  const { model, transport } = await nearDeadline();
  model.promised.mockReturnValue(new Promise(() => {}));
  timeouts.mockClear();
  await vi.advanceTimersByTimeAsync(1000);
  expect(transport.close).toHaveBeenCalledOnce();
  expect(model.promised).toHaveBeenCalledOnce();
  // The review has its usual 8 s. The check ends 2 s before the deadline.
  const check = timeouts.mock.calls.map(([ms]) => ms).find((ms) => ms !== 8000);
  expect(check).toBeGreaterThan(5900);
  expect(check).toBeLessThanOrEqual(6000);
  timeouts.mockRestore();
});

it('checks nothing once the time is up, and says so to the summary', async () => {
  const { api, model, finished } = await nearDeadline();
  model.promised.mockResolvedValue(promise);
  // The voice model takes its time to close.
  model.close.mockReturnValue(new Promise<void>((resolve) => setTimeout(resolve, 7000)));
  await vi.advanceTimersByTimeAsync(8100);
  expect(model.promised).not.toHaveBeenCalled();
  expect(api.action).not.toHaveBeenCalled();
  expect(model.review.mock.calls.map(([, , saved]) => saved).slice(-2)).toEqual([undefined, []]);
  expect(finished()).toMatchObject({ outcome: 'answered', trace: [] });
});

it.each(['done', 'pending_review', 'unknown'])(
  'blocks an identical post-call message after %s even under a new ID',
  async (outcome) => {
    const { api, model, speak, words, act, call } = await fixture({ message: true });
    api.action.mockResolvedValue({ outcome });
    await speak();
    await words('customer', 'Call me', 0, 900);
    await act('message');
    model.promised.mockResolvedValue({ ...promise, action: { ...callback, input: {} } });
    await call?.stop();
    expect(api.action).toHaveBeenCalledOnce();
  },
);

it('keeps the final promise beyond 250 lines', async () => {
  const { model, speak, words, call, finished } = await fixture({ message: true });
  await speak();
  for (let i = 0; i < 250; i++)
    await words(i % 2 ? 'customer' : 'agent', String(i), i * 2000, i * 2000 + 900);
  await words('agent', 'We will call you.', 500000, 500900);
  await call?.stop();
  expect(finished().transcript).toHaveLength(250);
  expect(model.promised.mock.calls[0]?.[0].at(-1)?.text).toBe('We will call you.');
});

it('does not save while mailbox classification is unresolved at the write deadline', async () => {
  const { api, model, speak, words, call, finished } = await fixture({
    message: true,
    outbound: true,
  });
  let resolve!: (v: CallReview) => void;
  model.review.mockReturnValue(
    new Promise((r) => {
      resolve = r;
    }),
  );
  model.promised.mockResolvedValue(promise);
  await speak();
  await words('customer', 'Leave a message', 0, 900);
  const stopped = call?.stop();
  await vi.advanceTimersByTimeAsync(119000);
  resolve(mailbox);
  await stopped;
  expect(api.action).not.toHaveBeenCalled();
  expect(finished()).toMatchObject({ outcome: 'voicemail', trace: [], transcript: [] });
});

it('checks for a mailbox on an outbound model disconnect after speech', async () => {
  const { api, model, speak, words, event, recording, finished } = await fixture({
    message: true,
    outbound: true,
  });
  model.review.mockResolvedValue(mailbox);
  model.promised.mockResolvedValue(promise);
  await speak();
  await words('customer', 'Leave a message', 0, 900);
  await event({ type: 'lost' });
  expect(api.action).not.toHaveBeenCalled();
  expect(recording.seal).not.toHaveBeenCalled();
  expect(finished()).toMatchObject({ outcome: 'voicemail', transcript: [], trace: [] });
});

it('refuses malformed arguments without ending the call', async () => {
  const { event, model, transport, call } = await fixture();
  await event({
    type: 'actions',
    actions: [{ id: 'bad', name: 'end', input: {}, invalidArguments: true }],
  });
  expect(transport.close).not.toHaveBeenCalled();
  expect(model.results).toHaveBeenCalledWith([
    { id: 'bad', result: expect.objectContaining({ outcome: 'refused' }) },
  ]);
  await call?.stop();
});

it('keeps listening while a note saves and records the first audio after the backend reply', async () => {
  const { api, event, words, act, speak, call, model, finished, transport } = await fixture({
    silenceSeconds: 4,
    actionMs: 8000,
  });
  await speak();
  await words('customer', 'בבקרים', 0, 300);
  await event({ type: 'handoff', id: 'note', state: 'open' });
  await vi.advanceTimersByTimeAsync(4500);
  expect(model.say).toHaveBeenCalledTimes(1);
  api.action.mockImplementationOnce(
    () => new Promise((resolve) => setTimeout(() => resolve({ outcome: 'done' }), 5000)),
  );
  await act('lookup', 'save', 'note');
  call?.audio(voice);
  expect(model.audio).toHaveBeenCalledWith(voice);
  await words('customer', 'היא בת חמש עשרה', 4500, 5200);
  await speak();
  expect(transport.play).toHaveBeenCalledTimes(2);
  expect(model.results).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5000);
  expect(model.results).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(4500);
  expect(model.review).not.toHaveBeenCalled();
  expect(model.say).toHaveBeenCalledTimes(1);
  await event({ type: 'handoff', id: 'note', state: 'completed' });
  await vi.advanceTimersByTimeAsync(250);
  const nextAudioAt = new Date().toISOString();
  await speak();
  await vi.advanceTimersByTimeAsync(50);
  await speak();
  await call?.stop();
  expect(customerFinish.parse(finished()).trace?.[0]).toMatchObject({ id: 'note', nextAudioAt });
});

it('offers one next step after a stalled acknowledgment without prompting again on its own speech', async () => {
  const { model, speak, words } = await fixture();
  model.review.mockResolvedValue({
    state: 'stalled',
    summary: '',
    inputTokens: 1,
    outputTokens: 1,
  });
  await speak();
  await words('customer', 'אוקיי, מגניב', 100, 800);
  await vi.advanceTimersByTimeAsync(3000);
  expect(model.say).toHaveBeenLastCalledWith(expect.stringContaining('one useful next step'));
  await speak();
  await vi.advanceTimersByTimeAsync(5000);
  expect(model.say).toHaveBeenCalledTimes(2);
});

it('bounds silence when the provider never completes a delegation', async () => {
  const { event, speak, model } = await fixture({ silenceSeconds: 4, seconds: 90 });
  await speak();
  await event({ type: 'handoff', id: 'lost', state: 'open' });
  await vi.advanceTimersByTimeAsync(20000);
  expect(model.say).toHaveBeenLastCalledWith(expect.stringContaining('line has been quiet'));
});

it('recovers a silent result once without replaying the write', async () => {
  const { event, speak, words, api, model, act } = await fixture({ message: true });
  await speak();
  await words('customer', 'Please call in the morning', 0, 100);
  await event({ type: 'handoff', id: 'save', state: 'open' });
  api.action.mockResolvedValueOnce({ outcome: 'refused' });
  await act('message', 'write', 'save');
  await event({ type: 'handoff', id: 'save', state: 'completed' });
  await vi.advanceTimersByTimeAsync(6500);
  expect(model.say).toHaveBeenLastCalledWith(expect.stringContaining('last tool returned refused'));
  expect(model.say).toHaveBeenCalledTimes(2);
  expect(api.action).toHaveBeenCalledOnce();
});

it.each(['completed', 'failed'] as const)(
  'checks the goodbye before prompting about a %s write',
  async (state) => {
    const { event, speak, act, model, transport, words } = await fixture({ message: true });
    await speak();
    await words('customer', 'Thanks, goodbye', 0, 900);
    await act('message', 'request', 'd');
    await words('agent', 'Goodbye', 1000, 1600);
    model.review.mockResolvedValue({ state: 'over', summary: '', inputTokens: 1, outputTokens: 1 });
    await event({ type: 'handoff', id: 'd', state });
    await vi.advanceTimersByTimeAsync(3000);
    expect(transport.close).toHaveBeenCalledOnce();
    expect(model.say).toHaveBeenCalledOnce();
  },
);

it('checks a mailbox while a delegation is still open', async () => {
  const { event, words, model, finished } = await fixture({ outbound: true });
  model.review.mockResolvedValue(mailbox);
  await event({ type: 'handoff', id: 'd', state: 'open' });
  await words('customer', 'Please leave a message', 0, 4000);
  expect(finished()?.outcome).toBe('voicemail');
});

it('waits for a correction and only reminds about the final write if no audio follows', async () => {
  const { event, speak, act, model, words, api } = await fixture({ message: true });
  await speak();
  await words('customer', 'Please call back', 0, 500);
  await event({ type: 'handoff', id: 'd', state: 'open' });
  api.action.mockResolvedValueOnce({ outcome: 'refused' });
  await act('message', 'first', 'd');
  await vi.advanceTimersByTimeAsync(4000);
  expect(model.say).toHaveBeenCalledOnce();
  await act('message', 'corrected', 'd');
  await event({ type: 'handoff', id: 'd', state: 'completed', text: 'Saved' });
  await vi.advanceTimersByTimeAsync(3000);
  expect(model.say).toHaveBeenLastCalledWith(expect.stringContaining('last tool returned done'));
});
