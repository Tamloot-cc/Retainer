import { createHmac, timingSafeEqual } from 'node:crypto';
import { WHATSAPP_REGISTRATION_ID } from '@retainer/shared';
import { z } from 'zod';

export const WHATSAPP = {
  registration: WHATSAPP_REGISTRATION_ID,
  setup: 'e5469f50-a858-4179-a236-c1614d61f123',
  poll: '78fdf0b8-d198-4200-b56e-31d8034bd789',
  sync: '73e08549-c9ec-4ded-82fa-dd564e56080a',
  cleanup: '39f8f8d9-2e3d-41dd-b702-b1a20be3f501',
  verifier: '4d03ccd4-a11f-4700-adfb-a79e423307a0',
  route: 'messages',
} as const;

export const WHATSAPP_CLEANUP_PROGRESS = 'provider_cleanup_progress';

export const messageEvents = [
  'whatsapp.message.received',
  'whatsapp.message.sent',
  'whatsapp.message.failed',
] as const;
export const providerId = z.string().regex(/^[A-Za-z0-9_.=+-]{1,512}$/);
const direction = z.enum(['inbound', 'outbound']);
export const origin = z.enum(['cloud_api', 'business_app', 'history_sync']);
export const textPayload = z
  .string()
  .refine(
    (body) => !!body.trim() && [...body].length <= 4096,
    'Enter between 1 and 4,096 characters',
  );

export const kapsoMessage = z.looseObject({
  id: providerId,
  type: z.string(),
  timestamp: z.union([z.string().regex(/^\d{1,12}$/), z.number().int()]),
  from: z.string().nullish(),
  to: z.string().nullish(),
  text: z.object({ body: z.string() }).optional(),
  kapso: z.looseObject({
    direction,
    origin: z.string().nullish(),
    status: z.string().optional(),
    phone_number: z.string().nullish(),
    phone_number_id: z.string().nullish(),
    statuses: z
      .array(
        z.object({
          id: z.string(),
          status: z.string(),
          errors: z.array(z.object({ code: z.number().int() })).optional(),
        }),
      )
      .optional(),
  }),
});
export type KapsoMessage = z.infer<typeof kapsoMessage>;
export type Evidence = {
  direction: z.infer<typeof direction>;
  origin?: string;
  counterparty?: string;
  group?: boolean;
  failed?: boolean;
  code?: number;
};

export function providerPhone(raw?: string | null) {
  if (!raw || !/^\+?[1-9]\d{5,14}$/.test(raw)) return undefined;
  return raw.startsWith('+') ? raw : `+${raw}`;
}
export function isGroup(message: KapsoMessage) {
  return Boolean(message.group_id || message.kapso.group_id || message.recipient_type === 'group');
}
export function failureCode(message: KapsoMessage) {
  const codes =
    message.kapso.statuses
      ?.filter((s) => s.id === message.id && s.status === 'failed')
      .flatMap((s) => s.errors?.map((e) => e.code) ?? []) ?? [];
  return codes.includes(131047) ? 131047 : codes.at(0);
}
export function counterparty(message: KapsoMessage) {
  const rawAddress = message.kapso.direction === 'inbound' ? message.from : message.to;
  const address = providerPhone(rawAddress);
  const documented = providerPhone(message.kapso.phone_number);
  if ((rawAddress && !address) || (address && documented && address !== documented))
    return undefined;
  return address ?? documented;
}
const envelope = z.looseObject({
  phone_number_id: providerId,
  message: kapsoMessage,
  conversation: z
    .looseObject({
      phone_number_id: providerId.optional(),
      phone_number: z.string().nullish(),
    })
    .optional(),
});
export function webhookObservation(input: unknown, name: string | undefined, phone?: string) {
  const parsed = envelope.safeParse(input);
  if (!parsed.success || !messageEvents.some((event) => event === name)) return;
  const { message, conversation, ...payload } = parsed.data;
  phone ??= payload.phone_number_id;
  if (
    payload.messages ||
    payload.events ||
    payload.batch ||
    payload.phone_number_id !== phone ||
    (conversation?.phone_number_id && conversation.phone_number_id !== phone) ||
    (message.kapso.phone_number_id && message.kapso.phone_number_id !== phone)
  )
    return;
  const failed = name === 'whatsapp.message.failed';
  if (
    message.kapso.direction !== (name === 'whatsapp.message.received' ? 'inbound' : 'outbound') ||
    failed !== (message.kapso.status === 'failed')
  )
    return;
  const numbers = [
    message.kapso.direction === 'inbound' ? message.from : message.to,
    message.kapso.phone_number,
    conversation?.phone_number,
  ]
    .map(providerPhone)
    .filter((phone) => phone !== undefined);
  const [other] = numbers;
  if (numbers.some((phone) => phone !== other)) return;
  return {
    accountId: phone,
    messageId: message.id,
    evidence: {
      direction: message.kapso.direction,
      origin: message.kapso.origin ?? undefined,
      counterparty: other,
      group: Boolean(conversation?.group_id) || isGroup(message),
      failed,
      code: failed ? failureCode(message) : undefined,
    } satisfies Evidence,
  };
}
export function authenticated(raw: Buffer, signature: string | undefined, secret: string) {
  if (!secret || !signature || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  return timingSafeEqual(
    createHmac('sha256', secret).update(raw).digest(),
    Buffer.from(signature, 'hex'),
  );
}
