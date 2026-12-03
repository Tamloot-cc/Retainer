import type { CustomerSession } from '@retainer/shared';
import { expect, it, vi } from 'vitest';
import { type CustomerTextModel, runCustomerReply } from './customer.js';

const session = (): CustomerSession => ({
  instructions: 'Test instructions',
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
const usage = { inputTokens: 2, outputTokens: 1 };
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
