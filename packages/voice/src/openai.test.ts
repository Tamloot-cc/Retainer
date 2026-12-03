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

function fixture() {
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

it('retries a follow-up that races an automatic server response without dropping the call', () => {
  const { model, sent, receive, emit } = fixture();
  model.say();
  const first = sent[0];
  if (!first) throw new Error('Missing initial follow-up');
  receive({ type: 'response.created', response: { id: 'automatic' } });
  receive({
    type: 'error',
    error: { code: 'conversation_already_has_active_response', event_id: first.event_id },
  });
  expect(sent).toHaveLength(1);
  receive({ type: 'response.done', response: { id: 'automatic', status: 'completed' } });
  expect(sent.map(({ type }) => type)).toEqual(['response.create', 'response.create']);
  expect(sent[1]?.event_id).not.toBe(first.event_id);
  expect(emit).not.toHaveBeenCalledWith({ type: 'lost' });
});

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
