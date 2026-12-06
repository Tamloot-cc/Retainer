import { describe, expect, it, vi } from 'vitest';
import type { LambdaInvoke } from '../worker/lambda-driver.js';
import { notesMessage } from '../worker/notes-model.js';
import { lambdaNotesPlanTransport } from './notes-plan.js';

const modelUrl = 'https://model.example/v1/messages';

function frame(statusCode: number, body: string) {
  return Buffer.concat([
    Buffer.from(JSON.stringify({ statusCode })),
    Buffer.alloc(8),
    Buffer.from(body),
  ]);
}

describe('hosted recording notes setup', () => {
  it('passes the signed request through Lambda and parses the buffered SSE reply', async () => {
    const output = { notes: [], person: null };
    const messages = [
      {
        type: 'content_block_start',
        content_block: { type: 'text', text: JSON.stringify(output) },
      },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' },
    ];
    const invoke = vi.fn<LambdaInvoke>().mockResolvedValue({
      StatusCode: 200,
      Payload: frame(
        200,
        messages.map((message) => `data: ${JSON.stringify(message)}\n\n`).join(''),
      ),
    });
    const controller = new AbortController();
    const response = await lambdaNotesPlanTransport('retainer-model', invoke)(modelUrl, {
      method: 'POST',
      headers: { 'x-api-key': 'setup-model-token' },
      body: '{"stream":true}',
      signal: controller.signal,
    });
    const [call] = invoke.mock.calls;
    expect(call).toBeDefined();
    if (!call) throw new Error('Expected a model invocation');
    const [target, body, signal] = call;
    expect(target).toBe('retainer-model');
    expect(JSON.parse(Buffer.from(body).toString())).toMatchObject({
      version: '2.0',
      rawPath: '/v1/messages',
      requestContext: { domainName: 'model.example', http: { method: 'POST' } },
      headers: { 'x-api-key': 'setup-model-token' },
      body: '{"stream":true}',
    });
    expect((await notesMessage(response)).output).toEqual(output);
    controller.abort();
    expect(signal.aborted).toBe(true);
  });

  it.each([
    { StatusCode: 200, Payload: frame(429, 'quota') },
    { StatusCode: 200, FunctionError: 'Unhandled', Payload: Buffer.from('{}') },
    { StatusCode: 200, Payload: Buffer.from('unframed reply') },
  ])('rejects failed model calls so mapping can use fixed suggestions', async (result) => {
    const invoke = vi.fn<LambdaInvoke>().mockResolvedValue(result);
    await expect(lambdaNotesPlanTransport('retainer-model', invoke)(modelUrl)).rejects.toThrow();
  });
});
