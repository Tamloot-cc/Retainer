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
// Whether the fake agent stops partway through an event, not between two.
let midEvent = false;

beforeAll(async () => {
  // A fake agent container: one event, then the connection drops mid-turn.
  agent = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-vercel-ai-ui-message-stream': 'v1',
      });
      res.write(`data: ${JSON.stringify({ type: 'start', messageId: 'm1' })}\n\n`);
      if (midEvent) res.write('data: {"type":"text-delta","id":"t1","del');
      setTimeout(() => res.destroy(), 50);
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
    midEvent = false;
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

  it('keeps the error event whole when the agent stops partway through an event', async () => {
    midEvent = true;
    const response = await stream();
    // Each event is the text between blank lines; the cut-off one is dropped by the
    // browser, and the error is still an event of its own.
    const events = (await response.text()).split('\n\n').filter((event) => event.trim());
    expect(events.at(-1)).toBe(
      `data: ${JSON.stringify({ type: 'error', errorText: 'connection to the agent was lost' })}`,
    );
    expect(events.at(-2)).toContain('"del');
  });
});
