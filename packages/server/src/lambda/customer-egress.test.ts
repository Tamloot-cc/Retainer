import { afterEach, expect, it, vi } from 'vitest';
import { CustomerSendRefused } from '../voice-agent-runtime/provider.js';
import { twilioMediaLink, twilioTyping } from '../voice-agent-runtime/twilio.js';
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

it('hands out a file’s temporary address, and never its bytes or the account', async () => {
  vi.stubEnv('RETAINER_TWILIO_ACCOUNT_SID', 'ACtest');
  vi.stubEnv('RETAINER_TWILIO_AUTH_TOKEN', 'token-of-sixteen-chars');
  const file = { message: `MM${'a'.repeat(32)}`, media: `ME${'b'.repeat(32)}` };
  const signed = 'https://mms.twiliocdn.com/ACtest/file?Signature=x';
  const transport = vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(null, { status: 307, headers: { location: signed } }),
  );
  const invoke = through(
    createCustomerEgressHandler({ media: (sid, token) => twilioMediaLink(sid, token, transport) }),
  );
  const egress = hostedCustomerEgress('retainer-customer-egress', invoke);
  await expect(egress?.mediaLink(file)).resolves.toBe(signed);
  expect(transport).toHaveBeenCalledWith(
    `https://api.twilio.com/2010-04-01/Accounts/ACtest/Messages/${file.message}/Media/${file.media}`,
    expect.objectContaining({ redirect: 'manual' }),
  );
  for (const [status, location] of [
    [307, 'https://files.example.test/file'],
    [307, 'http://mms.twiliocdn.com/file'],
    [404, undefined],
  ] as const) {
    transport.mockResolvedValueOnce(
      new Response(null, { status, headers: location ? { location } : {} }),
    );
    await expect(egress?.mediaLink(file)).rejects.toThrow();
  }
  await expect(egress?.mediaLink({ ...file, media: '../../Calls' })).rejects.toThrow();
});

it('shows typing for one message, and reports a refusal', async () => {
  vi.stubEnv('RETAINER_TWILIO_ACCOUNT_SID', 'ACtest');
  vi.stubEnv('RETAINER_TWILIO_AUTH_TOKEN', 'token-of-sixteen-chars');
  const messageId = `SM${'a'.repeat(32)}`;
  const transport = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    Response.json({ success: true }),
  );
  const egress = hostedCustomerEgress(
    'retainer-customer-egress',
    through(
      createCustomerEgressHandler({ typing: (sid, token) => twilioTyping(sid, token, transport) }),
    ),
  );
  const soon = () => Date.now() + 4_000;
  await expect(egress?.typing(messageId, soon())).resolves.toBeUndefined();
  expect(transport).toHaveBeenCalledWith(
    'https://messaging.twilio.com/v3/Indicators/Typing.json',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ channel: 'WHATSAPP', messageId }),
    }),
  );
  transport.mockResolvedValueOnce(new Response(null, { status: 400 }));
  await expect(egress?.typing(messageId, soon())).rejects.toThrow();
  await expect(egress?.typing('../Messages', soon())).rejects.toThrow();
});

it('never asks for typing after the deadline', async () => {
  vi.stubEnv('RETAINER_TWILIO_ACCOUNT_SID', 'ACtest');
  vi.stubEnv('RETAINER_TWILIO_AUTH_TOKEN', 'token-of-sixteen-chars');
  const typing = vi.fn(async () => {});
  const deliver = through(createCustomerEgressHandler({ typing: () => typing }));
  const egress = hostedCustomerEgress('retainer-customer-egress', async (name, payload) => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return deliver(name, payload);
  });
  const messageId = `SM${'a'.repeat(32)}`;
  await expect(egress?.typing(messageId, Date.now() + 20)).rejects.toThrow();
  expect(typing).not.toHaveBeenCalled();
  // Self-hosted, there is no function in between.
  const transport = vi.fn<typeof fetch>();
  await expect(twilioTyping('ACtest', 'token', transport)(messageId, Date.now())).rejects.toThrow();
  expect(transport).not.toHaveBeenCalled();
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

const call = {
  from: '+972338269770',
  to: '+12125550199',
  stream: {
    url: 'wss://voice.example.test/twilio',
    id: '018ea59c-083b-7cb5-820a-3ea26199c3ac',
    admission: 'admission',
  },
  callbacks: { status: 'https://retainer.example.test/status' },
  ringSeconds: 30,
  maxSeconds: 600,
};

it('places and ends calls, and tells a refusal from a lost answer', async () => {
  vi.stubEnv('RETAINER_TWILIO_ACCOUNT_SID', 'ACtest');
  vi.stubEnv('RETAINER_TWILIO_AUTH_TOKEN', 'token-of-sixteen-chars');
  const callSid = `CA${'a'.repeat(32)}`;
  const place = vi.fn().mockResolvedValueOnce({ callSid });
  place.mockRejectedValueOnce(new CustomerSendRefused('Not allowed', false, 21215));
  place.mockRejectedValueOnce(new Error('socket hang up'));
  const end = vi.fn().mockResolvedValue(undefined);
  const handler = createCustomerEgressHandler({ dialer: () => ({ place, end }) });
  const dialer = hostedCustomerEgress('retainer-customer-egress', through(handler))?.dialer;

  await expect(dialer?.place(call)).resolves.toEqual({ callSid });
  expect(place).toHaveBeenCalledWith(call);
  const refusal = await dialer?.place(call).catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(CustomerSendRefused);
  expect(refusal).toMatchObject({ code: 21215 });
  const lost = await dialer?.place(call).catch((error: unknown) => error);
  expect(lost).toBeInstanceOf(Error);
  expect(lost).not.toBeInstanceOf(CustomerSendRefused);

  await dialer?.end(callSid);
  expect(end).toHaveBeenCalledExactlyOnceWith(callSid);
  await expect(
    handler({
      deadlineAt: Date.now() + 1000,
      request: { kind: 'call', ...call, to: '12125550199' },
    }),
  ).rejects.toThrow();
});

it('looks up and sends only the specified template using the customer egress account', async () => {
  vi.stubEnv('RETAINER_TWILIO_ACCOUNT_SID', 'ACtest');
  vi.stubEnv('RETAINER_TWILIO_AUTH_TOKEN', 'token-of-sixteen-chars');
  const sid = `HX${'d'.repeat(32)}`;
  const messageSid = `MM${'e'.repeat(32)}`;
  const content = {
    name: 'booking',
    language: 'en',
    body: 'See you on {{1}}.',
    variables: ['1'],
    buttons: [],
  };
  const lookup = vi.fn(async () => content);
  const send = vi.fn(async () => ({ messageSid, status: 'queued' }));
  const templates = vi.fn(() => ({ lookup, send }));
  const invoke = through(createCustomerEgressHandler({ templates }));
  const egress = hostedCustomerEgress('retainer-customer-egress', invoke);
  await expect(egress?.templates.lookup(sid)).resolves.toEqual(content);
  expect(lookup).toHaveBeenCalledOnce();
  expect(lookup).toHaveBeenCalledWith(sid);
  expect(templates).toHaveBeenCalledWith('ACtest', 'token-of-sixteen-chars');
  const request = {
    from: message.from,
    to: message.to,
    sid,
    variables: { '1': 'Monday' },
    statusCallback: 'https://retainer.example.test/voice-agents/hooks/twilio/whatsapp-status',
  };
  await expect(egress?.templates.send(request)).resolves.toEqual({ messageSid, status: 'queued' });
  expect(send).toHaveBeenCalledExactlyOnceWith(request);
  await expect(egress?.templates.lookup('https://example.net')).rejects.toThrow();
  expect(lookup).toHaveBeenCalledOnce();
});

it('sends a text with its callback and returns its message ID, a refusal and a lost answer apart', async () => {
  vi.stubEnv('RETAINER_TWILIO_ACCOUNT_SID', 'ACtest');
  vi.stubEnv('RETAINER_TWILIO_AUTH_TOKEN', 'token-of-sixteen-chars');
  const accepted = { messageSid: `SM${'e'.repeat(32)}`, status: 'queued' };
  const send = vi.fn(async () => accepted);
  const texts = vi.fn(() => send);
  const egress = hostedCustomerEgress(
    'retainer-customer-egress',
    through(createCustomerEgressHandler({ texts })),
  );
  const request = {
    ...message,
    statusCallback: 'https://retainer.example.test/agents/hooks/twilio/whatsapp-status?action=1',
  };
  await expect(egress?.text(request)).resolves.toEqual(accepted);
  expect(texts).toHaveBeenCalledWith('ACtest', 'token-of-sixteen-chars');
  expect(send).toHaveBeenCalledExactlyOnceWith(request);

  send.mockRejectedValueOnce(new CustomerSendRefused('Outside the window.', false, 63016));
  await expect(egress?.text(request)).rejects.toBeInstanceOf(CustomerSendRefused);
  send.mockRejectedValueOnce(new Error('socket hang up'));
  const lost = await egress?.text(request).catch((error: unknown) => error);
  expect(lost).toBeInstanceOf(Error);
  expect(lost).not.toBeInstanceOf(CustomerSendRefused);
});
