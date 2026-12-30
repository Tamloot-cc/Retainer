import {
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
  body: z.string().min(1).max(1600),
  statusCallback: z.url({ protocol: /^https$/ }),
});
export type WhatsAppTextSender = (
  request: z.infer<typeof whatsappTextDispatch>,
) => Promise<{ messageSid: string; status: string; errorCode?: number }>;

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
