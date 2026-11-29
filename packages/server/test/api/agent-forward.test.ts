import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUNTIME_SECRET } from '../helpers/agent.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';

/**
 * The self-hosted stream forward (agent spec §13): the server passes a chat's
 * stream from the agent container to the client without buffering.
 */
const db = useTestDatabase();
let agent: Server;
let upstream: string;
// How the fake agent sends its second event: not at all (it drops between
// events), cut off partway, or split across two writes and then the drop.
let second: 'none' | 'cut' | 'split' | 'cut-then-end' | 'json' = 'none';
const delta = `data: ${JSON.stringify({ type: 'text-delta', id: 't1', delta: 'Hello' })}\n\n`;

beforeAll(async () => {
  // A fake agent container: one event, then the connection drops mid-turn.
  agent = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (second === 'json') {
        // A refusal: a JSON body with no blank line in it, ended cleanly.
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'turn_running', message: 'another turn is running' }));
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-vercel-ai-ui-message-stream': 'v1',
      });
      res.write(`data: ${JSON.stringify({ type: 'start', messageId: 'm1' })}\n\n`);
      if (second !== 'none') res.write(delta.slice(0, 30));
      setTimeout(() => {
        if (second === 'split') res.write(delta.slice(30));
        // Ended cleanly partway through an event, or the connection drops.
        setTimeout(() => (second === 'cut-then-end' ? res.end() : res.destroy()), 50);
      }, 50);
    });
  });
  await new Promise<void>((resolve) => agent.listen(0, '127.0.0.1', resolve));
  upstream = `http://127.0.0.1:${(agent.address() as AddressInfo).port}`;
});
afterAll(async () => {
  agent.closeAllConnections();
  await new Promise<void>((resolve) => agent.close(() => resolve()));
});

function stream() {
  const t = startTestApp(db, { agent: { runtimeSecret: RUNTIME_SECRET, upstream } });
  return t.app.request('/v1/agent/chats/0b9c8a52-7a39-4b55-9a49-1e7a1f2a3c4d/stream', {
    method: 'POST',
    headers: { authorization: 'Bearer stream-token', 'content-type': 'application/json' },
    body: JSON.stringify({ message: { parts: [{ type: 'text', text: 'Hi' }] } }),
  });
}

describe('the stream forward', () => {
  beforeEach(() => {
    second = 'none';
  });

  it('ends the client stream with an error event when the agent connection drops', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await stream();
    expect(response.status).toBe(200);
    expect(response.headers.get('x-vercel-ai-ui-message-stream')).toBe('v1');
    // Reading to the end succeeds: the stream closes cleanly after the error event.
    const text = await response.text();
    expect(text).toContain('"type":"start"');
    expect(text).toContain('"type":"error"');
    expect(text).toContain('connection to the agent was lost');
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('drops an event the agent was cut off in, so the client can parse the error after it', async () => {
    second = 'cut';
    const response = await stream();
    // What the browser's parser gets: every event is whole JSON, and the error is last.
    expect(await events(response)).toEqual([
      { type: 'start', messageId: 'm1' },
      { type: 'error', errorText: 'connection to the agent was lost' },
    ]);
  });

  it('passes on an event that arrives in two pieces once it is whole', async () => {
    second = 'split';
    const response = await stream();
    expect(await events(response)).toEqual([
      { type: 'start', messageId: 'm1' },
      { type: 'text-delta', id: 't1', delta: 'Hello' },
      { type: 'error', errorText: 'connection to the agent was lost' },
    ]);
  });
});

describe('the stream forward, ending cleanly', () => {
  beforeEach(() => {
    second = 'none';
  });

  it('sends the lost-connection error when the agent ends partway through an event', async () => {
    second = 'cut-then-end';
    expect(await events(await stream())).toEqual([
      { type: 'start', messageId: 'm1' },
      { type: 'error', errorText: 'connection to the agent was lost' },
    ]);
  });

  it('passes on a reply that is not a stream as it is', async () => {
    second = 'json';
    const response = await stream();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      code: 'turn_running',
      message: 'another turn is running',
    });
  });
});

/** The stream's events, each parsed as the UI message stream's JSON. */
async function events(response: Response) {
  const text = await response.text();
  expect(text.endsWith('\n\n')).toBe(true);
  return text
    .split('\n\n')
    .filter(Boolean)
    .map((event) => {
      expect(event.startsWith('data: ')).toBe(true);
      return JSON.parse(event.slice('data: '.length));
    });
}
