import { z } from 'zod';
import {
  postWhatsAppMessage,
  type WhatsAppMessageRequest,
} from '../agent-sessions/whatsapp-provider.js';
import { invokeLambda, type LambdaInvoke } from '../worker/lambda-driver.js';

const reply = z.strictObject({ status: z.number().int().min(200).max(599), body: z.string() });
const eventSchema = z.strictObject({
  deadlineAt: z.number().int(),
  body: z.union([
    z.looseObject({
      messaging_product: z.literal('whatsapp'),
      type: z.enum(['text', 'template', 'reaction']),
    }),
    z.strictObject({
      messaging_product: z.literal('whatsapp'),
      status: z.literal('read'),
      message_id: z.string().min(1),
      typing_indicator: z.strictObject({ type: z.literal('text') }).optional(),
    }),
  ]),
});

/** The API and changes function reach the sender through the private Lambda endpoint. */
export function hostedWhatsApp(
  functionName?: string,
  invoke: LambdaInvoke = invokeLambda,
): WhatsAppMessageRequest | undefined {
  if (!functionName) return undefined;
  return async (body) => {
    const deadlineAt = Date.now() + 7000;
    const payload = Buffer.from(JSON.stringify({ deadlineAt, body }));
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new Error('WhatsApp sender deadline elapsed');
    const result = await invoke(functionName, payload, AbortSignal.timeout(remaining));
    if (result.StatusCode !== 200 || result.FunctionError || !result.Payload)
      throw new Error('No result from the WhatsApp sender');
    return reply.parse(JSON.parse(Buffer.from(result.Payload).toString('utf8')));
  };
}

/** IAM-only sender. The event cannot select the host, Graph path or sender ID. */
export async function handler(event: unknown) {
  const { body, deadlineAt } = eventSchema.parse(event);
  const phoneNumberId = process.env.RETAINER_AGENT_WHATSAPP_PHONE_NUMBER_ID;
  const messagingAccountId = process.env.RETAINER_AGENT_WHATSAPP_MESSAGING_ACCOUNT_ID;
  const accessToken = process.env.RETAINER_AGENT_WHATSAPP_ACCESS_TOKEN;
  if (
    !phoneNumberId ||
    !/^\d+$/.test(phoneNumberId) ||
    !messagingAccountId ||
    !/^\d+$/.test(messagingAccountId) ||
    !accessToken
  )
    throw new Error('WhatsApp sender is not configured');
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw new Error('WhatsApp sender deadline elapsed');
  const response = await postWhatsAppMessage(
    phoneNumberId,
    accessToken,
    'type' in body ? { ...body, messaging_account_id: messagingAccountId } : body,
    AbortSignal.timeout(Math.min(remaining, 5000)),
  );
  return { status: response.status, body: await response.text() };
}
