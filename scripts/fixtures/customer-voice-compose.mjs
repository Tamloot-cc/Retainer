import { createServer } from 'node:http';
import { CustomerRuntimeApi } from '@retainer/shared';
import { createBrowserVoiceServer } from './dist/browser-server.js';

const {
  RETAINER_API_ORIGIN,
  RETAINER_VOICE_RUNTIME_SECRET,
  RETAINER_VOICE_ALLOWED_ORIGINS,
  RETAINER_VOICE_PUBLIC_ORIGIN,
  RETAINER_TWILIO_ACCOUNT_SID,
  RETAINER_TWILIO_AUTH_TOKEN,
} = process.env;
const api = new CustomerRuntimeApi(RETAINER_API_ORIGIN, RETAINER_VOICE_RUNTIME_SECRET);
const voice = createBrowserVoiceServer({
  origins: new Set([RETAINER_VOICE_ALLOWED_ORIGINS]),
  twilio: {
    origin: RETAINER_VOICE_PUBLIC_ORIGIN,
    accountSid: RETAINER_TWILIO_ACCOUNT_SID,
    authToken: RETAINER_TWILIO_AUTH_TOKEN,
    endCall: async () => {},
  },
  api,
  connect(session, emit) {
    // An agent's call uses a tool, and then the caller hangs up.
    const writes = session.tools.some(({ name }) => name === 'upsert_record');
    let spoken = false;
    queueMicrotask(() => emit({ type: 'ready' }));
    return {
      say() {
        emit({ type: 'audio', pcm: Buffer.alloc(4800, 0x10) });
      },
      audio() {
        if (spoken) return;
        spoken = true;
        emit({ type: 'transcript', role: 'customer', text: 'Goodbye', startMs: 100, endMs: 400 });
        if (writes) {
          const input = { object: 'task', values: { title: 'Call back' } };
          emit({ type: 'actions', actions: [{ id: 'write', name: 'upsert_record', input }] });
          return;
        }
        emit({ type: 'actions', actions: [{ id: 'end-call', name: 'end', input: {} }] });
      },
      results([{ id, result }]) {
        if ((id === 'end-call' || id === 'write') && result.outcome === 'done')
          emit({ type: 'audio', pcm: Buffer.alloc(4800, 0x20) });
      },
      close() {},
      async review() {
        return {
          state: 'over',
          summary: 'The customer said goodbye. The call ended.',
          inputTokens: 10,
          outputTokens: 8,
        };
      },
    };
  },
});
voice.server.listen(8789);

const text = createServer((request, response) => {
  request.resume();
  request.on('end', () => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        id: 'msg_fixture',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5-6',
        content: [{ type: 'text', text: 'The help desk is open today.' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 8 },
      }),
    );
  });
});
text.listen(8790);
process.on('SIGTERM', () => {
  text.close();
  voice.drain();
});
