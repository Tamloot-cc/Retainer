import type { Hono } from 'hono';
import twilio from 'twilio';
import { z } from 'zod';
import type { CustomerConversations } from '../../customer-agents/conversation.js';
import { AppError } from '../../errors.js';
import { readCapped } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';

const path = '/customer-agents/hooks/twilio/call';
const inbound = z.object({
  AccountSid: z.string(),
  CallSid: z.string().regex(/^CA[a-fA-F0-9]{32}$/),
  Direction: z.literal('inbound'),
  To: z.string().regex(/^\+[1-9][0-9]{7,14}$/),
  From: z.string().max(64).optional(),
});

export function customerPhoneWebhook(
  app: Hono<AppEnv>,
  conversations: CustomerConversations,
  publicOrigin: string,
) {
  const credentials = conversations.agents.options.twilio;
  if (!credentials) return;

  app.post(path, async (c) => {
    if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(c.req.header('content-type') ?? ''))
      throw new AppError(400, 'invalid_request', 'Expected a Twilio form webhook');
    const bytes = await readCapped(c.req.raw.body, 16_384);
    if (!bytes) throw new AppError(413, 'quota_exceeded', 'The webhook body is too large');
    const params = new URLSearchParams(Buffer.from(bytes).toString('utf8'));
    const fields = Object.fromEntries(params);
    // Reject duplicate fields instead of allowing different interpretations
    // of the request between the signature validator and the call handler.
    if (params.size !== Object.keys(fields).length)
      throw new AppError(400, 'invalid_request', 'Duplicate Twilio form fields');
    const signature = c.req.header('x-twilio-signature');
    const url = new URL(path, publicOrigin);
    url.search = new URL(c.req.url).search;
    if (!signature || !twilio.validateRequest(credentials.authToken, signature, url.href, fields))
      throw new AppError(403, 'invalid_signature', 'Invalid Twilio signature');

    const parsed = inbound.safeParse(fields);
    if (!parsed.success || parsed.data.AccountSid !== credentials.accountSid)
      throw new AppError(400, 'invalid_request', 'Invalid inbound Twilio call');
    const { To, From, CallSid } = parsed.data;
    const admission = await conversations
      .admitPhone({ to: To, from: From, callSid: CallSid, key: credentials.authToken })
      .catch((error: unknown) => {
        // A lock timeout rolls back the admission. The caller can retry.
        if ((error as { code?: string }).code === '55P03') return null;
        throw error;
      });
    const response = new twilio.twiml.VoiceResponse();
    if (admission) {
      const url = new URL('/twilio', admission.origin);
      url.protocol = 'wss:';
      const stream = response.connect().stream({ url: url.href });
      stream.parameter({ name: 'id', value: admission.id });
      stream.parameter({ name: 'admission', value: admission.admission });
      stream.parameter({ name: 'callSid', value: CallSid });
      response.say('We could not finish this call. Please try again later.');
    } else {
      response.say('This line is unavailable right now. Please try again later.');
    }
    response.hangup();
    c.header('Cache-Control', 'no-store');
    return c.body(response.toString(), 200, { 'Content-Type': 'text/xml; charset=utf-8' });
  });
}
