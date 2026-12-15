import {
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
