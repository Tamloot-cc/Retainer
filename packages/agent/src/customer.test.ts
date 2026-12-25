import type { CustomerSession } from '@retainer/shared';
import { expect, it, vi } from 'vitest';
import { anthropicCustomerModel, type CustomerTextModel, runCustomerReply } from './customer.js';

const session = (): CustomerSession => ({
  instructions: 'Test instructions',
  sharedLength: 0,
  tools: [
    {
      name: 'callback',
      description: 'Make a callback task',
      effect: 'write',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    },
  ],
  opening: { history: [] },
  limits: {
    deadline: new Date(Date.now() + 10_000).toISOString(),
    silenceSeconds: 60,
    replyLength: 1500,
    steps: 8,
  },
  model: { provider: 'fake', model: 'fake' },
  recording: false,
});
const call = { id: 'call-1', name: 'callback', input: {} };
const usage = { inputTokens: 2, cacheReadTokens: 5, cacheWriteTokens: 3, outputTokens: 1 };
const result = { text: '', calls: [call], usage };
const reply = { text: 'I passed your request to the team.', calls: [], usage };

it('runs only the listed actions and shows their results with the reply', async () => {
  const model = vi
    .fn<CustomerTextModel>()
    .mockResolvedValueOnce(result)
    .mockResolvedValueOnce(reply);
  const action = vi.fn().mockResolvedValue({ outcome: 'pending_review' });
  const outcome = await runCustomerReply({
    session: session(),
    model,
    action,
    text: 'Please call back',
    messageId: 'message',
  });
  expect(action).toHaveBeenCalledExactlyOnceWith(
    'callback',
    expect.stringMatching(/^[a-f0-9]{64}$/),
    {},
    expect.any(AbortSignal),
  );
  expect(outcome).toMatchObject({
    status: 'reply_ready',
    text: reply.text,
    actions: [{ name: 'callback', result: { outcome: 'pending_review' } }],
  });
});

it('sends what the agent wrote beside an action, and nothing from a failed attempt', async () => {
  const model = vi
    .fn<CustomerTextModel>()
    .mockResolvedValueOnce({ ...result, text: 'Lost words.', calls: [{ ...call, name: 'gone' }] })
    .mockRejectedValueOnce(new Error('lost model'))
    .mockResolvedValueOnce({ ...result, text: 'Call 101 now.' })
    .mockResolvedValueOnce(reply);
  const outcome = await runCustomerReply({
    session: session(),
    model,
    action: vi.fn().mockResolvedValue({ outcome: 'done' }),
    text: 'My face is swollen',
    messageId: 'message',
  });
  expect(outcome).toMatchObject({
    status: 'reply_ready',
    text: `Call 101 now.\n\n${reply.text}`,
  });
});

it('keeps the final text whole when the agent wrote too much before it', async () => {
  const answer = async (before: string, final: string) => {
    const outcome = await runCustomerReply({
      session: session(),
      model: vi
        .fn<CustomerTextModel>()
        .mockResolvedValueOnce({ ...result, text: before })
        .mockResolvedValueOnce({ ...reply, text: final }),
      action: vi.fn().mockResolvedValue({ outcome: 'refused' }),
      text: 'Book me in',
      messageId: 'message',
    });
    return 'text' in outcome ? outcome.text : '';
  };
  const refused = 'That time was taken.';
  const long = await answer(`First. ${'a'.repeat(3000)}`, refused);
  expect(long).toHaveLength(1500);
  expect(long.startsWith('First.')).toBe(true);
  expect(long.endsWith(`\n\n${refused}`)).toBe(true);
  expect(await answer('Early words.', 'b'.repeat(2000))).toBe('b'.repeat(1500));
});

it('retries before an effect, and fences failures after an effect', async () => {
  const action = vi.fn().mockResolvedValue({ outcome: 'done' });
  const model = vi
    .fn<CustomerTextModel>()
    .mockRejectedValueOnce(new Error('lost model'))
    .mockResolvedValueOnce(result)
    .mockResolvedValueOnce(reply);
  expect(
    (
      await runCustomerReply({
        session: session(),
        model,
        action,
        text: 'callback',
        messageId: 'a',
      })
    ).status,
  ).toBe('reply_ready');
  expect(model).toHaveBeenCalledTimes(3);
  model.mockReset().mockResolvedValueOnce(result).mockRejectedValueOnce(new Error('lost model'));
  expect(
    (
      await runCustomerReply({
        session: session(),
        model,
        action,
        text: 'callback',
        messageId: 'b',
      })
    ).status,
  ).toBe('uncertain');
  expect(model).toHaveBeenCalledTimes(2);
});

it('expires an old message and answers an attachment without calling the model', async () => {
  const model = vi.fn<CustomerTextModel>();
  const input = { session: session(), model, action: vi.fn(), text: '', messageId: 'a' };
  expect((await runCustomerReply({ ...input, receivedAt: Date.now() - 86400_000 })).status).toBe(
    'expired',
  );
  expect(await runCustomerReply({ ...input, attached: true })).toMatchObject({
    status: 'reply_ready',
    text: expect.stringContaining('text'),
  });
  expect(model).not.toHaveBeenCalled();
});

it('caches the shared instructions apart from what is specific to the customer', async () => {
  const bodies: Record<string, unknown>[] = [];
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({
      type: 'message',
      id: 'msg_1',
      model: 'claude-sonnet-5-6',
      role: 'assistant',
      content: [{ type: 'text', text: 'Hello.' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: 7,
        cache_read_input_tokens: 900,
        cache_creation_input_tokens: 40,
        output_tokens: 3,
      },
    });
  });
  try {
    const ask = (over: Partial<CustomerSession>) =>
      anthropicCustomerModel()(
        { ...session(), model: { provider: 'anthropic', model: 'claude-sonnet-5-6' }, ...over },
        [{ role: 'user', text: 'Hi' }],
        AbortSignal.timeout(1000),
      );
    const instructions = 'Shared rules.\n\nIt is now noon.';
    const answer = await ask({ instructions, sharedLength: 'Shared rules.'.length });
    expect(answer.usage).toEqual({
      inputTokens: 7,
      cacheReadTokens: 900,
      cacheWriteTokens: 40,
      outputTokens: 3,
    });
    expect(bodies[0]).toMatchObject({
      cache_control: { type: 'ephemeral' },
      system: [
        { type: 'text', text: 'Shared rules.', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: 'It is now noon.' },
      ],
    });
    // The customer's own part is only cached by the automatic breakpoint at the end.
    expect(JSON.stringify(bodies[0]).match(/"cache_control"/g)).toHaveLength(2);
    // The closing summary runs once, so writing it to the cache would only cost more.
    await ask({ instructions: 'Summarize.', sharedLength: 0, tools: [] });
    expect(JSON.stringify(bodies[1])).not.toContain('cache_control');
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
