import type { EventContentPage } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { eventSpeakers } from '../recordings/speakers.js';
import { textVector } from '../records/search-sql.js';

/**
 * The full text behind an event (1.3): an email's body, a meeting's
 * transcript. It lives in `event_bodies`, apart from `records.data`, so a
 * long text never truncates the event's summary, and any source can store
 * one. Events that share a thread read as one conversation.
 */

/** Parts per page of `eventContentPage`. */
const PAGE_SIZE = 5;

/** The persisted provider timestamp replaces a provisional WhatsApp dispatch time on reads. */
export function eventActivityTime(tx: Tx) {
  return tx`case when e.channel='whatsapp' then coalesce(
    (select b.original_date from event_bodies b join whatsapp_messages m
      on m.workspace_id=b.workspace_id and m.event_id=b.event_id
      where b.workspace_id=e.workspace_id and b.event_id=e.record_id),e.occurred_at)
    else e.occurred_at end`;
}

/**
 * Shared order for transcript cursors and the latest evidence of an Activity
 * card. A LinkedIn delta orders by its thread position, which is independent
 * of its timestamps; every other source has no position and keeps its time
 * order, with WhatsApp's provider date.
 */
export function eventBodyOrder(
  tx: Tx,
  body: 'b' | 'c' | 'm' | 'newer',
  message: 'm' | 'cm' | 'wm' | 'wn',
  /** The joined LinkedIn delta; leave it out when the thread is known to have none. */
  linkedin?: 'lb' | 'lc',
) {
  const occurred = tx(`${body}.occurred_at`);
  const original = tx(`${body}.original_date`);
  const event = tx(`${body}.event_id`);
  const provider = tx(`${message}.message_id`);
  const position = linkedin ? tx`coalesce(${tx(`${linkedin}.position`)},0),` : tx``;
  return tx`${position}
    case when ${provider} is null then ${occurred} else coalesce(${original},${occurred}) end,
    coalesce(${provider},${event}::text),${event}`;
}

/** Joins a body's LinkedIn delta, if any, under `alias` for `eventBodyOrder`. */
export function linkedInDeltaJoin(tx: Tx, body: 'b' | 'c' | 'm', alias: string) {
  return tx`left join linkedin_deltas ${tx(alias)} on ${tx(alias)}.workspace_id=${tx(body)}.workspace_id
    and ${tx(alias)}.event_id=${tx(body)}.event_id`;
}

export type EventBody = {
  eventId: string;
  /** Events with the same thread read as one conversation; null for a standalone event. */
  threadId: string | null;
  occurredAt: Date;
  /** The date the source itself reported, when it differs from occurredAt. */
  originalDate?: Date;
  body: string;
};

/** Keep an existing body unless it is the exact notes-only body being given its late transcript. */
export async function storeEventBody(
  tx: Tx,
  workspaceId: string,
  input: EventBody,
  expectedBody?: string,
) {
  await tx`insert into event_bodies(workspace_id,event_id,thread_id,occurred_at,original_date,body,search)
    values(${workspaceId},${input.eventId},${input.threadId},${input.occurredAt},
      ${input.originalDate ?? null},${input.body},${textVector(tx, input.body)})
    on conflict (event_id) do ${
      expectedBody === undefined
        ? tx`nothing`
        : tx`update set body=excluded.body,search=excluded.search where event_bodies.body=${expectedBody}`
    }`;
}

/** Moves every event of the `from` threads into `to`, when one source joins them. */
export async function joinEventThreads(tx: Tx, workspaceId: string, to: string, from: string[]) {
  if (from.length === 0) return;
  await tx`update event_bodies set thread_id=${to}
    where workspace_id=${workspaceId} and thread_id=any(${from}::uuid[])`;
}

/**
 * The full text of an event, oldest first, five parts per page: one part
 * for a standalone event, every message of its thread for a conversation.
 * Any event of a thread opens the whole thread. `after` is the id of the
 * last part of the previous page.
 */
export async function eventContentPage(
  tx: Tx,
  workspaceId: string,
  eventId: string,
  after: string | null,
  eventTypes: readonly string[],
): Promise<EventContentPage> {
  const [own] = await tx<{ thread_id: string | null }[]>`
    select b.thread_id from event_bodies b
    join records r on r.id=b.event_id and r.workspace_id=b.workspace_id
    where b.workspace_id=${workspaceId} and b.event_id=${eventId} and r.deleted_at is null
      and r.object_type_id=any(${eventTypes}::uuid[])`;
  if (!own) {
    throw new AppError(
      404,
      'not_found',
      `event ${eventId} has no stored content: its title and summary are all there is`,
      { eventId },
    );
  }
  const scope = own.thread_id ? tx`b.thread_id=${own.thread_id}` : tx`b.event_id=${eventId}`;
  if (after) {
    const [cursor] = await tx`select 1 from event_bodies b
      where b.workspace_id=${workspaceId} and b.event_id=${after} and ${scope}`;
    if (!cursor) {
      throw new AppError(404, 'not_found', `after ${after} is not a part of this event's content`, {
        after,
      });
    }
  }
  const rows = await tx<
    {
      id: string;
      occurred_at: Date;
      original_date: Date | null;
      body: string;
      direction: 'inbound' | 'outbound' | null;
      sender: string | null;
      failed: boolean;
    }[]
  >`
    select b.event_id as id,b.occurred_at,b.original_date,b.body,m.direction,
      case m.direction when 'inbound' then t.recipient when 'outbound' then t.business end as sender,
      exists(select 1 from whatsapp_attempts a
        where a.workspace_id=b.workspace_id and a.thread=m.thread and a.message_id=m.message_id
          and a.state='failed') as failed
    from event_bodies b
    left join whatsapp_messages m on m.workspace_id=b.workspace_id and m.event_id=b.event_id
    left join whatsapp_threads t on t.workspace_id=m.workspace_id and t.id=m.thread
    ${linkedInDeltaJoin(tx, 'b', 'lb')}
    join records r on r.id=b.event_id and r.workspace_id=b.workspace_id
    where b.workspace_id=${workspaceId} and ${scope} and r.deleted_at is null
      and r.object_type_id=any(${eventTypes}::uuid[])
      and (${after}::uuid is null or (${eventBodyOrder(tx, 'b', 'm', 'lb')}) >
        (select ${eventBodyOrder(tx, 'c', 'cm', 'lc')} from event_bodies c
        left join whatsapp_messages cm on cm.workspace_id=c.workspace_id and cm.event_id=c.event_id
        ${linkedInDeltaJoin(tx, 'c', 'lc')}
        where c.workspace_id=${workspaceId} and c.event_id=${after}))
    order by ${eventBodyOrder(tx, 'b', 'm', 'lb')} limit ${PAGE_SIZE + 1}`;
  const parts = rows.slice(0, PAGE_SIZE).map((row) => ({
    id: row.id,
    occurredAt: row.occurred_at.toISOString(),
    originalDate: row.original_date?.toISOString() ?? null,
    text: row.body,
    ...(row.direction && row.sender
      ? { whatsapp: { direction: row.direction, sender: row.sender, failed: row.failed } }
      : {}),
  }));
  const speakers = await eventSpeakers(tx, workspaceId, eventId);
  return {
    parts,
    nextAfter: rows.length > parts.length ? (parts.at(-1)?.id ?? null) : null,
    ...(speakers ? { speakers } : {}),
  };
}
