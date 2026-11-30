import { z } from 'zod';

/** What one Gmail draft or send may hold (extensions-gmail spec, "Drafting and sending"). */
export const GMAIL_COMPOSE_LIMITS = {
  recipients: 50,
  subject: 500,
  body: 50_000,
} as const;

/** A recipient: a Person record, which sends to its primary email, or an address. */
export const gmailRecipientSchema = z.union([
  z.strictObject({ person: z.uuid() }),
  z.strictObject({ email: z.email().max(320) }),
]);
export type GmailRecipient = z.infer<typeof gmailRecipientSchema>;

/** The Gmail tools' input. `replyTo` is an email event in the thread to reply in. */
export const gmailComposeInputSchema = z.strictObject({
  to: z.array(gmailRecipientSchema).min(1).max(GMAIL_COMPOSE_LIMITS.recipients),
  cc: z.array(gmailRecipientSchema).max(GMAIL_COMPOSE_LIMITS.recipients).optional(),
  // A header line: no line breaks, which could smuggle in another header.
  subject: z
    .string()
    .max(GMAIL_COMPOSE_LIMITS.subject)
    .regex(/^[^\r\n]*$/)
    .optional(),
  body: z.string().min(1).max(GMAIL_COMPOSE_LIMITS.body),
  replyTo: z.uuid().optional(),
});
export type GmailComposeInput = z.infer<typeof gmailComposeInputSchema> & {
  action: 'draft' | 'send';
};

/** What Gmail made. A draft also has its draft ID. */
export type GmailComposeResult = {
  draftId?: string;
  messageId: string;
  threadId: string;
  link: string;
};
