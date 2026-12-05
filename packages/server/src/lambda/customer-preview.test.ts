import { describe, expect, it } from 'vitest';
import { httpCustomerPreview } from '../customer-agents/preview.js';
import type { LambdaInvoke } from '../worker/lambda-driver.js';
import { previewEvent } from './agent.js';
import { lambdaCustomerPreview } from './customer-preview.js';

const job = {
  conversationId: '01a243d6-371e-7b92-b47b-9c0deaed9119',
  admission: 'admission-token',
  text: 'hi',
};
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe('lambdaCustomerPreview', () => {
  it('invokes the agent function with its native preview event and returns the reply', async () => {
    const calls: Array<{ target: string; payload: unknown }> = [];
    const invoke: LambdaInvoke = async (target, payload) => {
      calls.push({ target, payload: JSON.parse(new TextDecoder().decode(payload)) });
      return {
        StatusCode: 200,
        Payload: encode({ result: { status: 'reply_ready', text: 'Hello' } }),
      };
    };
    await expect(lambdaCustomerPreview('retainer-agent', invoke)(job)).resolves.toEqual({
      ok: true,
      result: { status: 'reply_ready', text: 'Hello' },
    });
    expect(calls).toEqual([
      { target: 'retainer-agent', payload: { kind: 'customer-preview', ...job } },
    ]);
    // The function's own parser accepts exactly what the API sends.
    expect(previewEvent(calls[0]?.payload)).toEqual(job);
  });

  it('separates an unreachable runtime from a turn the runtime could not complete', async () => {
    const answer =
      (response: Awaited<ReturnType<LambdaInvoke>>): LambdaInvoke =>
      async () =>
        response;
    const run = (invoke: LambdaInvoke) => lambdaCustomerPreview('retainer-agent', invoke)(job);
    await expect(run(answer({ StatusCode: 200, FunctionError: 'Unhandled' }))).resolves.toEqual({
      ok: false,
      reason: 'unavailable',
    });
    await expect(
      run(answer({ StatusCode: 200, Payload: encode({ error: 'customer_runtime_unavailable' }) })),
    ).resolves.toEqual({ ok: false, reason: 'unavailable' });
    await expect(
      run(answer({ StatusCode: 200, Payload: encode({ error: 'wrong_customer_channel' }) })),
    ).resolves.toEqual({ ok: false, reason: 'failed' });
    await expect(
      run(async () => {
        throw new Error('AccessDenied');
      }),
    ).resolves.toEqual({ ok: false, reason: 'unavailable' });
  });
});

describe('httpCustomerPreview', () => {
  it('posts the turn to the agent container with the runtime credential', async () => {
    const requests: Request[] = [];
    const transport = (async (url: URL, init: RequestInit) => {
      requests.push(new Request(url, init));
      return Response.json({ status: 'reply_ready', text: 'Hello' });
    }) as unknown as typeof fetch;
    await expect(
      httpCustomerPreview('http://agent:4000', 'runtime-secret', transport)(job),
    ).resolves.toEqual({ ok: true, result: { status: 'reply_ready', text: 'Hello' } });
    const [request] = requests;
    expect(request?.url).toBe(`http://agent:4000/customers/${job.conversationId}/run`);
    expect(request?.headers.get('authorization')).toBe('Bearer runtime-secret');
    await expect(request?.json()).resolves.toEqual({ admission: job.admission, text: job.text });
  });

  it('reports a refused turn as failed and a network error as unavailable', async () => {
    const refused = (async () =>
      Response.json(
        { error: 'wrong_customer_channel' },
        { status: 409 },
      )) as unknown as typeof fetch;
    await expect(httpCustomerPreview('http://agent:4000', 's', refused)(job)).resolves.toEqual({
      ok: false,
      reason: 'failed',
    });
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    await expect(httpCustomerPreview('http://agent:4000', 's', down)(job)).resolves.toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });
});
