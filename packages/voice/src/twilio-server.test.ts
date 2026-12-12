import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { CustomerRuntimeApi, type CustomerSession } from '@retainer/shared';
import twilio from 'twilio';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createBrowserVoiceServer } from './browser-server.js';
import type { VoiceEvent } from './call.js';
import { decodeTwilioAudio, TwilioAudioEncoder } from './twilio-audio.js';

const config = {
  origin: 'https://voice.example.test',
  accountSid: `AC${'a'.repeat(32)}`,
  authToken: 'synthetic-twilio-token',
};
const id = '018ea59c-083b-7cb5-820a-3ea26199c3ac';
const stream = `MZ${'b'.repeat(32)}`;
const call = `CA${'c'.repeat(32)}`;
const startup = {
  event: 'start',
  streamSid: stream,
  start: {
    accountSid: config.accountSid,
    streamSid: stream,
    callSid: call,
    mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 },
    customParameters: { id, admission: 'fake-admission', callSid: call },
  },
};

async function fixture() {
  const session: CustomerSession = {
    instructions: 'Test session',
    model: { provider: 'fake', model: 'fake' },
    recording: false,
    opening: { greeting: 'Hello from the published agent' },
    limits: {
      deadline: new Date(Date.now() + 60_000).toISOString(),
      silenceSeconds: 20,
      replyLength: 1500,
      steps: 8,
    },
    tools: [
      {
        name: 'end',
        description: '',
        effect: 'none',
        end: true,
        parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      },
    ],
  };
  const api = new CustomerRuntimeApi('http://api.example.test', 'runtime-credential');
  const claim = vi
    .spyOn(api, 'claim')
    .mockResolvedValue({ token: 'conversation', turn: 0, session });
  const finish = vi.spyOn(api, 'finish').mockResolvedValue({ outcome: 'answered', eventId: null });
  let emit: (event: VoiceEvent) => void = () => undefined;
  const model = {
    audio: vi.fn(),
    say: vi.fn(),
    toolResult: vi.fn(),
    interrupt: vi.fn(),
    summarize: vi.fn(() => emit({ type: 'summary', text: 'Call complete.' })),
    close: vi.fn(),
  };
  const connect = vi.fn((_session: CustomerSession, events: (event: VoiceEvent) => void) => {
    emit = events;
    return model;
  });
  const endCall = vi.fn().mockResolvedValue(undefined);
  const { server, drain } = createBrowserVoiceServer({
    origins: new Set(),
    api,
    connect,
    twilio: { ...config, endCall },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const socket = (signature?: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/twilio`, {
      headers: signature ? { 'x-twilio-signature': signature } : undefined,
    });
    onTestFinished(() => ws.terminate());
    return ws;
  };
  onTestFinished(drain);
  const signature = twilio.getExpectedTwilioSignature(
    config.authToken,
    'wss://voice.example.test/twilio',
    {},
  );
  return {
    signature,
    endCall,
    socket,
    claim,
    finish,
    model,
    connect,
    emit: (event: VoiceEvent) => emit(event),
  };
}

it('converts μ-law to 24 kHz PCM and preserves samples across output chunks', () => {
  const pcm = decodeTwilioAudio(Buffer.from([0xff, 0x80, 0, 0x7f]));
  const samples = Array.from({ length: pcm.length / 2 }, (_, i) => pcm.readInt16LE(i * 2));
  expect(samples).toEqual([0, 0, 0, 32124, 32124, 32124, -32124, -32124, -32124, 0, 0, 0]);
  const encoder = new TwilioAudioEncoder();
  expect(encoder.encode(pcm.subarray(0, 2))).toEqual(Buffer.alloc(0));
  expect(encoder.encode(pcm.subarray(2))).toEqual(Buffer.from([0xff, 0x80, 0, 0xff]));
});

it('rejects unsigned upgrades and start frames from a different call or account', async () => {
  const f = await fixture();
  const unsigned = f.socket();
  await expect(once(unsigned, 'error')).resolves.toEqual([
    expect.objectContaining({ message: 'Unexpected server response: 403' }),
  ]);
  for (const start of [
    { ...startup.start, callSid: `CA${'d'.repeat(32)}` },
    { ...startup.start, accountSid: `AC${'d'.repeat(32)}` },
  ]) {
    const ws = f.socket(f.signature);
    await once(ws, 'open');
    const closed = once(ws, 'close');
    ws.send(JSON.stringify({ ...startup, start }));
    expect((await closed)[0]).toBe(1008);
  }
  expect(f.claim).not.toHaveBeenCalled();
});

it('streams both audio directions, clears interrupted playback, and hangs up after the goodbye mark', async () => {
  const f = await fixture();
  const ws = f.socket(f.signature);
  await once(ws, 'open');
  const notices: unknown[] = [];
  ws.on('message', (message) => notices.push(JSON.parse(message.toString())));
  const send = (event: string, fields: object = {}) =>
    ws.send(JSON.stringify({ event, streamSid: stream, ...fields }));

  ws.send(JSON.stringify({ event: 'connected' }));
  ws.send(JSON.stringify(startup));
  await vi.waitFor(() => expect(f.connect).toHaveBeenCalledOnce());
  expect(f.claim).toHaveBeenCalledWith(id, 'fake-admission', expect.any(AbortSignal), call);
  f.emit({ type: 'ready' });
  await Promise.resolve();
  expect(f.model.say).toHaveBeenCalledWith(
    expect.stringContaining('Hello from the published agent'),
    {
      tools: false,
    },
  );
  const payload = Buffer.from([0x80, 0xff, 0]).toString('base64');
  f.emit({ type: 'audio', pcm: decodeTwilioAudio(Buffer.from(payload, 'base64')) });
  f.emit({ type: 'response', calls: [] });
  await vi.waitFor(() =>
    expect(notices).toContainEqual({ event: 'media', streamSid: stream, media: { payload } }),
  );
  send('media', { media: { track: 'inbound', payload } });
  await vi.waitFor(() =>
    expect(f.model.audio).toHaveBeenCalledWith(decodeTwilioAudio(Buffer.from(payload, 'base64'))),
  );

  f.emit({ type: 'speech' });
  await vi.waitFor(() => expect(notices).toContainEqual({ event: 'clear', streamSid: stream }));
  f.emit({ type: 'speech_end' });
  f.emit({ type: 'response', calls: [{ id: 'end', name: 'end', input: {} }] });
  await Promise.resolve();
  expect(f.model.say).toHaveBeenLastCalledWith(expect.stringContaining('goodbye'), {
    tools: false,
    goodbye: true,
  });
  f.emit({ type: 'response_start', goodbye: true });
  f.emit({ type: 'audio', pcm: Buffer.alloc(12) });
  f.emit({ type: 'goodbye' });
  await vi.waitFor(() =>
    expect(notices).toContainEqual({ event: 'mark', streamSid: stream, mark: { name: 'goodbye' } }),
  );
  send('mark', { mark: { name: 'idle-1' } });
  expect(f.finish).not.toHaveBeenCalled();
  expect(f.endCall).not.toHaveBeenCalled();
  expect(ws.readyState).toBe(WebSocket.OPEN);
  const closed = once(ws, 'close');
  send('mark', { mark: { name: 'goodbye' } });
  await closed;
  expect(f.endCall).toHaveBeenCalledExactlyOnceWith(call);
  await vi.waitFor(() =>
    expect(f.finish).toHaveBeenCalledExactlyOnceWith(
      id,
      'conversation',
      expect.objectContaining({ outcome: 'answered', summary: 'Call complete.' }),
    ),
  );
});

it('accepts the stream of a call Retainer placed, which names its call only in the start frame', async () => {
  const f = await fixture();
  const ws = f.socket(f.signature);
  await once(ws, 'open');
  const customParameters = { id, admission: 'fake-admission' };
  ws.send(JSON.stringify({ ...startup, start: { ...startup.start, customParameters } }));
  await vi.waitFor(() => expect(f.connect).toHaveBeenCalledOnce());
  f.emit({ type: 'ready' });
  f.emit({ type: 'response_failed' });
  await vi.waitFor(() => expect(f.finish).toHaveBeenCalledOnce());
});
