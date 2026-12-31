import type { Actor } from '@retainer/shared';
import type { Sql } from '../db/client.js';
import { inWorkspace, inWorkspaceTransaction, jsonValue, type Tx } from '../db/tx.js';
import { log } from '../log.js';
import { normalizePhone } from '../records/derive.js';

/**
 * The messages on a workspace's WhatsApp numbers. For automations they are
 * copies for the WhatsApp page (docs/specs/whatsapp-page-v0.md §3): saving one
 * never throws and never takes long. For agents they are the record itself
 * (docs/specs/agents-rebuild-step-3.md §5.2), saved in the caller's transaction.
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
  quotedSid?: string | undefined;
  verifiedPhone?: string | undefined;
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

/** One chat, locked until the transaction ends. Its messages are written under this lock. */
export type LockedChat = {
  id: string;
  /** The lock made it: nothing was ever said in it. */
  created: boolean;
  lastInboundAt: Date | null;
};

export async function lockChat(
  tx: Tx,
  workspace: string,
  { number, contact, at }: { number: string; contact: string; at: Date },
): Promise<LockedChat> {
  const [made] = await tx`insert into whatsapp_number_chats
      (workspace_id, number, contact, last_message_at)
    values (${workspace}, ${address(number)}, ${address(contact)}, ${at})
    on conflict (workspace_id, number, contact) do nothing returning id`;
  const [chat] = await tx<{ id: string; at: Date | null }[]>`
    select id, last_inbound_at as at from whatsapp_number_chats
    where workspace_id = ${workspace} and number = ${address(number)}
      and contact = ${address(contact)} for update`;
  if (!chat) throw new Error('WhatsApp chat insertion returned no row');
  return { id: chat.id, created: !!made, lastInboundAt: chat.at };
}

/** Takes back a chat that was made for a message that is not sent after all. */
export async function dropEmptyChat(tx: Tx, workspace: string, chatId: string) {
  await tx`delete from whatsapp_number_chats c where c.workspace_id = ${workspace}
    and c.id = ${chatId} and c.last_inbound_at is null and c.unsaved_messages = 0
    and not exists (select 1 from whatsapp_number_messages m
      where m.workspace_id = c.workspace_id and m.chat_id = c.id)`;
}

async function insertReceived(
  tx: Tx,
  workspace: string,
  chatId: string,
  message: ReceivedMessage,
  awaitsLog: boolean,
) {
  // The provider may deliver a message again: it keeps its first row.
  const [saved] = await tx`insert into whatsapp_number_messages
      (workspace_id, chat_id, key, direction, kind, text, media_id, media_type,
        provider_message_id, sent_at, awaits_log)
    values (${workspace}, ${chatId}, ${message.sid}, 'in',
      ${message.attachment ? 'attachment' : 'text'}, ${message.body.trim() || null},
      ${message.attachment?.id ?? null}, ${message.attachment?.type ?? null},
      ${message.sid}, ${message.at}, ${awaitsLog})
    on conflict (workspace_id, key) do nothing returning id`;
  return !!saved;
}

const noteReceived = (
  tx: Tx,
  workspace: string,
  chatId: string,
  message: ReceivedMessage,
  saved: boolean,
) => tx`update whatsapp_number_chats set
    last_message_at = greatest(last_message_at, ${message.at}),
    last_inbound_at = greatest(last_inbound_at, ${message.at}),
    contact_name = coalesce(${message.profileName ?? null}, contact_name),
    unsaved_messages = unsaved_messages + ${saved ? 0 : 1}
  where workspace_id = ${workspace} and id = ${chatId}`;

async function receive(tx: Tx, workspace: string, number: string, message: ReceivedMessage) {
  const chat = await lockChat(tx, workspace, { number, contact: message.from, at: message.at });
  // The chat's lock makes this check final.
  const [prior] = await tx<{ seen: boolean; recent: number }[]>`select
    exists(select 1 from whatsapp_number_messages
      where workspace_id = ${workspace} and key = ${message.sid}) as seen,
    (select count(*)::int from whatsapp_number_messages
      where workspace_id = ${workspace} and chat_id = ${chat.id} and direction = 'in'
        and sent_at > ${message.at}::timestamptz - interval '1 hour') as recent`;
  if (prior?.seen) return;
  const saved = (prior?.recent ?? 0) < SAVED_PER_HOUR;
  if (saved) await insertReceived(tx, workspace, chat.id, message, false);
  await noteReceived(tx, workspace, chat.id, message, saved);
}

/** How long an agent's chat must be quiet before the timeline gets its messages. */
const QUIET_MINUTES = 10;
const logLater = (tx: Tx, workspace: string, chatId: string) =>
  tx`update whatsapp_number_chats
    set log_at = clock_timestamp() + ${QUIET_MINUTES} * interval '1 minute'
    where workspace_id = ${workspace} and id = ${chatId}`;

/** Saves a message to an agent's number. False for one that was saved before. */
export async function keepReceived(
  tx: Tx,
  workspace: string,
  chatId: string,
  message: ReceivedMessage,
): Promise<boolean> {
  if (!(await insertReceived(tx, workspace, chatId, message, true))) return false;
  await noteReceived(tx, workspace, chatId, message, true);
  await logLater(tx, workspace, chatId);
  return true;
}

/** Saves a message an agent is about to send, as one that may or may not go out. */
export async function keepSending(
  tx: Tx,
  workspace: string,
  chatId: string,
  message: Pick<SentMessage, 'key' | 'author' | 'kind' | 'text' | 'buttons'>,
) {
  await tx`insert into whatsapp_number_messages
      (workspace_id, chat_id, key, direction, author, kind, text, buttons, status, sent_at,
        awaits_log)
    values (${workspace}, ${chatId}, ${message.key}, 'out',
      ${tx.json(jsonValue(message.author))}, ${message.kind}, ${message.text},
      ${message.buttons ?? []}, 'uncertain', clock_timestamp(), true)`;
  await tx`update whatsapp_number_chats set last_message_at = clock_timestamp()
    where workspace_id = ${workspace} and id = ${chatId}`;
  await logLater(tx, workspace, chatId);
}

/**
 * What came of an agent's message. Its time becomes the moment we saw the
 * provider accept it, and stays as it was when somebody only says it arrived. A
 * later failure to deliver marks a sent one failed, and nothing makes a failed
 * one sent.
 */
export async function keepSendResult(
  tx: Tx,
  workspace: string,
  key: string,
  result: { status: 'sent' | 'failed'; providerMessageId?: string | undefined },
) {
  await tx`update whatsapp_number_messages set
      sent_at = case when status = 'uncertain'
          and ${result.status === 'sent' && !!result.providerMessageId}
        then clock_timestamp() else sent_at end,
      status = ${result.status},
      provider_message_id = coalesce(${result.providerMessageId ?? null}, provider_message_id)
    where workspace_id = ${workspace} and key = ${key} and status <> 'failed'`;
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
