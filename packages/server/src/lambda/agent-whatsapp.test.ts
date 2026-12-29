import { afterEach, expect, it, vi } from 'vitest';
import { handler, hostedWhatsApp } from './agent-whatsapp.js';

const text = {
  messaging_product: 'whatsapp',
  to: '12125550199',
  type: 'text',
  text: { body: 'Hi' },
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('sends through the configured Meta number and preserves a definite refusal', async () => {
  vi.stubEnv('RETAINER_AGENT_WHATSAPP_PHONE_NUMBER_ID', '1234');
  vi.stubEnv('RETAINER_AGENT_WHATSAPP_ACCESS_TOKEN', 'test-token');
  vi.stubEnv('RETAINER_AGENT_WHATSAPP_MESSAGING_ACCOUNT_ID', '5678');
  const failure = { error: { code: 130429 } };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(Response.json(failure, { status: 429 }));
  vi.stubGlobal('fetch', fetch);
  const invoke = vi.fn(async (_name: string, event: Uint8Array) => ({
    StatusCode: 200,
    Payload: Buffer.from(JSON.stringify(await handler(JSON.parse(Buffer.from(event).toString())))),
  }));

  const input = { ...text, messaging_account_id: '9999' };
  await expect(hostedWhatsApp('test-agent-whatsapp', invoke)?.(input)).resolves.toEqual({
    status: 429,
    body: JSON.stringify(failure),
  });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(
    'https://graph.facebook.com/v25.0/1234/messages',
    expect.objectContaining({
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      redirect: 'error',
    }),
  );
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
    ...text,
    messaging_account_id: '5678',
  });
});

it('passes a reaction through', async () => {
  vi.stubEnv('RETAINER_AGENT_WHATSAPP_PHONE_NUMBER_ID', '1234');
  vi.stubEnv('RETAINER_AGENT_WHATSAPP_ACCESS_TOKEN', 'test-token');
  vi.stubEnv('RETAINER_AGENT_WHATSAPP_MESSAGING_ACCOUNT_ID', '5678');
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({}));
  vi.stubGlobal('fetch', fetch);
  const body = {
    messaging_product: 'whatsapp',
    to: '12125550199',
    type: 'reaction',
    reaction: { message_id: 'wamid', emoji: '👍' },
  };
  await expect(handler({ body, deadlineAt: Date.now() + 5000 })).resolves.toMatchObject({
    status: 200,
  });
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject(body);
});

it('refuses stale invocations and caller-selected Graph paths before sending', async () => {
  vi.stubEnv('RETAINER_AGENT_WHATSAPP_PHONE_NUMBER_ID', '1234');
  vi.stubEnv('RETAINER_AGENT_WHATSAPP_ACCESS_TOKEN', 'test-token');
  vi.stubEnv('RETAINER_AGENT_WHATSAPP_MESSAGING_ACCOUNT_ID', '5678');
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);

  await expect(handler({ body: text, deadlineAt: Date.now() - 1 })).rejects.toThrow('deadline');
  await expect(
    handler({ body: text, deadlineAt: Date.now() + 1000, path: '/other/messages' }),
  ).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it('does not retry a send with a lost invocation result', async () => {
  const invoke = vi.fn().mockResolvedValue({ StatusCode: 200, FunctionError: 'Unhandled' });
  await expect(hostedWhatsApp('test-agent-whatsapp', invoke)?.(text)).rejects.toThrow(
    'No result from the WhatsApp sender',
  );
  expect(invoke).toHaveBeenCalledTimes(1);
});
