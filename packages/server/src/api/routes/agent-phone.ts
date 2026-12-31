import {
  customerActionRequest,
  customerFinish,
  readCapped,
  recordingPartSchema,
  sealRecordingSchema,
  twilioCallSid,
  whatsappMediaSid,
  whatsappMessageSid,
} from '@retainer/shared';
import type { Context, Hono } from 'hono';
import twilio from 'twilio';
import { z } from 'zod';
import {
  type AgentCalls,
  agentCallDetectionPath,
  agentCallPath,
  agentCallStatusPath,
} from '../../agents/calls.js';
import { receiveWhatsApp } from '../../agents/inbound.js';
import type { PhoneLine } from '../../agents/phone-line.js';
import { type AgentWhatsApp, agentWhatsAppStatusPath } from '../../agents/whatsapp-send.js';
import { bearerToken } from '../../auth/middleware.js';
import type { Sql } from '../../db/client.js';
import { AppError } from '../../errors.js';
import { idParam, readBody } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';
import type { Recordings } from '../../recordings/service.js';
import {
  customerUnauthorized,
  readAdmission,
  readConversation,
} from '../../voice-agent-runtime/credentials.js';
import { CALL_STATUSES } from '../../voice-agent-runtime/provider.js';
import { streamTwiml } from '../../voice-agent-runtime/twilio.js';
import { twilioDelivery } from '../../voice-agent-runtime/whatsapp-transport.js';

/** A phone number, or a WhatsApp address (`whatsapp:+…`) for WhatsApp calls and messages. */
const address = z.string().regex(/^(?:whatsapp:)?\+[1-9][0-9]{7,14}$/);
const whatsappAddress = z.string().regex(/^whatsapp:\+[1-9][0-9]{7,14}$/);
/** WhatsApp's ID for someone who hides their number: a country, sometimes `ENT`, and the ID. */
const hiddenSender = z.string().regex(/^whatsapp:[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/);
const inbound = z.object({
  AccountSid: z.string(),
  CallSid: twilioCallSid,
  Direction: z.literal('inbound'),
  To: address,
  From: z.string().max(64).optional(),
});
const message = z.object({
  AccountSid: z.string(),
  MessageSid: whatsappMessageSid,
  To: whatsappAddress,
  From: z.union([whatsappAddress, hiddenSender]),
  OriginalRepliedMessageSender: z.string().optional(),
  OriginalRepliedMessageSid: z.string().optional(),
  WaId: z.string().optional(),
  ProfileName: z.string().optional(),
  Body: z.string().max(16_000).default(''),
  NumMedia: z.coerce.number().int().min(0).max(100).default(0),
  // A WhatsApp message carries at most one file.
  MediaUrl0: z.string().max(2048).optional(),
  MediaContentType0: z.string().max(255).optional(),
});

/** A received message from Twilio's form, or nothing for one that is not of this account. */
export function receivedMessage(form: unknown, accountSid: string) {
  const parsed = message.safeParse(form);
  if (!parsed.success || parsed.data.AccountSid !== accountSid)
    throw new AppError(400, 'invalid_request', 'Invalid inbound Twilio message');
  const { To, From, MessageSid, Body, ProfileName } = parsed.data;
  return {
    to: plain(To),
    from: plain(From),
    verifiedPhone:
      parsed.data.WaId && From === `whatsapp:+${parsed.data.WaId}` ? parsed.data.WaId : undefined,
    quotedSid:
      parsed.data.OriginalRepliedMessageSender !== undefined &&
      parsed.data.OriginalRepliedMessageSender !== To
        ? ''
        : parsed.data.OriginalRepliedMessageSid,
    sid: MessageSid,
    body: Body,
    attachment: attachment(parsed.data),
    profileName: ProfileName?.trim().slice(0, 200) || undefined,
    at: new Date(),
  };
}

/** The answer to a message webhook: what is said back is sent on its own. */
export const noReply = (c: Context<AppEnv>) => {
  c.header('Cache-Control', 'no-store');
  return c.body('<?xml version="1.0" encoding="UTF-8"?><Response></Response>', 200, {
    'Content-Type': 'text/xml; charset=utf-8',
  });
};

/** The message's file. One we cannot name still counts as a file, only not one to open. */
function attachment(fields: z.infer<typeof message>) {
  if (!fields.NumMedia) return undefined;
  const [, from, id] = /\/Messages\/([^/]+)\/Media\/([^/]+)$/.exec(fields.MediaUrl0 ?? '') ?? [];
  const type = fields.MediaContentType0?.split(';')[0]?.trim().toLowerCase();
  return {
    ...(from === fields.MessageSid && whatsappMediaSid.safeParse(id).success && { id }),
    ...(type && /^[a-z]+\/[a-z0-9.+-]+$/.test(type) && { type }),
  };
}

const callStatus = z.object({
  AccountSid: z.string(),
  CallSid: twilioCallSid,
  CallStatus: z.enum(CALL_STATUSES),
});
const callDetection = z.object({
  AccountSid: z.string(),
  CallSid: twilioCallSid,
  AnsweredBy: z.string().max(64),
});
/** The conversation a call's callback is about, in the URL Twilio signs. */
const callQuery = z.object({ workspace: z.uuid(), conversation: z.uuid() });

export type Credentials = { accountSid: string; authToken: string };
const plain = (value: string) => value.replace(/^whatsapp:/, '');

/** Reads a form webhook and checks Twilio's signature over exactly these fields. */
export async function signedForm(
  c: Context<AppEnv>,
  path: string,
  origin: string,
  auth: Credentials,
) {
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

export function whatsappStatusWebhook(
  app: Hono<AppEnv>,
  publicOrigin: string,
  credentials: Credentials,
  messages: { receive: (receipt: Parameters<AgentWhatsApp['receive']>[0]) => Promise<unknown> },
  path: string,
) {
  const body = z.object({
    AccountSid: z.string(),
    MessageSid: whatsappMessageSid,
    MessageStatus: z.string().max(64),
    From: whatsappAddress,
    To: whatsappAddress,
    ErrorCode: z
      .string()
      .regex(/^\d{1,10}$/)
      .optional(),
  });
  const query = z.object({ workspace: z.uuid(), action: z.uuid(), nonce: z.uuid() });
  app.post(path, async (c) => {
    const form = body.safeParse(await signedForm(c, path, publicOrigin, credentials));
    const target = query.safeParse(c.req.query());
    if (!form.success || !target.success || form.data.AccountSid !== credentials.accountSid)
      throw new AppError(400, 'invalid_request', 'Invalid Twilio WhatsApp status callback');
    const status = twilioDelivery(form.data.MessageStatus);
    if (status)
      await messages.receive({
        workspace: target.data.workspace,
        actionId: target.data.action,
        nonce: target.data.nonce,
        messageSid: form.data.MessageSid,
        from: plain(form.data.From),
        to: plain(form.data.To),
        status,
        ...(form.data.ErrorCode && { errorCode: form.data.ErrorCode }),
      });
    return c.body(null, 204);
  });
}

type IncomingCall = { to: string; from: string | undefined; callSid: string; whatsapp: boolean };

/** The webhooks of a phone call: one that comes in, and what Twilio reports of one placed here. */
export function callWebhooks(
  app: Hono<AppEnv>,
  publicOrigin: string,
  credentials: Credentials,
  paths: { call: string; status: string; detection: string },
  admit: (
    call: IncomingCall,
  ) => Promise<{ id: string; admission: string; origin?: string | undefined } | null | undefined>,
  calls?: Pick<AgentCalls, 'status' | 'machine'>,
) {
  app.post(paths.call, async (c) => {
    const parsed = inbound.safeParse(await signedForm(c, paths.call, publicOrigin, credentials));
    if (!parsed.success || parsed.data.AccountSid !== credentials.accountSid)
      throw new AppError(400, 'invalid_request', 'Invalid inbound Twilio call');
    const { To, From, CallSid } = parsed.data;
    const admission = await admit({
      to: plain(To),
      from: From && plain(From),
      callSid: CallSid,
      whatsapp: To.startsWith('whatsapp:'),
    });
    let twiml: string;
    if (admission) {
      const url = new URL('/twilio', admission.origin);
      url.protocol = 'wss:';
      twiml = streamTwiml({ ...admission, url: url.href, callSid: CallSid });
    } else {
      const response = new twilio.twiml.VoiceResponse();
      response.say('This line is unavailable right now. Please try again later.');
      response.hangup();
      twiml = response.toString();
    }
    c.header('Cache-Control', 'no-store');
    return c.body(twiml, 200, { 'Content-Type': 'text/xml; charset=utf-8' });
  });

  if (!calls) return;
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
  app.post(paths.status, async (c) => {
    const event = await callback(c, paths.status, callStatus);
    await calls.status(event.workspace, event.conversation, event.CallSid, event.CallStatus);
    return c.body(null, 204);
  });
  app.post(paths.detection, async (c) => {
    const event = await callback(c, paths.detection, callDetection);
    if (event.AnsweredBy.startsWith('machine') || event.AnsweredBy === 'fax')
      await calls.machine(event.workspace, event.conversation, event.CallSid);
    return c.body(null, 204);
  });
}

const messagePath = '/agents/hooks/twilio/message';

/**
 * Twilio’s webhooks for the numbers agents answer (agents-rebuild-step-3 §5.2, §6.3).
 * A message is answered once it is saved, routed and its agent was woken, and
 * never waits for the pause or the run. A failure is an error, so Twilio sends
 * the message again.
 */
export function agentPhoneWebhooks(
  app: Hono<AppEnv>,
  sql: Sql,
  publicOrigin: string,
  credentials: Credentials,
  { whatsapp, calls }: { whatsapp?: AgentWhatsApp | undefined; calls?: AgentCalls | undefined },
) {
  app.post(messagePath, async (c) => {
    const form = await signedForm(c, messagePath, publicOrigin, credentials);
    const prompt = await receiveWhatsApp(sql, receivedMessage(form, credentials.accountSid));
    if (prompt) {
      c.header('Cache-Control', 'no-store');
      return c.body(`<Response><Message>${prompt}</Message></Response>`, 200, {
        'Content-Type': 'text/xml; charset=utf-8',
      });
    }
    return noReply(c);
  });
  if (calls)
    callWebhooks(
      app,
      publicOrigin,
      credentials,
      { call: agentCallPath, status: agentCallStatusPath, detection: agentCallDetectionPath },
      (call) => calls.admit(call),
      calls,
    );
  if (whatsapp)
    whatsappStatusWebhook(app, publicOrigin, credentials, whatsapp, agentWhatsAppStatusPath);
}

/** Where the voice runtime asks about a call. Voice agents answer the same address until step 5's second release. */
export const voiceRuntimePath = '/v1/voice-agents/runtime/conversations/:id';
export const VOICE_BODY_BYTES = 256 * 1024;
export const claimBody = z.strictObject({
  admission: z.string().max(200),
  callSid: twilioCallSid.optional(),
});
export const sealBody = sealRecordingSchema.pick({ parts: true, durationMs: true });

export const voiceToken = (c: Context<AppEnv>) => {
  const token = bearerToken(c.req.header('authorization'));
  if (!token) throw customerUnauthorized();
  return token;
};

/**
 * What the voice runtime asks of an agent's call (agents-rebuild-step-3 §6.4):
 * to start speaking, to use a tool, to keep its recording and to end. A call
 * that is a voice agent's goes on to the routes registered after these.
 */
export function agentCallRoutes(app: Hono<AppEnv>, line: PhoneLine, recordings: Recordings) {
  /** The token of a call this line owns. Nothing for a voice agent's. */
  const owned = async (c: Context<AppEnv>) => {
    const token = voiceToken(c);
    const id = idParam(c);
    return (await line.owns(readConversation(token, id).workspaceId, id)) ? { id, token } : null;
  };
  app.post(`${voiceRuntimePath}/claim`, async (c, next) => {
    const credential = voiceToken(c);
    const body = await readBody(c, claimBody, 1024);
    const { admission, callSid } = body;
    const id = idParam(c);
    if (!(await line.owns(readAdmission(admission, id).workspaceId, id))) {
      // Whoever answers a call that is not ours reads the body again.
      c.req.raw = new Request(c.req.url, {
        method: 'POST',
        headers: c.req.raw.headers,
        body: JSON.stringify(body),
        signal: c.req.raw.signal,
      });
      return next();
    }
    return c.json(await line.claim(id, admission, credential, c.req.raw.signal, callSid));
  });
  app.post(`${voiceRuntimePath}/actions/:name`, async (c, next) => {
    const call = await owned(c);
    if (!call) return next();
    const { key, input } = await readBody(c, customerActionRequest, VOICE_BODY_BYTES);
    return c.json(await line.action(call.id, call.token, c.req.param('name'), key, input));
  });
  app.post(`${voiceRuntimePath}/recording/parts`, async (c, next) => {
    const call = await owned(c);
    if (!call) return next();
    const part = await readBody(c, recordingPartSchema, 1024);
    return c.json(
      await line.recording(call.id, call.token, (tx, row) => recordings.callPart(tx, row, part)),
    );
  });
  app.post(`${voiceRuntimePath}/recording/seal`, async (c, next) => {
    const call = await owned(c);
    if (!call) return next();
    const seal = await readBody(c, sealBody, VOICE_BODY_BYTES);
    return c.json(
      await line.recording(call.id, call.token, (tx, row) => recordings.sealCall(tx, row.id, seal)),
    );
  });
  app.post(`${voiceRuntimePath}/finish`, async (c, next) => {
    const call = await owned(c);
    if (!call) return next();
    const finish = await readBody(c, customerFinish, VOICE_BODY_BYTES);
    return c.json(await line.finish(call.id, call.token, finish));
  });
}
