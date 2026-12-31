import {
  type WhatsAppTemplateContent,
  whatsappMessageSid,
  whatsappTemplateContent,
  whatsappTemplateSid,
  whatsappVariables,
} from '@retainer/shared';
import twilio from 'twilio';
import { z } from 'zod';
import { refusalOr, twilioAuthorization } from './twilio.js';
import type { WhatsAppProvider, WhatsAppTextSender } from './whatsapp-transport.js';

export { type WhatsAppProvider, whatsappDispatch } from './whatsapp-transport.js';

const supportedTypes = [
  'twilio/text',
  'twilio/quick-reply',
  'twilio/call-to-action',
  'twilio/card',
  'whatsapp/card',
] as const;

const approvalSchema = z.object({
  whatsapp: z.object({
    name: z.string(),
    status: z.literal('approved'),
    category: z.string(),
    content_type: z.enum(supportedTypes),
  }),
});

const contentSchema = z.object({
  language: z.string(),
  types: z.record(z.string(), z.unknown()),
});
const approvedContentType = z.object({
  title: z.string().optional(),
  body: z.string().optional(),
  header_text: z.string().optional(),
  footer: z.string().optional(),
  subtitle: z.string().optional(),
  media: z.nullish(z.array(z.unknown()).max(0)),
  actions: z
    .array(
      z.object({
        type: z.string().optional(),
        title: z.string().min(1).max(60),
        url: z.string().optional(),
        phone: z.e164().optional(),
      }),
    )
    .nullish(),
});

const placeholders = /{{\s*([1-9][0-9]{0,2})\s*}}/g;
const urlSuffix = /{{\s*([1-9][0-9]{0,2})\s*}}$/;

function approvedUrl(value: string) {
  const prefix = value.replace(urlSuffix, '');
  const isDynamic = prefix !== value;
  const parsed = z.url({ protocol: /^https?$/ }).safeParse(prefix);
  // A variable may extend a path or query value, never the host or port.
  if (
    !parsed.success ||
    /[{}\s\\]/u.test(prefix) ||
    (isDynamic && !/^https?:\/\/[^/?#]+[/?#]/.test(prefix))
  )
    throw new Error('Unsupported WhatsApp button URL');
  const url = new URL(prefix);
  if (url.username || url.password) throw new Error('Unsupported WhatsApp button URL');
  return value;
}

export function parseApprovedTemplate(
  content: unknown,
  approval: unknown,
): WhatsAppTemplateContent {
  const { whatsapp } = approvalSchema.parse(approval);
  if (whatsapp.category.toLowerCase() !== 'utility')
    throw new Error('Template must be approved as Utility');
  const { language, types } = contentSchema.parse(content);
  const type = approvedContentType.parse(types[whatsapp.content_type]);
  const card = whatsapp.content_type === 'twilio/card';
  const buttons = (type.actions ?? []).map(({ type, title, url, phone }) => {
    if (/[{}]/u.test(title)) throw new Error('Unsupported WhatsApp button label');
    // Content API reads of twilio/quick-reply can omit the implicit action type.
    const action =
      type?.toUpperCase() ??
      (whatsapp.content_type === 'twilio/quick-reply' ? 'QUICK_REPLY' : undefined);
    if (action === 'QUICK_REPLY' && !url && !phone) return { type: 'reply', text: title };
    if (action === 'URL' && url && !phone)
      return { type: 'url', text: title, url: approvedUrl(url) };
    if ((action === 'PHONE_NUMBER' || action === 'PHONE') && phone && !url)
      return { type: 'phone', text: title, phone };
    throw new Error('Unsupported WhatsApp template button');
  });
  if (
    buttons.filter((button) => button.type === 'url').length > 2 ||
    buttons.filter((button) => button.type === 'phone').length > 1
  )
    throw new Error('Unsupported WhatsApp template buttons');
  const body = card ? type.title : type.body;
  const footer = card ? type.subtitle : type.footer;
  const text = [body, type.header_text, footer, ...buttons.map((button) => button.url)].join('\n');
  if (/[{}]/u.test(text.replaceAll(placeholders, '')))
    throw new Error('Unsupported WhatsApp placeholder');
  return whatsappTemplateContent.parse({
    name: whatsapp.name,
    language,
    body,
    ...(type.header_text ? { header: type.header_text } : {}),
    ...(footer ? { footer } : {}),
    variables: [...new Set([...text.matchAll(placeholders)].map((match) => match[1]))].sort(
      (a, b) => Number(a) - Number(b),
    ),
    buttons,
  });
}

export function renderWhatsAppTemplate(
  template: WhatsAppTemplateContent,
  variables: Record<string, string>,
) {
  if (
    !whatsappVariables.safeParse(variables).success ||
    Object.keys(variables).length !== template.variables.length ||
    !template.variables.every((key) => Object.hasOwn(variables, key))
  )
    return null;
  for (const button of template.buttons) {
    const key = button.type === 'url' ? button.url.match(urlSuffix)?.[1] : undefined;
    if (key && !/^(?:[A-Za-z0-9._~-]|%[A-Fa-f0-9]{2})+$/.test(variables[key] ?? '')) return null;
  }
  return [template.header, template.body, template.footer]
    .filter(Boolean)
    .join('\n')
    .replaceAll(placeholders, (_, key: string) => variables[key] ?? '');
}

/** What Twilio said as it took a message. */
const accepted = (message: { sid: string; status: string; errorCode: number }) => ({
  messageSid: whatsappMessageSid.parse(message.sid),
  status: message.status,
  ...(message.errorCode ? { errorCode: message.errorCode } : {}),
});

export function twilioTexts(accountSid: string, authToken: string): WhatsAppTextSender {
  const client = twilio(accountSid, authToken, { timeout: 10_000, autoRetry: false });
  return async ({ from, to, body, statusCallback }) => {
    try {
      return accepted(
        await client.messages.create({
          from: `whatsapp:${from}`,
          to: `whatsapp:${to}`,
          body,
          statusCallback,
        }),
      );
    } catch (error) {
      throw refusalOr(error, 'the WhatsApp message');
    }
  };
}

export function twilioTemplates(accountSid: string, authToken: string): WhatsAppProvider {
  const client = twilio(accountSid, authToken, { timeout: 10_000, autoRetry: false });
  async function read(path: string) {
    const response = await fetch(`https://content.twilio.com/v1/Content/${path}`, {
      headers: {
        authorization: twilioAuthorization(accountSid, authToken),
      },
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error('Twilio did not return approved template details');
    return response.json();
  }
  return {
    async lookup(sid) {
      const key = whatsappTemplateSid.parse(sid);
      const [content, approval] = await Promise.all([read(key), read(`${key}/ApprovalRequests`)]);
      return parseApprovedTemplate(content, approval);
    },
    async send({ from, to, sid, variables, statusCallback }) {
      try {
        const message = await client.messages.create({
          from: `whatsapp:${from}`,
          to: `whatsapp:${to}`,
          contentSid: sid,
          statusCallback,
          ...(Object.keys(variables).length ? { contentVariables: JSON.stringify(variables) } : {}),
        });
        return accepted(message);
      } catch (error) {
        throw refusalOr(error, 'the WhatsApp message');
      }
    },
  };
}
