import type { CustomerSession } from '@retainer/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { openCustomerCall, type VoiceEvent, type VoiceTransport } from './call.js';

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

async function fixture(
  seconds = 120,
  silenceSeconds = 60,
  actionMs = 50,
  outbound = false,
  early: Buffer[] = [],
) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  let emit: (value: VoiceEvent) => void = () => undefined;
  const model = {
    audio: vi.fn(),
    say: vi.fn(),
    toolResult: vi.fn(),
    interrupt: vi.fn(),
    summarize: vi.fn(),
    close: vi.fn(),
  };
  const transport = {
    play: vi.fn(),
    clear: vi.fn<VoiceTransport['clear']>(),
    mark: vi.fn(),
    close: vi.fn(),
  };
  const api = {
    claim: vi.fn().mockResolvedValue({
      token: 'conv',
      session: outbound ? outboundSession() : session(seconds, silenceSeconds),
    }),
    action: vi.fn().mockResolvedValue({ outcome: 'done' }),
    finish: vi.fn().mockResolvedValue({ outcome: 'answered', eventId: null }),
  };
  const recording = {
    input: vi.fn(),
    output: vi.fn(),
    clear: vi.fn(),
    seal: vi.fn(async () => {}),
  };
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
    timeout: { actionMs, goodbyeMs: 100, summaryMs: 100 },
  });
  const event = async (value: VoiceEvent) => {
    emit(value);
    await vi.advanceTimersByTimeAsync(0);
  };
  for (const pcm of early) call?.audio(pcm);
  await event({ type: 'ready' });
  return { recording, call, api, transport, model, event };
}

afterEach(() => vi.useRealTimers());

it('greets first, processes an action, and waits for goodbye playback before closing', async () => {
  const { call, api, model, transport, event } = await fixture();
  expect(model.say).toHaveBeenCalledWith(expect.stringContaining('Good morning'), { tools: false });
  call?.audio(Buffer.alloc(16));
  expect(model.audio).not.toHaveBeenCalled();
  await event({ type: 'response', calls: [] });
  call?.audio(Buffer.alloc(16));
  expect(model.audio).toHaveBeenCalled();
  await event({ type: 'speech' });
  expect(transport.clear).toHaveBeenCalled();
  await event({ type: 'response', calls: [{ id: 'tool', name: 'lookup', input: {} }] });
  expect(model.toolResult).toHaveBeenCalledWith('tool', { outcome: 'done' });
  await event({ type: 'response', calls: [{ id: 'end', name: 'end', input: {} }] });
  expect(model.say).toHaveBeenLastCalledWith(expect.stringContaining('goodbye'), {
    tools: false,
    goodbye: true,
  });
  await event({ type: 'response_start' });
  await event({ type: 'audio', pcm: Buffer.alloc(16), item: 'old-output' });
  await event({ type: 'response', calls: [] });
  expect(transport.mark).not.toHaveBeenCalledWith('goodbye');
  expect(transport.play).not.toHaveBeenCalled();
  await event({ type: 'response_start', goodbye: true });
  await event({ type: 'audio', pcm: Buffer.alloc(16), item: 'goodbye-output' });
  expect(transport.play).toHaveBeenCalledWith(Buffer.alloc(16), 'goodbye-output');
  await event({ type: 'goodbye' });
  expect(api.action).toHaveBeenCalledTimes(1);
  expect(transport.mark).toHaveBeenCalledWith('goodbye');
  expect(transport.close).not.toHaveBeenCalled();
  call?.played('goodbye');
  expect(transport.close).toHaveBeenCalledTimes(1);
  await event({ type: 'summary', text: 'The customer asked a question. The agent helped.' });
  expect(api.finish).toHaveBeenCalledWith(
    'id',
    'conv',
    expect.objectContaining({ outcome: 'answered' }),
  );
});

it('tells the model about an interruption only when a reply was cut off', async () => {
  const { event, model, transport } = await fixture();
  await event({ type: 'response', calls: [] });
  await event({ type: 'speech' });
  expect(transport.clear).toHaveBeenCalledTimes(1);
  expect(model.interrupt).not.toHaveBeenCalled();
  transport.clear.mockReturnValueOnce({ item: 'reply', playedMs: 300 });
  await event({ type: 'speech' });
  expect(model.interrupt).toHaveBeenCalledExactlyOnceWith({ item: 'reply', playedMs: 300 });
  await event({ type: 'lost' });
});

it('returns unknown from a slow action without replaying it', async () => {
  const { api, model, event, call } = await fixture();
  api.action.mockReturnValue(new Promise(() => {}));
  await event({ type: 'response', calls: [] });
  const tool = { id: 'slow', name: 'lookup', input: {} };
  await event({ type: 'response', calls: [tool] });
  await vi.advanceTimersByTimeAsync(60);
  expect(model.toolResult).toHaveBeenCalledWith('slow', { outcome: 'unknown' });
  await event({ type: 'response', calls: [tool] });
  expect(api.action).toHaveBeenCalledTimes(1);
  await call?.stop();
});

it('counts silence after speech, pending actions and playback have ended', async () => {
  const { api, call, event, model, transport } = await fixture(20, 1, 2500);
  await event({ type: 'response', calls: [] });
  await vi.advanceTimersByTimeAsync(1100);
  expect(model.say).toHaveBeenCalledTimes(1);
  const idle = transport.mark.mock.lastCall?.[0];
  if (!idle) throw new Error('Missing greeting playback marker');
  call?.played(idle);
  await event({ type: 'speech' });
  await vi.advanceTimersByTimeAsync(1100);
  expect(model.say).toHaveBeenCalledTimes(1);
  await event({ type: 'speech_end' });
  await event({ type: 'response_start' });
  api.action.mockImplementationOnce(
    () => new Promise((resolve) => setTimeout(() => resolve({ outcome: 'done' }), 2000)),
  );
  await event({ type: 'response', calls: [{ id: 'slow', name: 'lookup', input: {} }] });
  await vi.advanceTimersByTimeAsync(1100);
  expect(model.say).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(900);
  expect(model.say).toHaveBeenCalledTimes(2);
  await event({ type: 'response_start' });
  await event({ type: 'audio', pcm: Buffer.alloc(16) });
  await event({ type: 'response', calls: [] });
  await vi.advanceTimersByTimeAsync(1100);
  expect(model.say).toHaveBeenCalledTimes(2);
  const last = transport.mark.mock.lastCall?.[0];
  if (!last) throw new Error('Missing reply playback marker');
  call?.played(last);
  await vi.advanceTimersByTimeAsync(1000);
  expect(model.say).toHaveBeenLastCalledWith(expect.stringContaining('line has been quiet'), {
    tools: false,
    goodbye: true,
  });
  await event({ type: 'summary', text: '' });
  const stopped = call?.stop();
  await vi.advanceTimersByTimeAsync(100);
  await stopped;
});

it('ends the call at its hard limit and handles a lost API', async () => {
  const { api, event, model, transport } = await fixture(1);
  api.finish.mockRejectedValue(new Error('API offline'));
  await event({ type: 'response', calls: [] });
  await vi.advanceTimersByTimeAsync(900);
  expect(model.say).toHaveBeenLastCalledWith(expect.stringContaining('time limit'), {
    tools: false,
    goodbye: true,
  });
  expect(transport.clear).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(100);
  expect(transport.close).toHaveBeenCalledTimes(1);
  expect(api.finish).toHaveBeenCalledTimes(1);
});

it('ends a call promptly and tells the caller when the greeting is rejected', async () => {
  const { api, event, transport } = await fixture();
  await event({ type: 'response_failed' });
  expect(transport.close).toHaveBeenCalledWith(
    'The agent could not start speaking. Please try again.',
  );
  expect(api.finish).toHaveBeenCalledWith(
    'id',
    'conv',
    expect.objectContaining({ outcome: 'failed' }),
  );
});

it('does not hold a call open when the model returns no greeting', async () => {
  const { api, transport } = await fixture();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(transport.close).toHaveBeenCalledTimes(1);
  expect(api.finish).toHaveBeenCalledWith(
    'id',
    'conv',
    expect.objectContaining({ outcome: 'failed' }),
  );
});

it('lets the person a call was placed to speak first, keeping what they said before the model was ready', async () => {
  const hello = Buffer.from([1, 2, 3, 4]);
  const { model, event, recording } = await fixture(120, 60, 50, true, [hello]);
  expect(model.audio).toHaveBeenCalledExactlyOnceWith(hello);
  expect(recording.input).toHaveBeenCalledExactlyOnceWith(hello);
  await event({ type: 'speech' });
  await vi.advanceTimersByTimeAsync(3000);
  // The model answers speech by itself; Retainer asks for no second opening.
  expect(model.say).not.toHaveBeenCalled();
});

it('opens a placed call itself after two seconds of silence', async () => {
  const { call, model, api } = await fixture(120, 60, 50, true);
  await vi.advanceTimersByTimeAsync(1900);
  expect(model.say).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  expect(model.say).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('Hello, this is the clinic'),
  );
  await call?.stop();
  expect(api.finish).toHaveBeenCalledWith(
    'id',
    'conv',
    expect.objectContaining({ outcome: 'abandoned' }),
  );
});

it('hangs up on a mailbox in silence, with no summary and no saved audio', async () => {
  const { model, event, transport, api, recording } = await fixture(120, 60, 50, true);
  await event({ type: 'speech' });
  await event({
    type: 'response',
    calls: [
      { id: 'vm', name: 'voicemail', input: {} },
      { id: 'book', name: 'book', input: {} },
    ],
  });
  expect(transport.close).toHaveBeenCalledOnce();
  expect(model.say).not.toHaveBeenCalled();
  expect(model.summarize).not.toHaveBeenCalled();
  expect(recording.seal).not.toHaveBeenCalled();
  expect(api.action).not.toHaveBeenCalled();
  expect(api.finish).toHaveBeenCalledExactlyOnceWith(
    'id',
    'conv',
    expect.objectContaining({ outcome: 'voicemail' }),
  );
});
