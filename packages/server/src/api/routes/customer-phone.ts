import type { Context, Hono } from 'hono';
import twilio from 'twilio';
import { z } from 'zod';
import type { CustomerConversations } from '../../customer-agents/conversation.js';
import type { CustomerLines } from '../../customer-agents/lines.js';
import {
  callDetectionPath,
  callStatusPath,
  type OutboundCalls,
} from '../../customer-agents/outbound.js';
import { AppError } from '../../errors.js';
import { readCapped } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';

const callPath = '/customer-agents/hooks/twilio/call';
const messagePath = '/customer-agents/hooks/twilio/message';
/** A phone number, or a WhatsApp address (`whatsapp:+…`) for WhatsApp calls and messages. */
const address = z.string().regex(/^(?:whatsapp:)?\+[1-9][0-9]{7,14}$/);
const whatsappAddress = z.string().regex(/^whatsapp:\+[1-9][0-9]{7,14}$/);
const inbound = z.object({
  AccountSid: z.string(),
  CallSid: z.string().regex(/^CA[a-fA-F0-9]{32}$/),
  Direction: z.literal('inbound'),
  To: address,
  From: z.string().max(64).optional(),
});
const message = z.object({
  AccountSid: z.string(),
  MessageSid: z.string().regex(/^(?:SM|MM)[a-fA-F0-9]{32}$/),
  To: whatsappAddress,
  From: whatsappAddress,
  Body: z.string().max(16_000).default(''),
  NumMedia: z.coerce.number().int().min(0).max(100).default(0),
});

const callSid = z.string().regex(/^CA[a-fA-F0-9]{32}$/);
const callStatus = z.object({
  AccountSid: z.string(),
  CallSid: callSid,
  CallStatus: z.enum(['completed', 'busy', 'no-answer', 'failed', 'canceled']),
});
const callDetection = z.object({
  AccountSid: z.string(),
  CallSid: callSid,
  AnsweredBy: z.string().max(64),
});
/** The conversation a call's callback is about, in the URL Twilio signs. */
const callQuery = z.object({ workspace: z.uuid(), conversation: z.uuid() });

type Credentials = { accountSid: string; authToken: string };
const plain = (value: string) => value.replace(/^whatsapp:/, '');

/** Reads a form webhook and checks Twilio's signature over exactly these fields. */
async function signedForm(c: Context<AppEnv>, path: string, origin: string, auth: Credentials) {
  if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(c.req.header('content-type') ?? ''))
    throw new AppError(400, 'invalid_request', 'Expected a Twilio form webhook');
  const bytes = await readCapped(c.req.raw.body, 32_768);
  if (!bytes) throw new AppError(413, 'quota_exceeded', 'The webhook body is too large');
  const params = new URLSearchParams(Buffer.from(bytes).toString('utf8'));
  const fields = Object.fromEntries(params);
  // Reject duplicate fields instead of allowing different interpretations
  // of the request between the signature validator and the handler.
  if (params.size !== Object.keys(fields).length)
    throw new AppError(400, 'invalid_request', 'Duplicate Twilio form fields');
  const signature = c.req.header('x-twilio-signature');
  const url = new URL(path, origin);
  url.search = new URL(c.req.url).search;
  if (!signature || !twilio.validateRequest(auth.authToken, signature, url.href, fields))
    throw new AppError(403, 'invalid_signature', 'Invalid Twilio signature');
  return fields;
}

export function customerPhoneWebhook(
  app: Hono<AppEnv>,
  conversations: CustomerConversations,
  lines: CustomerLines,
  publicOrigin: string,
  calls?: OutboundCalls,
) {
  const credentials = conversations.agents.options.twilio;
  if (!credentials) return;

  app.post(callPath, async (c) => {
    const parsed = inbound.safeParse(await signedForm(c, callPath, publicOrigin, credentials));
    if (!parsed.success || parsed.data.AccountSid !== credentials.accountSid)
      throw new AppError(400, 'invalid_request', 'Invalid inbound Twilio call');
    const { To, From, CallSid } = parsed.data;
    const admission = await conversations.admitPhone({
      to: plain(To),
      from: From && plain(From),
      callSid: CallSid,
      key: credentials.authToken,
      whatsapp: To.startsWith('whatsapp:'),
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

  if (calls) {
    const callback = async <T extends { AccountSid: string }>(
      c: Context<AppEnv>,
      path: string,
      schema: z.ZodType<T>,
    ) => {
      const form = schema.safeParse(await signedForm(c, path, publicOrigin, credentials));
      const query = callQuery.safeParse(c.req.query());
      if (!form.success || !query.success || form.data.AccountSid !== credentials.accountSid)
        throw new AppError(400, 'invalid_request', 'Invalid Twilio call callback');
      return { ...form.data, ...query.data };
    };
    app.post(callStatusPath, async (c) => {
      const event = await callback(c, callStatusPath, callStatus);
      await calls.status(event.workspace, event.conversation, event.CallSid, event.CallStatus);
      return c.body(null, 204);
    });
    app.post(callDetectionPath, async (c) => {
      const event = await callback(c, callDetectionPath, callDetection);
      if (event.AnsweredBy.startsWith('machine') || event.AnsweredBy === 'fax')
        await calls.machine(event.workspace, event.conversation, event.CallSid);
      return c.body(null, 204);
    });
  }

  app.post(messagePath, async (c) => {
    const parsed = message.safeParse(await signedForm(c, messagePath, publicOrigin, credentials));
    if (!parsed.success || parsed.data.AccountSid !== credentials.accountSid)
      throw new AppError(400, 'invalid_request', 'Invalid inbound Twilio message');
    const { To, From, MessageSid, Body, NumMedia } = parsed.data;
    // Stored before Twilio is answered, so a retry finds it and changes nothing.
    const filed = await lines.receive({
      to: plain(To),
      from: plain(From),
      sid: MessageSid,
      body: Body,
      media: NumMedia,
    });
    // The reply is sent separately; the webhook answers with no message.
    if (filed) await lines.pump(filed.workspace, filed.conversation);
    c.header('Cache-Control', 'no-store');
    return c.body('<?xml version="1.0" encoding="UTF-8"?><Response></Response>', 200, {
      'Content-Type': 'text/xml; charset=utf-8',
    });
  });
}
