import { createServer } from 'node:http';
import { CustomerRuntimeApi } from '@retainer/shared';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import { openCustomerCall } from './call.js';
import { connectOpenAI } from './openai.js';
import { uploadCallRecording } from './recording.js';

const options = z
  .object({
    RETAINER_API_ORIGIN: z.httpUrl(),
    RETAINER_VOICE_RUNTIME_SECRET: z.string().min(32),
    RETAINER_VOICE_ALLOWED_ORIGINS: z.string().min(1),
    OPENAI_API_KEY: z.string().min(1),
    PORT: z.coerce.number().int().min(1).max(65535).default(8789),
  })
  .safeParse(process.env);
if (!options.success)
  throw new Error(
    `Invalid voice configuration: ${options.error.issues.map(({ path }) => path.join('.')).join(', ')}`,
  );
const config = options.data;
const origins = new Set(
  config.RETAINER_VOICE_ALLOWED_ORIGINS.split(',').map((origin) => new URL(origin.trim()).origin),
);
const api = new CustomerRuntimeApi(
  config.RETAINER_API_ORIGIN,
  config.RETAINER_VOICE_RUNTIME_SECRET,
);
const server = createServer((request, response) => {
  if (request.url === '/health') response.writeHead(200).end('ok');
  else response.writeHead(404).end();
});
const sockets = new WebSocketServer({ noServer: true, maxPayload: 32_000 });
const startup = z.strictObject({
  type: z.literal('start'),
  id: z.uuid(),
  admission: z.string().max(200),
});
let draining = false;
server.on('upgrade', (request, socket, head) => {
  if (draining || request.url !== '/browser' || !origins.has(request.headers.origin ?? '')) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit('connection', ws));
});
sockets.on('connection', (ws) => {
  let opened = false;
  let playingMs = 0;
  let playbackStart = 0;
  let playingItem: string | undefined;
  let call: Awaited<ReturnType<typeof openCustomerCall>>;
  const first = setTimeout(() => ws.close(1008), 5000);
  const send = (value: object) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
  };
  ws.on('error', () => ws.close());
  ws.on('close', () => {
    clearTimeout(first);
    void call?.stop();
  });
  ws.on('message', (raw, binary) => {
    const bytes = Array.isArray(raw)
      ? Buffer.concat(raw)
      : raw instanceof ArrayBuffer
        ? Buffer.from(raw)
        : raw;
    if (binary) {
      if (bytes.length % 2 === 0 && bytes.length <= 16_384) call?.audio(bytes);
      return;
    }
    try {
      const message: unknown = JSON.parse(bytes.toString());
      if (!opened) {
        const start = startup.parse(message);
        opened = true;
        clearTimeout(first);
        void openCustomerCall({
          id: start.id,
          admission: start.admission,
          api,
          record: (token) => uploadCallRecording(api, start.id, token),
          connect: (session, event) => connectOpenAI(config.OPENAI_API_KEY, session, event),
          transport: {
            play(pcm, item) {
              if (ws.readyState !== WebSocket.OPEN) return;
              if (playingMs === 0 || item !== playingItem) {
                playbackStart = Math.max(Date.now(), playbackStart + playingMs);
                playingMs = 0;
                playingItem = item;
              }
              playingMs += pcm.length / 48;
              if (ws.bufferedAmount > 512_000) {
                ws.close(1013);
                return;
              }
              ws.send(pcm);
            },
            clear() {
              send({ type: 'clear' });
              const played = Math.max(0, Math.min(playingMs, Date.now() - playbackStart));
              playingMs = 0;
              playbackStart = 0;
              return Math.floor(played);
            },
            mark(name) {
              send({ type: 'mark', name });
            },
            close(message) {
              send({ type: 'close', message });
              ws.close();
            },
          },
        })
          .then((connected) => {
            call = connected;
            if (ws.readyState !== WebSocket.OPEN) void call?.stop();
            else if (call) send({ type: 'ready' });
          })
          .catch(() => ws.close(1011));
      } else if (
        typeof message === 'object' &&
        message &&
        'mark' in message &&
        typeof message.mark === 'string'
      ) {
        call?.played(message.mark);
      }
    } catch {
      ws.close(1008);
    }
  });
});
server.listen(config.PORT);
const drain = () => {
  draining = true;
  server.close();
  sockets.close();
};
process.on('SIGTERM', drain);
process.on('SIGINT', drain);
