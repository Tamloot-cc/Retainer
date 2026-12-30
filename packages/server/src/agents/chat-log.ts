import type { Actor } from '@retainer/shared';
import { ChangeCollector } from '../changes/collect.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockSchemaShared, type Tx } from '../db/tx.js';
import { lockJobConfiguration } from '../job-runtime/delivery.js';
import { log } from '../log.js';
import { storeEventBody } from '../memory/event-bodies.js';
import { logEvent, mediumFields } from '../memory/events.js';
import { withoutPageAddresses } from '../page-address.js';
import { matchPeople } from '../records/phone-matches.js';
import { getSchema } from '../schema/compiled.js';
import { readWorkspaceBindings } from '../schema/workspace-bindings.js';
import { messageText } from './whatsapp.js';

/**
 * Agents' chats on the timeline (agents-rebuild-step-3 §5.6): after ten quiet
 * minutes what was said since the last time becomes one conversation event,
 * also when nobody answered.
 */

const CHANNEL = 'whatsapp-agent';
const actor: Actor = { type: 'system', id: 'agents', name: 'Agents' };
const LABELS = { failed: ' (not delivered)', uncertain: ' (may not have arrived)', sent: '' };

/** Logs the quiet chats of a workspace. One that fails is tried again an hour later. */
export async function logQuietChats(sql: Sql, workspaceId: string, limit = 20): Promise<number> {
  const due = await inWorkspace(
    sql,
    workspaceId,
    (tx) => tx<{ id: string }[]>`select id from whatsapp_number_chats
      where workspace_id=${workspaceId} and log_at<=clock_timestamp() order by log_at,id limit ${limit}`,
  );
  let logged = 0;
  for (const { id } of due)
    try {
      if (await inWorkspace(sql, workspaceId, (tx) => logChat(tx, workspaceId, id))) logged++;
    } catch (error) {
      log.warn('Could not log a WhatsApp conversation on the timeline.', {
        chat: id,
        error: String(error),
      });
      await inWorkspace(
        sql,
        workspaceId,
        (tx) => tx`update whatsapp_number_chats set log_at=clock_timestamp()+interval '1 hour'
          where workspace_id=${workspaceId} and id=${id} and log_at<=clock_timestamp()`,
      );
    }
  return logged;
}

type Row = {
  id: string;
  at: Date;
  direction: 'in' | 'out';
  author: { name?: string } | null;
  status: keyof typeof LABELS | null;
  kind: string;
  text: string | null;
  media_type: string | null;
};

async function logChat(tx: Tx, workspaceId: string, chatId: string): Promise<boolean> {
  await lockSchemaShared(tx, workspaceId);
  await lockJobConfiguration(tx, workspaceId);
  const schema = await getSchema(tx, workspaceId);
  const changes = await ChangeCollector.forOutboundEvent(tx, workspaceId, schema);
  // Under the chat's lock: another worker logged it, or somebody wrote again.
  const [chat] = await tx<{ number: string; contact: string; contact_name: string | null }[]>`
    select number,contact,contact_name from whatsapp_number_chats where workspace_id=${workspaceId}
      and id=${chatId} and log_at<=clock_timestamp() for update`;
  if (!chat) return false;
  const rows = await tx<Row[]>`select id,sent_at as at,direction,author,status,kind,text,media_type
    from whatsapp_number_messages where workspace_id=${workspaceId} and chat_id=${chatId}
      and awaits_log order by sent_at,id`;
  const [first] = rows;
  const last = rows.at(-1);
  if (first && last) {
    const binding = (await readWorkspaceBindings(tx, workspaceId))?.conversation.object;
    const type = binding ? schema.objectsById.get(binding) : undefined;
    if (!type?.isEvent || type.state.status !== 'active')
      throw new Error('the workspace has no conversation event type');
    const phone = chat.contact.startsWith('+') ? chat.contact : null;
    const people = phone
      ? ((await matchPeople(tx, workspaceId, schema, [phone])).get(phone) ?? [])
      : [];
    const person = people.length === 1 ? people[0] : undefined;
    const name = person?.label ?? chat.contact_name ?? phone ?? 'someone who hides their number';
    const lines = rows.map((row) => {
      const who = row.direction === 'in' ? name : (row.author?.name ?? 'The business');
      const text = messageText({
        text: row.text,
        attachment: row.kind === 'attachment' ? { type: row.media_type } : null,
      });
      return `[${row.at.toISOString()}] ${who}${row.status ? LABELS[row.status] : ''}: ${text}`;
    });
    const answered = rows.some(({ direction }) => direction === 'out');
    const body = withoutPageAddresses(lines.join('\n'));
    const { id } = await logEvent(
      tx,
      { workspaceId, actor, schema, changes, confidenceThreshold: 0.5 },
      {
        type: type.name,
        channel: CHANNEL,
        externalId: first.id,
        title: `WhatsApp with ${name}`.slice(0, 200),
        summary: `${rows.length === 1 ? '1 message' : `${rows.length} messages`} on ${chat.number}${answered ? '' : ', not answered'}.`,
        occurredAt: last.at.toISOString(),
        fields: mediumFields(type, 'message'),
        participants: phone
          ? [{ handle: phone, ...(person && { recordId: person.id }), role: 'customer' }]
          : [],
        about: [],
      },
      { resolveHandles: false },
    );
    await storeEventBody(tx, workspaceId, {
      eventId: id,
      threadId: chatId,
      occurredAt: last.at,
      body,
    });
    await tx`update whatsapp_number_messages set awaits_log=false
      where workspace_id=${workspaceId} and id=any(${rows.map((row) => row.id)}::uuid[])`;
  }
  await tx`update whatsapp_number_chats set log_at=null
    where workspace_id=${workspaceId} and id=${chatId}`;
  return !!first;
}
