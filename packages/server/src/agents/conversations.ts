import type {
  AgentConversation,
  AgentConversationDetail,
  AgentConversationFilter,
  AgentConversationMessage,
  AgentConversationState,
  AgentPage,
  CustomerTranscript,
} from '@retainer/shared';
import type { Fragment } from 'postgres';
import { after, cursorValue, encodeCursor, page } from '../db/pagination.js';
import type { Tx } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';
import { isAgentCall } from './call-view.js';
import { senderAddress } from './mail.js';
import { messageText } from './whatsapp.js';

/**
 * What an agent said to people and what they said to it, on every channel
 * (agents-rebuild-step-4 §6.2). Each message belongs to the assignment that
 * sent it or that it was delivered to, so a chat that passed from one owner to
 * the next is in both, each with its own part. Messages no agent received are
 * on the timeline only.
 */

type Scope = {
  workspaceId: string;
  agentId: string;
  assignment?: string | undefined;
  channel?: AgentConversationFilter['channel'];
};

/**
 * The messages, as `said`: one row each, with the conversation it is in
 * (`thread`, within its assignment). An email's thread is the mailbox's. A
 * sent one the mailbox has not listed yet is known by its action (`own`), and
 * joins its thread once the import shows where it went.
 */
function messages(tx: Tx, { workspaceId: ws, agentId, assignment, channel }: Scope) {
  const none = tx`false`;
  const on = (name: AgentConversationFilter['channel']) => !channel || channel === name;
  return tx`work as materialized (
      select j.id,j.about_id,j.input->>'goal' as goal from assignments j
      where j.workspace_id=${ws} and j.agent_id=${agentId}  and j.test is null
        and ${assignment ? tx`j.id=${assignment}` : tx`true`}
    ),
    delivered as materialized (
      select distinct on (i.assignment_id,coalesce(i.payload->>'messageId',i.payload->>'eventId',i.id::text))
        i.id,i.assignment_id,i.payload,i.received_at
      from assignment_inbox i join work w on w.id=i.assignment_id
      where i.workspace_id=${ws} and i.kind in ('start','message')
        and (i.payload ? 'messageId' or i.payload ? 'eventId')
      order by i.assignment_id,coalesce(i.payload->>'messageId',i.payload->>'eventId',i.id::text),i.seq
    ),
    -- What the mailboxes imported, by the event of any copy and by the provider's message.
    mail_in as (
      select d.id,d.assignment_id,d.received_at,coalesce(s.installation_id::text,
          d.payload#>>'{address,accountId}','') as account,
        coalesce(i.thread_id,d.payload#>>'{address,providerThreadId}',d.payload->>'eventId') as thread,
        coalesce(now.event_id,r.event_id,(d.payload->>'eventId')::uuid) as event_id
      from delivered d
        left join source_revisions r on r.workspace_id=${ws} and r.event_id=(d.payload->>'eventId')::uuid
        left join source_items i on i.workspace_id=r.workspace_id and i.id=r.item_id
        left join source_revisions now on now.workspace_id=i.workspace_id and now.item_id=i.id and now.is_current
        left join source_bindings s on s.workspace_id=i.workspace_id and s.account_id=i.account_id
          and s.connection_id is null
      where d.payload ? 'eventId' and ${on('email') ? tx`true` : none}
    ),
    mail_out as (
      select a.id,a.assignment_id,a.status,a.request,a.resolved_input,a.targets,
        coalesce(a.dispatch_at,a.created_at) as at,
        coalesce(a.account_binding->>'installationId','') as account,
        coalesce(a.provider_thread_id,i.thread_id,'action:'||a.id) as thread,now.event_id
      from assignment_actions a join work w on w.id=a.assignment_id
        -- Joined as a set, since it is asked for every email an agent sent.
        left join (select i.id,i.thread_id,s.installation_id::text as installation,
              substring(i.external_id from length(i.thread_id)+2) as message
            from source_bindings s join source_items i
              on i.workspace_id=s.workspace_id and i.account_id=s.account_id
            where s.workspace_id=${ws} and s.connection_id is null and i.state='live'
              and i.thread_id is not null) i
          on i.installation=a.account_binding->>'installationId' and i.message=a.provider_message_id
        left join source_revisions now on now.workspace_id=${ws} and now.item_id=i.id and now.is_current
      where a.workspace_id=${ws} and a.effect_class='send' and a.tool in ('email_send','email_reply')
        and not a.held and (a.status in ('done','unknown')
          or (a.status='pending' and a.dispatch_state='submitted'))
        and ${on('email') ? tx`true` : none}
    ),
    chat as (
      select m.*,m.author->>'id' as author_id from whatsapp_number_messages m
      where m.workspace_id=${ws} and ${on('whatsapp') ? tx`true` : none}
        -- Each by its key, which is indexed: what came in, or the action that sent it.
        and m.key in (select payload->>'messageId' from delivered where payload ? 'messageId'
          union all select a.id::text from assignment_actions a join work w on w.id=a.assignment_id
            where a.workspace_id=${ws} and a.kind='whatsapp')
    ),
    said as materialized (
      select 'email' as channel,m.id,m.assignment_id,'in' as direction,md5(m.account||' '||m.thread) as thread,
        null::text as own,coalesce(b.occurred_at,m.received_at) as at,m.event_id
      from mail_in m left join event_bodies b on b.workspace_id=${ws} and b.event_id=m.event_id
      union all
      select 'email',m.id,m.assignment_id,'out',md5(m.account||' '||m.thread),
        md5(m.account||' action:'||m.id),m.at,m.event_id from mail_out m
      union all
      select 'whatsapp',c.id,coalesce(d.assignment_id,c.author_id::uuid),c.direction,c.chat_id::text,null,
        c.sent_at,null
      from chat c left join delivered d on c.direction='in' and d.payload->>'messageId'=c.key
      union all
      select 'phone',c.id,c.assignment_id,case c.direction when 'inbound' then 'in' else 'out' end,
        c.id::text,null,coalesce(c.started_at,c.created_at),c.event_id
      from customer_conversations c join work w on w.id=c.assignment_id
      where c.workspace_id=${ws} and ${isAgentCall(tx, tx`c.`)} and ${on('phone') ? tx`true` : none}
    )`;
}

type SaidRow = {
  id: string;
  channel: AgentConversation['channel'];
  assignment_id: string;
  direction: 'in' | 'out';
  at: Date;
  stamp: string;
  thread: string;
  event_id: string | null;
  goal: string | null;
  record_id: string | null;
  record_label: string | null;
  address: string | null;
  name: string | null;
  title: string | null;
  text: string | null;
  kind: string | null;
  media_type: string | null;
  status: string | null;
  delivery: string | null;
};

/** What a list or a page says of each message in `rows`, read only for those it shows. */
const details = (tx: Tx, ws: string, rows: Fragment) => tx`select x.id,x.channel,x.assignment_id,
    x.direction,x.at,x.at::text as stamp,x.thread,w.goal,w.about_id as record_id,
    r.label as record_label,
    coalesce(x.event_id,(select logged.event_id from event_bodies logged
      where logged.workspace_id=${ws} and logged.thread_id=m.chat_id and not m.awaits_log
        and logged.occurred_at>=m.sent_at order by logged.occurred_at limit 1)) as event_id,
    case x.channel when 'whatsapp' then chat.contact when 'phone' then call.caller_number
      else (select substring(target from 7) from unnest(a.targets) target
        where target like 'email:%' limit 1) end as address,
    chat.contact_name as name,
    case x.channel when 'email' then coalesce(e.label,a.request#>>'{input,subject}') end as title,
    case x.channel when 'whatsapp' then m.text when 'phone' then call.finish->>'summary'
      else coalesce(case when x.direction='in' then b.body end,a.request#>>'{input,body}') end as text,
    m.kind,m.media_type,
    case x.channel when 'whatsapp' then m.status when 'phone' then coalesce(call.outcome,call.status)
      else a.status end as status,
    sent.result->>'status' as delivery
  from ${rows} x join work w on w.id=x.assignment_id
    left join records r on r.workspace_id=${ws} and r.id=w.about_id
    left join whatsapp_number_messages m on x.channel='whatsapp' and m.workspace_id=${ws} and m.id=x.id
    left join whatsapp_number_chats chat on chat.workspace_id=${ws} and chat.id=m.chat_id
    left join assignment_actions sent on m.direction='out' and sent.workspace_id=${ws} and sent.id::text=m.key
    left join customer_conversations call on x.channel='phone' and call.workspace_id=${ws} and call.id=x.id
    left join assignment_actions a on x.channel='email' and x.direction='out' and a.workspace_id=${ws} and a.id=x.id
    left join event_bodies b on x.channel='email' and b.workspace_id=${ws} and b.event_id=x.event_id
    left join records e on x.channel='email' and e.workspace_id=${ws} and e.id=x.event_id`;

const DELIVERY = new Set(['accepted', 'sent', 'delivered', 'read', 'failed']);
function stateOf(row: SaidRow): AgentConversationState | null {
  if (row.channel === 'phone') return row.status as AgentConversationState;
  if (row.direction === 'in') return null;
  if (row.channel === 'email') return row.status === 'done' ? 'sent' : 'unknown';
  if (row.status === 'failed') return 'failed';
  if (row.delivery && DELIVERY.has(row.delivery)) return row.delivery as AgentConversationState;
  return row.status === 'uncertain' ? 'unknown' : 'sent';
}

/** What was written, without the header an imported email starts with. */
function textOf(row: SaidRow) {
  if (row.channel === 'whatsapp')
    return messageText({
      text: row.text,
      attachment: row.kind === 'attachment' ? { type: row.media_type } : null,
    });
  return row.channel === 'email' && row.direction === 'in'
    ? emailText(row.text ?? '').text
    : (row.text ?? '');
}

/** An imported email's text starts with a header, and its From line names the sender. */
function emailText(body: string): { from: string | null; text: string } {
  const [head = '', ...rest] = body.split('\n\n');
  const from = /^Reply reference: /.test(head) && senderAddress(body);
  return from ? { from, text: rest.join('\n\n') } : { from: null, text: body };
}

const keyOf = (row: Pick<SaidRow, 'channel' | 'assignment_id' | 'thread'>) =>
  `${row.channel}.${row.assignment_id}.${row.thread}`;
const KEY = /^(email|whatsapp|phone)\.([0-9a-f-]{36})\.([0-9a-f-]{32,36})$/;

function conversation(row: SaidRow & { other: string | null }): AgentConversation {
  const text = textOf(row).replace(/\s+/g, ' ').trim();
  return {
    key: keyOf(row),
    channel: row.channel,
    person: { address: row.address ?? row.other, name: row.name },
    excerpt: text.length > 200 ? `${text.slice(0, 199)}…` : text,
    direction: row.direction,
    state: stateOf(row),
    at: row.at.toISOString(),
    assignment: { id: row.assignment_id, goal: row.goal ?? '' },
    record: row.record_id ? { id: row.record_id, label: row.record_label } : null,
    eventId: row.event_id,
  };
}

/** Whom an email conversation is with, when its last message does not say. */
const correspondent = (row: SaidRow) =>
  row.channel === 'email' && row.direction === 'in' ? emailText(row.text ?? '').from : null;

/** An agent's conversations, the one with the latest message first. */
export async function listConversations(
  tx: Tx,
  scope: Scope,
  input: { cursor?: string | undefined; limit: number },
): Promise<AgentPage<AgentConversation>> {
  const ws = scope.workspaceId;
  const rows = await tx<(SaidRow & { cursor_id: string })[]>`with ${messages(tx, scope)},
    latest as (select distinct on (channel,assignment_id,thread) *,
        -- Written as a version 4 ID, as a cursor's is checked to be.
        overlay(overlay(md5(channel||assignment_id||thread) placing '4' from 13) placing '8' from 17)::uuid
          as cursor_id
      from said order by channel,assignment_id,thread,at desc,id desc),
    shown as (select * from latest where ${after(tx, tx`at`, tx`cursor_id`, input.cursor, true)}
      order by at desc,cursor_id desc limit ${input.limit + 1})
    select d.*,s.cursor_id from (${details(tx, ws, tx`shown`)}) d
      join shown s on s.id=d.id and s.channel=d.channel and s.assignment_id=d.assignment_id
    order by d.at desc,s.cursor_id desc`;
  const { items, nextCursor } = page(
    rows.map((row) => ({ stamp: row.stamp, id: row.cursor_id, row })),
    input.limit,
  );
  return {
    items: items.map(({ row }) => conversation({ ...row, other: correspondent(row) })),
    nextCursor,
  };
}

/** One conversation: its latest messages, or the turns of a call. */
export async function readConversation(
  tx: Tx,
  scope: Pick<Scope, 'workspaceId' | 'agentId'>,
  key: string,
  input: { cursor?: string | undefined; limit: number },
): Promise<AgentConversationDetail> {
  const ws = scope.workspaceId;
  const [, channel, job, thread] = KEY.exec(key) ?? [];
  if (!channel || !job || !thread) throw notFound('conversation');
  const within = {
    ...scope,
    assignment: job,
    channel: channel as AgentConversation['channel'],
  };
  // A sent email moves to its thread once the mailbox lists it. The key it had before still finds it.
  const chosen = tx`thread=${thread} or thread in (select thread from said where own=${thread})`;
  const newest = async () => {
    const [last] = await tx<SaidRow[]>`with ${messages(tx, within)},
      shown as (select * from said where ${chosen} order by at desc,id desc limit 1)
      ${details(tx, ws, tx`shown`)}`;
    return last;
  };
  if (channel === 'phone') {
    const last = await newest();
    if (!last) throw notFound('conversation');
    const turns = await callTurns(tx, ws, last.id, input);
    return { ...conversation({ ...last, other: null }), ...turns };
  }
  const rows = await tx<SaidRow[]>`with ${messages(tx, within)},
    shown as (select * from said where (${chosen}) and ${after(tx, tx`at`, tx`id`, input.cursor, true)}
      order by at desc,id desc limit ${input.limit + 1})
    select * from (${details(tx, ws, tx`shown`)}) d order by at desc,id desc`;
  // The first page starts with it.
  const last = input.cursor ? await newest() : rows[0];
  if (!last) throw notFound('conversation');
  const { items, nextCursor } = page(rows, input.limit);
  const other =
    items.map(correspondent).find(Boolean) ?? items.find(({ address }) => address)?.address ?? null;
  return {
    ...conversation({ ...last, other }),
    items: items.toReversed().map(
      (row): AgentConversationMessage => ({
        id: row.id,
        direction: row.direction,
        at: row.at.toISOString(),
        title: row.title,
        text: textOf(row),
        state: stateOf(row),
        eventId: row.event_id,
      }),
    ),
    nextCursor,
  };
}

/** A finished call keeps every turn. The event its assignment read may have had fewer. */
async function callTurns(
  tx: Tx,
  ws: string,
  id: string,
  { cursor, limit }: { cursor?: string | undefined; limit: number },
): Promise<AgentPage<AgentConversationMessage>> {
  const [row] = await tx<{ transcript: CustomerTranscript | null }[]>`
    select finish->'transcript' as transcript from customer_conversations
    where workspace_id=${ws} and id=${id}`;
  const turns = row?.transcript ?? [];
  const [, before] = cursorValue(cursor) ?? [];
  const end = before === undefined ? turns.length : Number.parseInt(before.slice(-12), 16);
  if (!Number.isSafeInteger(end) || end > turns.length)
    throw new AppError(400, 'invalid_cursor', 'pass nextCursor from the previous page');
  const start = Math.max(0, end - limit);
  return {
    items: turns.slice(start, end).map(({ role, text, at }, index) => ({
      id: `${id}/${start + index}`,
      direction: role === 'agent' ? 'out' : 'in',
      at,
      title: null,
      text,
      state: null,
      eventId: null,
    })),
    nextCursor:
      start > 0
        ? encodeCursor(
            turns[start]?.at ?? new Date(0).toISOString(),
            `00000000-0000-4000-8000-${start.toString(16).padStart(12, '0')}`,
          )
        : null,
  };
}
