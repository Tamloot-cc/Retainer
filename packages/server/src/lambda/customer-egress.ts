import { z } from 'zod';
import { verifyTurnstile } from '../customer-agents/links.js';
import { type CustomerMessageSender, CustomerSendRefused } from '../customer-agents/service.js';
import { twilioWhatsAppSender } from '../customer-agents/twilio.js';
import { invokeLambda, type LambdaInvoke } from '../worker/lambda-driver.js';

/**
 * Customer agents' calls out of the hosted VPC (spec §9). The API and the
 * consolidator run without a route out, so they send WhatsApp replies through
 * Twilio and check Turnstile tokens through this IAM-invoked function. Only it
 * makes the request; the event cannot choose the host, account or secret.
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
      kind: z.literal('turnstile'),
      token: z.string().min(1).max(2048),
      remoteIp: z.string().max(64).optional(),
    }),
  ]),
});

const resultSchema = z.union([
  z.strictObject({ result: z.literal('sent') }),
  z.strictObject({ result: z.literal('refused'), reason: z.string(), retry: z.boolean() }),
  z.strictObject({ result: z.literal('verified'), success: z.boolean() }),
]);
type Result = z.infer<typeof resultSchema>;

export function createCustomerEgressHandler(
  deps: {
    sender?: (accountSid: string, authToken: string) => CustomerMessageSender;
    verify?: typeof verifyTurnstile;
  } = {},
) {
  const sender = deps.sender ?? twilioWhatsAppSender;
  const verify = deps.verify ?? verifyTurnstile;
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
      await sender(
        accountSid,
        authToken,
      )({ from: request.from, to: request.to, body: request.body });
      return { result: 'sent' };
    } catch (error) {
      if (error instanceof CustomerSendRefused)
        return { result: 'refused', reason: error.message, retry: error.retry };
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
) {
  const deadlineAt = Date.now() + DEADLINE_MS;
  const payload = Buffer.from(JSON.stringify({ deadlineAt, request }));
  // One attempt: a lost result might be an accepted send, so never retry here.
  const result = await invoke(functionName, payload, AbortSignal.timeout(DEADLINE_MS));
  if (result.StatusCode !== 200 || result.FunctionError || !result.Payload)
    throw new Error('No result from the customer egress function');
  return resultSchema.parse(JSON.parse(Buffer.from(result.Payload).toString('utf8')));
}

/** The API's and consolidator's side: a WhatsApp sender and a Turnstile check. */
export function hostedCustomerEgress(functionName?: string, invoke: LambdaInvoke = invokeLambda) {
  if (!functionName) return undefined;
  const send: CustomerMessageSender = async (message) => {
    const result = await call(functionName, invoke, { kind: 'whatsapp', ...message });
    if (result.result === 'refused') throw new CustomerSendRefused(result.reason, result.retry);
    if (result.result !== 'sent') throw new Error('Unexpected customer egress result');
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
  return { send, verify };
}
