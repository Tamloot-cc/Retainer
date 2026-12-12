import type { IncomingMessage } from 'node:http';
import type { CustomerRuntimeApi } from '@retainer/shared';
import twilio from 'twilio';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import { EARLY_FRAMES, openCustomerCall } from './call.js';
import { uploadCallRecording } from './recording.js';
import { decodeTwilioAudio, TwilioAudioEncoder } from './twilio-audio.js';

export type TwilioVoice = {
  accountSid: string;
  authToken: string;
  origin: string;
  endCall(callSid: string): Promise<unknown>;
};

const callSid = z.string().regex(/^CA[a-fA-F0-9]{32}$/);
const start = z.object({
  event: z.literal('start'),
  streamSid: z.string().regex(/^MZ[a-fA-F0-9]{32}$/),
  start: z.object({
    accountSid: z.string(),
    streamSid: z.string(),
    callSid,
    mediaFormat: z.object({
      encoding: z.literal('audio/x-mulaw'),
      sampleRate: z.literal(8000),
      channels: z.literal(1),
    }),
    customParameters: z.object({
      id: z.uuid(),
      admission: z.string().max(200),
      // Only an incoming call's TwiML knows its call. Twilio names a placed call here.
      callSid: callSid.optional(),
    }),
  }),
});
const message = z.discriminatedUnion('event', [
  start,
  z.object({
    event: z.literal('media'),
    streamSid: z.string(),
    media: z.object({
      track: z.literal('inbound'),
      payload: z
        .string()
        .min(4)
        .max(4_096)
        .regex(/^[A-Za-z0-9+/]+={0,2}$/),
    }),
  }),
  z.object({
    event: z.literal('mark'),
    streamSid: z.string(),
    mark: z.object({ name: z.string() }),
  }),
  z.object({ event: z.literal('stop'), streamSid: z.string() }),
  z.object({ event: z.literal('connected') }),
  z.object({ event: z.literal('dtmf') }),
]);

export function isTwilioUpgrade(request: IncomingMessage, config: TwilioVoice) {
  if (request.url !== '/twilio' && request.url !== '/twilio/') return false;
  const signature = request.headers['x-twilio-signature'];
  if (typeof signature !== 'string') return false;
  const url = new URL('/twilio', config.origin);
  url.protocol = 'wss:';
  // Twilio signs the public address, never the proxy's internal Host. Some
  // Voice upgrades are signed with a trailing slash.
  return [url.href, `${url.href}/`].some((href) =>
    twilio.validateRequest(config.authToken, signature, href, {}),
  );
}

export function createTwilioVoiceSockets({
  config,
  api,
  connect,
}: {
  config: TwilioVoice;
  api: CustomerRuntimeApi;
  connect: Parameters<typeof openCustomerCall>[0]['connect'];
}) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 16_384 });
  sockets.on('connection', (ws) => {
    let streamSid: string | undefined;
    let call: Awaited<ReturnType<typeof openCustomerCall>>;
    const first = setTimeout(() => ws.close(1008), 5000);
    const send = (event: string, payload?: object) => {
      if (ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ event, streamSid, ...payload }));
    };
    // What is heard while the call is being claimed.
    let early: Buffer[] = [];
    const marks = new Set<string>();
    const encoder = new TwilioAudioEncoder();
    let playingItem: string | undefined;
    let playbackStart = 0;
    let playingMs = 0;

    ws.on('error', () => ws.close());
    ws.on('close', () => {
      clearTimeout(first);
      void call?.stop();
    });
    ws.on('message', (raw, binary) => {
      try {
        if (binary) throw new Error('Expected Twilio JSON');
        const event = message.parse(JSON.parse(raw.toString()));
        if (event.event === 'connected' || event.event === 'dtmf') return;
        if (event.event === 'start') {
          const { start, streamSid: sid } = event;
          const { id, admission, callSid: expected } = start.customParameters;
          const { callSid } = start;
          if (
            streamSid ||
            sid !== start.streamSid ||
            (expected !== undefined && expected !== callSid) ||
            start.accountSid !== config.accountSid
          )
            throw new Error('Unexpected Twilio stream');
          streamSid = sid;
          clearTimeout(first);
          void openCustomerCall({
            id,
            admission,
            callSid,
            api,
            connect,
            record: (token) => uploadCallRecording(api, id, token),
            transport: {
              play(pcm, item) {
                if (ws.bufferedAmount > 256_000) return ws.close(1013);
                if (playingMs === 0 || item !== playingItem) {
                  playbackStart = Math.max(Date.now(), playbackStart + playingMs);
                  playingMs = 0;
                  playingItem = item;
                }
                const encoded = encoder.encode(pcm);
                playingMs += encoded.length / 8;
                if (encoded.length)
                  send('media', { media: { payload: encoded.toString('base64') } });
              },
              clear() {
                // Twilio also acknowledges marks for cleared audio. Those
                // acknowledgements cannot signal playback for this turn.
                marks.clear();
                encoder.reset();
                send('clear');
                const played = Math.floor(
                  Math.max(0, Math.min(playingMs, Date.now() - playbackStart)),
                );
                playbackStart = 0;
                playingMs = 0;
                return played;
              },
              mark(name) {
                marks.add(name);
                send('mark', { mark: { name } });
              },
              close(message) {
                if (ws.readyState !== WebSocket.OPEN) return;
                if (message) {
                  ws.close();
                  return;
                }
                // A successful hangup skips the error message after Connect.
                // Closing the stream also releases the call if the API fails.
                void config.endCall(callSid).then(
                  () => ws.close(),
                  () => ws.close(),
                );
              },
            },
          })
            .then((connected) => {
              call = connected;
              for (const pcm of early) call?.audio(pcm);
              early = [];
              if (ws.readyState !== WebSocket.OPEN) void call?.stop();
            })
            .catch(() => ws.close(1011));
          return;
        }
        if (!streamSid || event.streamSid !== streamSid) throw new Error('Unknown Twilio stream');
        if (event.event === 'media') {
          const pcm = decodeTwilioAudio(Buffer.from(event.media.payload, 'base64'));
          if (call) call.audio(pcm);
          else if (early.length < EARLY_FRAMES) early.push(pcm);
        }
        if (event.event === 'mark' && marks.delete(event.mark.name)) call?.played(event.mark.name);
        if (event.event === 'stop') ws.close();
      } catch {
        ws.close(1008);
      }
    });
  });
  return sockets;
}
