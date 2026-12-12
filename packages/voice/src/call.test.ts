import type { CustomerSession } from '@retainer/shared';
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
    close: vi.fn(),
  };
  const transport = { play: vi.fn(), mark: vi.fn(), close: vi.fn() };
  const api = {
    claim: vi.fn().mockResolvedValue({
      token: 'conv',
      session: outbound ? outboundSession() : session(seconds, silenceSeconds),
    }),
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
    timeout: { actionMs, goodbyeMs: 1000, quietMs: 200 },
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
  const act = (name: string, key = name) =>
    event({ type: 'actions', actions: [{ id: key, name, input: {} }] });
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
  expect(api.finish).toHaveBeenCalledTimes(1);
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
