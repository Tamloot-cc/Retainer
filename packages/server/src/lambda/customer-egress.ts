import {
  twilioCallSid,
  whatsappMediaSid,
  whatsappMessageSid,
  whatsappTemplateContent,
  whatsappTemplateSid,
} from '@retainer/shared';
import { z } from 'zod';
import {
  type CustomerDialer,
  type CustomerMediaLink,
  type CustomerMessageSender,
  CustomerSendRefused,
  type CustomerTypingSender,
} from '../voice-agent-runtime/provider.js';
import {
  twilioDialer,
  twilioMediaLink,
  twilioTyping,
  twilioWhatsAppSender,
} from '../voice-agent-runtime/twilio.js';
import {
  twilioTemplates,
  twilioTexts,
  type WhatsAppProvider,
  whatsappDispatch,
} from '../voice-agent-runtime/whatsapp-provider.js';
import {
  type WhatsAppTextSender,
  whatsappTextDispatch,
} from '../voice-agent-runtime/whatsapp-transport.js';
import { verifyTurnstile } from '../voice-agents/links.js';
import { invokeLambda, type LambdaInvoke } from '../worker/lambda-driver.js';

/**
 * Voice agents' calls out of the hosted VPC (spec §9). The API and the
 * consolidator run without a route out, so they send WhatsApp replies, show typing, get the
 * address of a file a customer sent, place calls and check Turnstile tokens
 * through this IAM-invoked function. Only it
 * makes the request; the event cannot choose the provider's host, account or secret.
 */
const DEADLINE_MS = 12_000;

const eventSchema = z.strictObject({
  deadlineAt: z.number().int(),
  request: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('whatsapp'),
      from: z.string().regex(/^\+[1-9]\d{6,14}$/),
      to: z.string().regex(/^\+[1-9]\d{6,14}$/),
      body: z.string().min(1).max(4096),
    }),
    z.strictObject({
      kind: z.literal('whatsapp_media'),
      message: whatsappMessageSid,
      media: whatsappMediaSid,
    }),
    z.strictObject({ kind: z.literal('whatsapp_typing'), message: whatsappMessageSid }),
    whatsappDispatch.extend({ kind: z.literal('whatsapp_template_send') }),
    whatsappTextDispatch.extend({ kind: z.literal('whatsapp_text_send') }),
    z.strictObject({ kind: z.literal('whatsapp_template_lookup'), sid: whatsappTemplateSid }),
    z.strictObject({
      kind: z.literal('turnstile'),
      token: z.string().min(1).max(2048),
      remoteIp: z.string().max(64).optional(),
    }),
    z.strictObject({
      kind: z.literal('call'),
      from: z.string().regex(/^\+[1-9]\d{6,14}$/),
      to: z.string().regex(/^\+[1-9]\d{6,14}$/),
      stream: z.strictObject({
        url: z.url({ protocol: /^wss$/ }),
        id: z.uuid(),
        admission: z.string().max(200),
      }),
      callbacks: z.strictObject({
        status: z.url({ protocol: /^https$/ }),
        detection: z.url({ protocol: /^https$/ }).optional(),
      }),
      ringSeconds: z.number().int().min(5).max(120),
      maxSeconds: z.number().int().min(1).max(600),
    }),
    z.strictObject({
      kind: z.literal('end_call'),
      callSid: twilioCallSid,
    }),
  ]),
});

const resultSchema = z.union([
  z.strictObject({ result: z.literal('sent') }),
  z.strictObject({ result: z.literal('typing') }),
  z.strictObject({ result: z.literal('whatsapp_media'), url: z.url({ protocol: /^https$/ }) }),
  z.strictObject({ result: z.literal('whatsapp_template'), content: whatsappTemplateContent }),
  z.strictObject({
    result: z.literal('whatsapp_submitted'),
    messageSid: whatsappMessageSid,
    status: z.string(),
    errorCode: z.number().optional(),
  }),
  z.strictObject({
    result: z.literal('refused'),
    reason: z.string(),
    retry: z.boolean(),
    code: z.number().optional(),
  }),
  z.strictObject({ result: z.literal('placed'), callSid: z.string() }),
  z.strictObject({ result: z.literal('ended') }),
  z.strictObject({ result: z.literal('verified'), success: z.boolean() }),
]);
type Result = z.infer<typeof resultSchema>;

export function createCustomerEgressHandler(
  deps: {
    sender?: (accountSid: string, authToken: string) => CustomerMessageSender;
    verify?: typeof verifyTurnstile;
    dialer?: (accountSid: string, authToken: string) => CustomerDialer;
    media?: (accountSid: string, authToken: string) => CustomerMediaLink;
    typing?: (accountSid: string, authToken: string) => CustomerTypingSender;
    templates?: (accountSid: string, authToken: string) => WhatsAppProvider;
    texts?: (accountSid: string, authToken: string) => WhatsAppTextSender;
  } = {},
) {
  const sender = deps.sender ?? twilioWhatsAppSender;
  const verify = deps.verify ?? verifyTurnstile;
  const dialer = deps.dialer ?? twilioDialer;
  const media = deps.media ?? twilioMediaLink;
  const typing = deps.typing ?? twilioTyping;
  const templates = deps.templates ?? twilioTemplates;
  const texts = deps.texts ?? twilioTexts;
  return async (event: unknown): Promise<Result> => {
    const { request, deadlineAt } = eventSchema.parse(event);
    if (deadlineAt - Date.now() <= 0) throw new Error('Customer egress deadline elapsed');
    if (request.kind === 'turnstile') {
      const secret = process.env.RETAINER_TURNSTILE_SECRET;
      if (!secret) throw new Error('Turnstile is not configured');
      return { result: 'verified', success: await verify(secret, request.token, request.remoteIp) };
    }
    const accountSid = process.env.RETAINER_TWILIO_ACCOUNT_SID;
    const authToken = process.env.RETAINER_TWILIO_AUTH_TOKEN;
    if (!accountSid || !authToken) throw new Error('Twilio is not configured');
    try {
      if (request.kind === 'whatsapp_media') {
        const { kind: _, ...file } = request;
        return { result: 'whatsapp_media', url: await media(accountSid, authToken)(file) };
      }
      if (request.kind === 'whatsapp_typing') {
        await typing(accountSid, authToken)(request.message, deadlineAt);
        return { result: 'typing' };
      }
      if (request.kind === 'whatsapp_template_lookup')
        return {
          result: 'whatsapp_template',
          content: await templates(accountSid, authToken).lookup(request.sid),
        };
      if (request.kind === 'whatsapp_text_send') {
        const { kind: _, ...message } = request;
        return {
          result: 'whatsapp_submitted',
          ...(await texts(accountSid, authToken)(message)),
        };
      }
      if (request.kind === 'whatsapp_template_send') {
        const { kind: _, ...message } = request;
        return {
          result: 'whatsapp_submitted',
          ...(await templates(accountSid, authToken).send(message)),
        };
      }
      if (request.kind === 'end_call') {
        await dialer(accountSid, authToken).end(request.callSid);
        return { result: 'ended' };
      }
      if (request.kind === 'call') {
        const { kind: _, ...call } = request;
        return { result: 'placed', ...(await dialer(accountSid, authToken).place(call)) };
      }
      await sender(
        accountSid,
        authToken,
      )({ from: request.from, to: request.to, body: request.body });
      return { result: 'sent' };
    } catch (error) {
      if (error instanceof CustomerSendRefused)
        return {
          result: 'refused',
          reason: error.message,
          retry: error.retry,
          ...(error.code && { code: error.code }),
        };
      // Anything else may have been sent: the caller records it as uncertain.
      throw error;
    }
  };
}

export const handler = createCustomerEgressHandler();

async function call(
  functionName: string,
  invoke: LambdaInvoke,
  request: z.infer<typeof eventSchema>['request'],
  deadlineAt = Date.now() + DEADLINE_MS,
) {
  const payload = Buffer.from(JSON.stringify({ deadlineAt, request }));
  // One attempt: a lost result might be an accepted send, so never retry here.
  const result = await invoke(
    functionName,
    payload,
    AbortSignal.timeout(Math.max(0, deadlineAt - Date.now())),
  );
  if (result.StatusCode !== 200 || result.FunctionError || !result.Payload)
    throw new Error('No result from the customer egress function');
  return resultSchema.parse(JSON.parse(Buffer.from(result.Payload).toString('utf8')));
}

/** The callers' side: a WhatsApp sender, a dialer and a Turnstile check. */
export function hostedCustomerEgress(functionName?: string, invoke: LambdaInvoke = invokeLambda) {
  if (!functionName) return undefined;
  const send: CustomerMessageSender = async (message) => {
    const result = await call(functionName, invoke, { kind: 'whatsapp', ...message });
    if (result.result === 'refused') throw new CustomerSendRefused(result.reason, result.retry);
    if (result.result !== 'sent') throw new Error('Unexpected customer egress result');
  };
  const mediaLink: CustomerMediaLink = async (file) => {
    const result = await call(functionName, invoke, { kind: 'whatsapp_media', ...file });
    if (result.result !== 'whatsapp_media') throw new Error('Unexpected customer egress result');
    return result.url;
  };
  const typing: CustomerTypingSender = async (message, deadlineAt) => {
    const request = { kind: 'whatsapp_typing', message } as const;
    const result = await call(functionName, invoke, request, deadlineAt);
    if (result.result !== 'typing') throw new Error('Unexpected customer egress result');
  };
  const verify = async (token: string, remoteIp: string | undefined) => {
    try {
      const result = await call(functionName, invoke, {
        kind: 'turnstile',
        token,
        ...(remoteIp && { remoteIp }),
      });
      return result.result === 'verified' && result.success;
    } catch {
      return false;
    }
  };
  const dialer: CustomerDialer = {
    async place(request) {
      const result = await call(functionName, invoke, { kind: 'call', ...request });
      if (result.result === 'refused')
        throw new CustomerSendRefused(result.reason, result.retry, result.code);
      if (result.result !== 'placed') throw new Error('Unexpected customer egress result');
      return { callSid: result.callSid };
    },
    async end(callSid) {
      await call(functionName, invoke, { kind: 'end_call', callSid });
    },
  };
  const submit = async (request: Parameters<typeof call>[2]) => {
    const result = await call(functionName, invoke, request);
    if (result.result === 'refused')
      throw new CustomerSendRefused(result.reason, result.retry, result.code);
    if (result.result !== 'whatsapp_submitted')
      throw new Error('Unexpected customer egress result');
    const { result: _, ...accepted } = result;
    return accepted;
  };
  const text: WhatsAppTextSender = (request) => submit({ kind: 'whatsapp_text_send', ...request });
  const templates: WhatsAppProvider = {
    async lookup(sid) {
      const result = await call(functionName, invoke, { kind: 'whatsapp_template_lookup', sid });
      if (result.result !== 'whatsapp_template')
        throw new Error('No approved WhatsApp template returned');
      return result.content;
    },
    send: (request) => submit({ kind: 'whatsapp_template_send', ...request }),
  };
  return { send, text, mediaLink, typing, verify, dialer, templates };
}
