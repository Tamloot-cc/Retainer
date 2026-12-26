import type { WhatsAppChatMessage } from '@retainer/shared';
import { after, page } from '../db/pagination.js';
import type { Tx } from '../db/tx.js';
import { likeLiteral } from '../records/query.js';

/**
 * Reads the stored chats and messages. It says nothing of who a contact is in
 * the workspace. A stored contact is a phone number starting with "+", or
 * WhatsApp's ID for someone who hides theirs.
 */

export type StoredChat = {
  id: string;
  number: string;
  /** Null when the contact hides it. */
  phone: string | null;
  contactName: string | null;
  lastMessage: WhatsAppChatMessage | null;
  lastMessageAt: string;
  unsavedMessages: number;
};

export type ChatQuery = {
  number?: string | undefined;
  /** Only these contacts. */
  contacts?: string[] | undefined;
  /** All but these contacts. */
  exceptContacts?: string[] | undefined;
  /** A chat matches by profile name, by digits of a visible number, or by being one of `contacts`. */
  search?: { name: string; digits: string | null; contacts: string[] } | undefined;
  cursor?: string | undefined;
  limit: number;
};

type MessageRow = {
  id: string;
  direction: 'in' | 'out';
  author: WhatsAppChatMessage['author'];
  kind: WhatsAppChatMessage['kind'];
  text: string | null;
  buttons: string[];
  media_type: string | null;
  status: WhatsAppChatMessage['status'];
  sent_at: Date | string;
};
type ChatRow = {
  id: string;
  number: string;
  contact: string;
  contact_name: string | null;
  last_message_at: Date;
  unsaved_messages: number;
  last_message: MessageRow | null;
};

const presentMessage = (row: MessageRow): WhatsAppChatMessage => ({
  id: row.id,
  direction: row.direction,
  author: row.author,
  kind: row.kind,
  text: row.text,
  buttons: row.buttons,
  attachment: row.kind === 'attachment' ? { type: row.media_type } : null,
  status: row.status,
  sentAt: new Date(row.sent_at).toISOString(),
});
const presentChat = (row: ChatRow): StoredChat => ({
  id: row.id,
  number: row.number,
  phone: row.contact.startsWith('+') ? row.contact : null,
  contactName: row.contact_name,
  lastMessage: row.last_message && presentMessage(row.last_message),
  lastMessageAt: row.last_message_at.toISOString(),
  unsavedMessages: row.unsaved_messages,
});

const messageColumns = (tx: Tx) =>
  tx`m.id, m.direction, m.author, m.kind, m.text, m.buttons, m.media_type, m.status, m.sent_at`;
const chatColumns = (tx: Tx) =>
  tx`c.id, c.number, c.contact, c.contact_name, c.last_message_at, c.unsaved_messages,
    (select to_jsonb(last) from (select ${messageColumns(tx)} from whatsapp_number_messages m
      where m.workspace_id = c.workspace_id and m.chat_id = c.id
      order by m.sent_at desc, m.id desc limit 1) last) as last_message`;

/** Newest first. */
export async function listChats(tx: Tx, workspaceId: string, query: ChatQuery) {
  const { number, contacts, exceptContacts, search, cursor, limit } = query;
  const rows = await tx<(ChatRow & { stamp: string })[]>`
    select ${chatColumns(tx)}, c.last_message_at::text as stamp
    from whatsapp_number_chats c
    where c.workspace_id = ${workspaceId}
      ${number === undefined ? tx`` : tx`and c.number = ${number}`}
      ${contacts ? tx`and c.contact = any(${contacts}::text[])` : tx``}
      ${exceptContacts ? tx`and c.contact <> all(${exceptContacts}::text[])` : tx``}
      ${
        search
          ? tx`and (c.contact_name ilike ${`%${likeLiteral(search.name)}%`}
              or c.contact = any(${search.contacts}::text[])
              or ${search.digits ? tx`c.contact like ${`+%${search.digits}%`}` : tx`false`})`
          : tx``
      }
      and ${after(tx, tx`c.last_message_at`, tx`c.id`, cursor, true)}
    order by c.last_message_at desc, c.id desc limit ${limit + 1}`;
  const { items, nextCursor } = page(rows, limit);
  return { chats: items.map(presentChat), nextCursor };
}

export async function getChat(tx: Tx, workspaceId: string, id: string) {
  const [row] = await tx<ChatRow[]>`select ${chatColumns(tx)} from whatsapp_number_chats c
    where c.workspace_id = ${workspaceId} and c.id = ${id}`;
  return row && presentChat(row);
}

/** Newest first, so a message that arrives meanwhile never moves an older page. */
export async function listMessages(
  tx: Tx,
  workspaceId: string,
  chatId: string,
  { cursor, limit }: { cursor?: string | undefined; limit: number },
) {
  const rows = await tx<(MessageRow & { stamp: string })[]>`
    select ${messageColumns(tx)}, m.sent_at::text as stamp from whatsapp_number_messages m
    where m.workspace_id = ${workspaceId} and m.chat_id = ${chatId}
      and ${after(tx, tx`m.sent_at`, tx`m.id`, cursor, true)}
    order by m.sent_at desc, m.id desc limit ${limit + 1}`;
  const { items, nextCursor } = page(rows, limit);
  return { messages: items.map(presentMessage), nextCursor };
}

/** The visible phone numbers of everyone the workspace has a chat with. */
export async function contactPhones(tx: Tx, workspaceId: string): Promise<string[]> {
  const rows = await tx<{ contact: string }[]>`select distinct contact from whatsapp_number_chats
    where workspace_id = ${workspaceId} and contact like '+%'`;
  return rows.map(({ contact }) => contact);
}

/** The workspace numbers that have chats, also those it no longer has. */
export async function chatNumbers(tx: Tx, workspaceId: string): Promise<string[]> {
  const rows = await tx<{ number: string }[]>`select distinct number from whatsapp_number_chats
    where workspace_id = ${workspaceId}`;
  return rows.map(({ number }) => number);
}
