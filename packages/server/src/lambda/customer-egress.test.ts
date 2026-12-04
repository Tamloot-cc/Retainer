import { afterEach, expect, it, vi } from 'vitest';
import { CustomerSendRefused } from '../customer-agents/service.js';
import { createCustomerEgressHandler, hostedCustomerEgress } from './customer-egress.js';

afterEach(() => vi.unstubAllEnvs());

/** An invoke that runs the handler in process, as the Lambda API would. */
function through(handler: (event: unknown) => Promise<unknown>) {
  return vi.fn(async (_name: string, event: Uint8Array) => {
    try {
      const result = await handler(JSON.parse(Buffer.from(event).toString()));
      return { StatusCode: 200, Payload: Buffer.from(JSON.stringify(result)) };
    } catch {
      return { StatusCode: 200, FunctionError: 'Unhandled', Payload: Buffer.from('{}') };
    }
  });
}

const message = { from: '+972338269770', to: '+12125550199', body: 'Hello' };

it('sends with the function’s own Twilio account and keeps a definite refusal', async () => {
  vi.stubEnv('RETAINER_TWILIO_ACCOUNT_SID', 'ACtest');
  vi.stubEnv('RETAINER_TWILIO_AUTH_TOKEN', 'token-of-sixteen-chars');
  const sent = vi.fn().mockResolvedValueOnce(undefined);
  sent.mockRejectedValueOnce(new CustomerSendRefused('Twilio rate limit', true));
  const sender = vi.fn(() => sent);
  const invoke = through(createCustomerEgressHandler({ sender }));
  const egress = hostedCustomerEgress('retainer-customer-egress', invoke);

  await expect(egress?.send(message)).resolves.toBeUndefined();
  expect(sender).toHaveBeenCalledWith('ACtest', 'token-of-sixteen-chars');
  expect(sent).toHaveBeenCalledWith(message);

  const refusal = await egress?.send(message).catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(CustomerSendRefused);
  expect(refusal).toMatchObject({ message: 'Twilio rate limit', retry: true });
});

it('reports a send that may have happened as an error, never a refusal', async () => {
  vi.stubEnv('RETAINER_TWILIO_ACCOUNT_SID', 'ACtest');
  vi.stubEnv('RETAINER_TWILIO_AUTH_TOKEN', 'token-of-sixteen-chars');
  const sent = vi.fn().mockRejectedValue(new Error('socket hang up'));
  const egress = hostedCustomerEgress(
    'retainer-customer-egress',
    through(createCustomerEgressHandler({ sender: () => sent })),
  );
  const error = await egress?.send(message).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(CustomerSendRefused);
});

it('checks Turnstile with the function’s secret and fails closed', async () => {
  vi.stubEnv('RETAINER_TURNSTILE_SECRET', 'turnstile-secret');
  const verify = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const egress = hostedCustomerEgress(
    'retainer-customer-egress',
    through(createCustomerEgressHandler({ verify })),
  );
  await expect(egress?.verify('token', '203.0.113.7')).resolves.toBe(true);
  expect(verify).toHaveBeenCalledWith('turnstile-secret', 'token', '203.0.113.7');
  await expect(egress?.verify('token', undefined)).resolves.toBe(false);

  vi.stubEnv('RETAINER_TURNSTILE_SECRET', '');
  await expect(egress?.verify('token', undefined)).resolves.toBe(false);
});

it('refuses stale events and fields the caller may not choose', async () => {
  vi.stubEnv('RETAINER_TWILIO_ACCOUNT_SID', 'ACtest');
  vi.stubEnv('RETAINER_TWILIO_AUTH_TOKEN', 'token-of-sixteen-chars');
  const sender = vi.fn();
  const handler = createCustomerEgressHandler({ sender });
  const request = { kind: 'whatsapp', ...message };
  await expect(handler({ deadlineAt: Date.now() - 1, request })).rejects.toThrow('deadline');
  await expect(
    handler({ deadlineAt: Date.now() + 1000, request: { ...request, authToken: 'other' } }),
  ).rejects.toThrow();
  await expect(
    handler({ deadlineAt: Date.now() + 1000, request: { ...request, to: 'whatsapp:+1' } }),
  ).rejects.toThrow();
  expect(sender).not.toHaveBeenCalled();
  expect(hostedCustomerEgress(undefined)).toBeUndefined();
});
