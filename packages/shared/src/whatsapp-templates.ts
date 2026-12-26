import { z } from 'zod';

export const WHATSAPP_TEMPLATE_CHANNEL = 'whatsapp_template';

export const whatsappTemplateSid = z.string().regex(/^HX[a-fA-F0-9]{32}$/);
export const whatsappMessageSid = z.string().regex(/^(SM|MM)[a-fA-F0-9]{32}$/);
export const whatsappMediaSid = z.string().regex(/^ME[a-fA-F0-9]{32}$/);
export const whatsappVariables = z.record(
  z.string().regex(/^[1-9][0-9]{0,2}$/),
  z
    .string()
    .min(1)
    .max(1024)
    .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
);

export const whatsappTemplateContent = z.strictObject({
  name: z.string().min(1).max(512),
  language: z.string().min(1).max(32),
  body: z.string().min(1).max(4096),
  header: z.string().max(60).optional(),
  footer: z.string().max(60).optional(),
  variables: z.array(z.string().regex(/^[1-9][0-9]{0,2}$/)).max(100),
  buttons: z
    .array(
      z.discriminatedUnion('type', [
        z.strictObject({ type: z.literal('reply'), text: z.string().min(1) }),
        z.strictObject({ type: z.literal('url'), text: z.string().min(1), url: z.string().min(1) }),
        z.strictObject({ type: z.literal('phone'), text: z.string().min(1), phone: z.e164() }),
      ]),
    )
    .max(10),
});
export type WhatsAppTemplateContent = z.infer<typeof whatsappTemplateContent>;
export type WhatsAppTemplate = WhatsAppTemplateContent & { id: string };
export const whatsappDeliveryStatus = z.enum(['accepted', 'sent', 'delivered', 'read', 'failed']);
export type WhatsAppDeliveryStatus = z.infer<typeof whatsappDeliveryStatus>;
