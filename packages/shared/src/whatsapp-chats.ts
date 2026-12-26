import { z } from 'zod';
import type { Actor } from './actor.js';
import type { RecordReference } from './api.js';

/** The WhatsApp page and its chats (docs/specs/whatsapp-page-v0.md §4–§7). */

/** `sent` means that WhatsApp accepted it, not that it arrived. */
export type WhatsAppChatMessageStatus = 'sent' | 'failed' | 'uncertain';

export type WhatsAppChatMessage = {
  id: string;
  /** `in` is from the contact, `out` from the workspace. */
  direction: 'in' | 'out';
  /** Who sent an outgoing message. Null for the contact. */
  author: Actor | null;
  kind: 'text' | 'template' | 'attachment';
  text: string | null;
  /** The labels of a template's buttons. */
  buttons: string[];
  /** The attached file's MIME type. The file itself is not kept. */
  attachment: { type: string | null } | null;
  /** Null for a received message. */
  status: WhatsAppChatMessageStatus | null;
  sentAt: string;
};

export type WhatsAppChat = {
  id: string;
  /** The workspace's number. */
  number: string;
  /** `phone` is null for someone who hides their number, `name` is their WhatsApp profile's. */
  contact: { phone: string | null; name: string | null };
  /** Every record with the contact's number, worked out at each read. */
  records: RecordReference[];
  lastMessage: WhatsAppChatMessage | null;
  lastMessageAt: string;
  /** About how many messages came too fast to save. */
  unsavedMessages: number;
};

export type WhatsAppChatPage = { chats: WhatsAppChat[]; nextCursor: string | null };

/** One chat with a page of its messages, newest first. */
export type WhatsAppChatDetail = {
  chat: WhatsAppChat;
  messages: WhatsAppChatMessage[];
  nextCursor: string | null;
};

export type WhatsAppPageState = {
  on: boolean;
  /**
   * The workspace's WhatsApp numbers, and while the page is on, any other
   * number with chats. `connected` is false once a number left the workspace.
   */
  numbers: { number: string; connected: boolean }[];
  /** Null while nobody has used the switch. */
  changedBy: Actor | null;
  changedAt: string | null;
};

export const setWhatsAppPageSchema = z.strictObject({ on: z.boolean() });

export const whatsAppChatFilters = {
  search: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Part of a name, or of a phone number in any form.'),
  object: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe('Only chats with a record of this object, such as patient.'),
  unmatched: z.boolean().optional().describe('Only chats with nobody in Retainer.'),
  record: z.uuid().optional().describe('Only the chats of this record.'),
  number: z
    .string()
    .min(1)
    .max(40)
    .optional()
    .describe('Only chats on this number of the workspace.'),
};
export type WhatsAppChatFilters = {
  search?: string | undefined;
  object?: string | undefined;
  unmatched?: boolean | undefined;
  record?: string | undefined;
  number?: string | undefined;
};
