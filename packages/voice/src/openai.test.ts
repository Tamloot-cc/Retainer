import type { EventEmitter } from 'node:events';
import type { CustomerSession } from '@retainer/shared';
import { expect, it, vi } from 'vitest';
import { connectOpenAI } from './openai.js';

type Request = {
  type: string;
  event_id: string;
  response_id?: string;
  response?: { metadata?: Record<string, string> };
};

const sockets = vi.hoisted(() => [] as (EventEmitter & { sent: Request[]; close: () => void })[]);

vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  class Socket extends EventEmitter {
    static OPEN = 1;
    readyState = Socket.OPEN;
    sent: Request[] = [];
    constructor() {
      super();
      sockets.push(this);
    }
    send(value: string) {
      this.sent.push(JSON.parse(value) as Request);
    }
    close() {
      this.readyState = 3;
      this.emit('close');
    }
  }
  return { WebSocket: Socket };
});

function fixture(ready = true) {
  const session: CustomerSession = {
    instructions: 'Answer customer questions.',
    opening: { greeting: 'Hello.' },
    tools: [],
    limits: { deadline: new Date().toISOString(), silenceSeconds: 60, replyLength: 1500, steps: 8 },
    model: { provider: 'openai', model: 'voice-fixture' },
    recording: false,
  };
  const emit = vi.fn();
  const model = connectOpenAI('unused-fixture-key', session, emit);
  const socket = sockets.pop();
  if (!socket) throw new Error('Missing Realtime socket fixture');
  const receive = (event: object) => socket.emit('message', Buffer.from(JSON.stringify(event)));
  if (ready) receive({ type: 'session.updated' });
  return { model, emit, sent: socket.sent, receive };
}

it('holds a tool follow-up until the current voice response completes', () => {
  const { model, sent, receive, emit } = fixture();
  receive({ type: 'response.created', response: { id: 'automatic' } });
  model.say();
  expect(sent).toEqual([]);
  receive({ type: 'response.done', response: { id: 'automatic', status: 'completed' } });
  expect(sent.map(({ type }) => type)).toEqual(['response.create']);
  expect(emit).not.toHaveBeenCalledWith({ type: 'lost' });
});

it.each(['before', 'after'])(
  'retries a follow-up when the provider reports overlap %s the automatic response ends',
  (order) => {
    const { model, sent, receive, emit } = fixture();
    model.say();
    const first = sent[0];
    if (!first) throw new Error('Missing initial follow-up');
    receive({ type: 'response.created', response: { id: 'automatic' } });
    const finish = { type: 'response.done', response: { id: 'automatic', status: 'completed' } };
    if (order === 'after') receive(finish);
    receive({
      type: 'error',
      error: { code: 'conversation_already_has_active_response', event_id: first.event_id },
    });
    if (order === 'before') {
      expect(sent).toHaveLength(1);
      receive(finish);
    }
    expect(sent.map(({ type }) => type)).toEqual(['response.create', 'response.create']);
    expect(sent[1]?.event_id).not.toBe(first.event_id);
    expect(emit).not.toHaveBeenCalledWith({ type: 'lost' });
  },
);

it('cancels an active reply and waits for its end before generating the goodbye', () => {
  const { model, sent, receive, emit } = fixture();
  receive({ type: 'response.created', response: { id: 'returning' } });
  model.say();
  model.say('Say goodbye.', { tools: false, goodbye: true });
  expect(sent).toEqual([
    expect.objectContaining({ type: 'response.cancel', response_id: 'returning' }),
  ]);
  receive({ type: 'response.done', response: { id: 'returning', status: 'cancelled' } });
  expect(emit).not.toHaveBeenCalledWith({ type: 'goodbye' });
  const closing = sent[1];
  expect(closing).toMatchObject({
    type: 'response.create',
    response: { tool_choice: 'none', metadata: { purpose: 'goodbye' } },
  });
  const response = { id: 'closing', metadata: closing?.response?.metadata };
  receive({ type: 'response.created', response });
  expect(emit).toHaveBeenCalledWith({ type: 'response_start', goodbye: true });
  receive({ type: 'response.done', response: { ...response, status: 'completed' } });
  expect(emit).toHaveBeenCalledWith({ type: 'goodbye' });
  expect(emit).not.toHaveBeenCalledWith({ type: 'lost' });
});

it('keeps the goodbye when the prior reply finishes before the cancellation reaches it', () => {
  const { model, sent, receive, emit } = fixture();
  receive({ type: 'response.created', response: { id: 'returning' } });
  model.say('Say goodbye.', { tools: false, goodbye: true });
  const cancel = sent[0];
  if (!cancel) throw new Error('Missing cancellation');
  receive({ type: 'response.done', response: { id: 'returning', status: 'completed' } });
  receive({
    type: 'error',
    error: {
      type: 'invalid_request_error',
      code: 'response_cancel_not_active',
      event_id: cancel.event_id,
    },
  });
  const response = { id: 'closing', metadata: sent[1]?.response?.metadata };
  receive({ type: 'response.created', response });
  receive({ type: 'response.done', response: { ...response, status: 'completed' } });
  expect(emit).toHaveBeenCalledWith({ type: 'goodbye' });
  expect(emit).not.toHaveBeenCalledWith({ type: 'lost' });
});

it('keeps the session usable after a rejected client request', () => {
  const { model, sent, receive, emit } = fixture();
  model.say('First request');
  model.say('Queued request');
  const first = sent[0];
  if (!first) throw new Error('Missing initial request');
  receive({
    type: 'error',
    error: { type: 'invalid_request_error', code: 'invalid_value', event_id: first.event_id },
  });
  expect(sent.map(({ type }) => type)).toEqual(['response.create', 'response.create']);
  expect(emit).not.toHaveBeenCalledWith({ type: 'lost' });
  receive({ type: 'error', error: { type: 'server_error' } });
  expect(emit).toHaveBeenCalledWith({ type: 'lost' });
});

it('reports a failure when the session cannot start', () => {
  const { receive, emit } = fixture(false);
  receive({ type: 'error', error: { type: 'invalid_request_error', code: 'invalid_value' } });
  expect(emit).toHaveBeenCalledWith({ type: 'lost' });
});

it('reports a rejected speech request when no response is waiting to replace it', () => {
  const { model, sent, receive, emit } = fixture();
  model.say('Greet the customer.');
  const eventId = sent[0]?.event_id;
  if (!eventId) throw new Error('Missing greeting request');
  receive({
    type: 'error',
    error: { type: 'invalid_request_error', code: 'invalid_value', event_id: eventId },
  });
  expect(emit).toHaveBeenCalledWith({ type: 'response_failed' });
  expect(emit).not.toHaveBeenCalledWith({ type: 'lost' });
});

it('receives an out-of-band summary while a default conversation reply is active', () => {
  const { model, sent, receive, emit } = fixture();
  receive({ type: 'response.created', response: { id: 'ordinary' } });
  model.summarize([]);
  expect(sent).toEqual([
    expect.objectContaining({
      type: 'response.create',
      response: expect.objectContaining({ conversation: 'none', metadata: { purpose: 'summary' } }),
    }),
  ]);
  const summary = { id: 'summary', metadata: { purpose: 'summary' } };
  receive({ type: 'response.created', response: summary });
  receive({
    type: 'response.done',
    response: {
      ...summary,
      status: 'completed',
      output: [{ type: 'message', content: [{ text: 'The customer asked about hours.' }] }],
    },
  });
  expect(emit).toHaveBeenCalledWith({ type: 'summary', text: 'The customer asked about hours.' });
  expect(emit).not.toHaveBeenCalledWith({ type: 'lost' });
});
