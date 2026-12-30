import {
  AGENT_WHATSAPP_TEXT_MAX,
  type WhatsAppDeliveryStatus,
  type WhatsAppTemplateContent,
  whatsappTemplateSid,
  whatsappVariables,
} from '@retainer/shared';
import { z } from 'zod';

export const whatsappDispatch = z.strictObject({
  from: z.e164(),
  to: z.e164(),
  sid: whatsappTemplateSid,
  variables: whatsappVariables,
  statusCallback: z.url({ protocol: /^https$/ }).optional(),
});
export type WhatsAppProvider = {
  lookup(sid: string): Promise<WhatsAppTemplateContent>;
  send(
    request: z.infer<typeof whatsappDispatch>,
  ): Promise<{ messageSid: string; status: string; errorCode?: number }>;
};

/** A free text with the message ID and the callback a template has, for agents. */
export const whatsappTextDispatch = z.strictObject({
  from: z.e164(),
  to: z.e164(),
  body: z.string().min(1).max(AGENT_WHATSAPP_TEXT_MAX),
  statusCallback: z.url({ protocol: /^https$/ }),
});
export type WhatsAppTextSender = (
  request: z.infer<typeof whatsappTextDispatch>,
) => Promise<{ messageSid: string; status: string; errorCode?: number }>;

/** Delivered and failed are alternatives. Read can follow delivered. */
const DELIVERY_RANK = { accepted: 0, sent: 1, delivered: 2, read: 3, failed: 2 } as const;
/** Whether a status is news after the one that is kept. Callbacks come in any order. */
export const deliveryAdvances = (
  prior: WhatsAppDeliveryStatus | undefined,
  next: WhatsAppDeliveryStatus,
) => !prior || (prior !== 'failed' && DELIVERY_RANK[next] > DELIVERY_RANK[prior]);
export const deliveryFailure = (receipt: {
  status: WhatsAppDeliveryStatus;
  errorCode?: string | undefined;
}) =>
  receipt.status !== 'failed'
    ? null
    : receipt.errorCode
      ? `twilio_${receipt.errorCode}`
      : 'delivery_failed';

export function twilioDelivery(status: string): WhatsAppDeliveryStatus | undefined {
  switch (status) {
    case 'accepted':
    case 'queued':
    case 'sending':
    case 'scheduled':
      return 'accepted';
    case 'sent':
    case 'delivered':
    case 'read':
      return status;
    case 'undelivered':
    case 'failed':
    case 'canceled':
      return 'failed';
  }
}

/** The provider took the request but already says the message won't go out. */
export const providerRejected = ({
  status,
  errorCode,
}: Awaited<ReturnType<WhatsAppProvider['send']>>) =>
  !!errorCode || twilioDelivery(status) === 'failed';
