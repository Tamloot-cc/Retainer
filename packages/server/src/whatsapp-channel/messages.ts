import type { Actor } from '@retainer/shared';
import type { Sql } from '../db/client.js';
import { inWorkspace, inWorkspaceTransaction, jsonValue, type Tx } from '../db/tx.js';
import { log } from '../log.js';
import { normalizePhone } from '../records/derive.js';

/**
 * Copies of the messages on a workspace's WhatsApp numbers, for the WhatsApp
 * page (docs/specs/whatsapp-page-v0.md §3). Saving one never throws and never
 * takes long: receiving and answering messages doesn't depend on it.
 */

/** Past this, a sender's messages in one hour are only counted. */
const SAVED_PER_HOUR = 300;
/** How long a caller waits for a copy. */
const SAVE_WAIT_MS = 2000;
/** How long a copy waits for each lock, so all its statements together fit in that time. */
const LOCK_MS = 300;

export type ReceivedMessage = {
  /** The workspace's number. */
  to: string;
  /** The sender's phone number, or WhatsApp's ID for someone who hides it. */
  from: string;
  sid: string;
  body: string;
  profileName?: string | undefined;
  attachment?: { id?: string; type?: string } | undefined;
  at: Date;
};

export type SentMessage = {
  workspace: string;
  from: string;
  to: string;
  /** The sender's own ID for the message, the same when it tries again. */
  key: string;
  author: Actor;
  kind: 'text' | 'template';
  text: string;
  /** The labels of a template's buttons. */
  buttons?: string[];
  status: 'sent' | 'failed' | 'uncertain';
  providerMessageId?: string | undefined;
  at: Date;
};

export function saveReceived(sql: Sql, message: ReceivedMessage): Promise<void> {
  return withoutFailing((limitTime) =>
    sql.begin(async (transaction) => {
      const tx = transaction as unknown as Tx;
      await limitTime(tx);
      const number = address(message.to);
      const [route] = await tx<{ workspace: string | null }[]>`
        select retainer_customer_message_workspace(${number}, ${message.sid}) as workspace`;
      const workspace = route?.workspace;
      if (!workspace) return;
      await inWorkspaceTransaction(tx, workspace, () => receive(tx, workspace, number, message));
    }),
  );
}

async function receive(tx: Tx, workspace: string, number: string, message: ReceivedMessage) {
  const contact = address(message.from);
  await tx`insert into whatsapp_number_chats (workspace_id, number, contact, last_message_at)
    values (${workspace}, ${number}, ${contact}, ${message.at})
    on conflict (workspace_id, number, contact) do nothing`;
  const [chat] = await tx<{ id: string }[]>`select id from whatsapp_number_chats
    where workspace_id = ${workspace} and number = ${number} and contact = ${contact} for update`;
  if (!chat) throw new Error('WhatsApp chat insertion returned no row');
  // The provider may deliver a message again. The chat's lock makes this check final.
  const [prior] = await tx<{ seen: boolean; recent: number }[]>`select
    exists(select 1 from whatsapp_number_messages
      where workspace_id = ${workspace} and key = ${message.sid}) as seen,
    (select count(*)::int from whatsapp_number_messages
      where workspace_id = ${workspace} and chat_id = ${chat.id} and direction = 'in'
        and sent_at > ${message.at}::timestamptz - interval '1 hour') as recent`;
  if (prior?.seen) return;
  const saved = (prior?.recent ?? 0) < SAVED_PER_HOUR;
  if (saved)
    await tx`insert into whatsapp_number_messages
      (workspace_id, chat_id, key, direction, kind, text, media_id, media_type,
        provider_message_id, sent_at)
      values (${workspace}, ${chat.id}, ${message.sid}, 'in',
        ${message.attachment ? 'attachment' : 'text'}, ${message.body.trim() || null},
        ${message.attachment?.id ?? null}, ${message.attachment?.type ?? null},
        ${message.sid}, ${message.at})`;
  await tx`update whatsapp_number_chats set
      last_message_at = greatest(last_message_at, ${message.at}),
      last_inbound_at = greatest(last_inbound_at, ${message.at}),
      contact_name = coalesce(${message.profileName ?? null}, contact_name),
      unsaved_messages = unsaved_messages + ${saved ? 0 : 1}
    where workspace_id = ${workspace} and id = ${chat.id}`;
}

export function saveSent(sql: Sql, message: SentMessage): Promise<void> {
  const { workspace } = message;
  return withoutFailing((limitTime) =>
    inWorkspace(sql, workspace, async (tx) => {
      await limitTime(tx);
      const [chat] = await tx<{ id: string }[]>`insert into whatsapp_number_chats as chat
        (workspace_id, number, contact, last_message_at)
        values (${workspace}, ${address(message.from)}, ${address(message.to)}, ${message.at})
        on conflict (workspace_id, number, contact) do update
          set last_message_at = greatest(chat.last_message_at, excluded.last_message_at)
        returning id`;
      if (!chat) throw new Error('WhatsApp chat insertion returned no row');
      // A later try updates its message, and nothing takes back one that was sent.
      await tx`insert into whatsapp_number_messages as message
        (workspace_id, chat_id, key, direction, author, kind, text, buttons, status,
          provider_message_id, sent_at)
        values (${workspace}, ${chat.id}, ${message.key}, 'out',
          ${tx.json(jsonValue(message.author))}, ${message.kind}, ${message.text},
          ${message.buttons ?? []}, ${message.status}, ${message.providerMessageId ?? null},
          ${message.at})
        on conflict (workspace_id, key) do update set status = excluded.status,
          provider_message_id =
            coalesce(excluded.provider_message_id, message.provider_message_id)
          where message.status <> 'sent'`;
    }),
  );
}

/** One form for each phone number, so a chat is never split. An ID stays as it is. */
const address = (value: string) => (value.startsWith('+') ? normalizePhone(value) : value);

/**
 * Runs a save its caller can't fail or wait long for. The save calls
 * `limitTime` first, so it gives its connection back by the time the caller
 * goes on: a pool may have only one.
 */
async function withoutFailing(save: (limitTime: (tx: Tx) => Promise<void>) => Promise<unknown>) {
  const deadline = Date.now() + SAVE_WAIT_MS;
  const tooLate = () => new Error('it took too long');
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(tooLate()), SAVE_WAIT_MS);
  });
  const limitTime = async (tx: Tx) => {
    // It waited too long for a connection.
    if (Date.now() >= deadline) throw tooLate();
    await tx`select set_config('lock_timeout', ${String(LOCK_MS)}, true),
      set_config('statement_timeout', ${String(SAVE_WAIT_MS / 2)}, true)`;
  };
  try {
    await Promise.race([save(limitTime), late]);
  } catch (error) {
    // The database's own message can quote the text, so only its code is logged.
    const { code } = error as { code?: string };
    log.warn(`Could not save a copy of a WhatsApp message: ${code ?? (error as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}
