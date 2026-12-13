import { CALENDAR_ENTRY_TYPE_ID, type CalendarEntryReference } from '@retainer/shared';
import type { Fragment } from 'postgres';
import { after, page } from '../db/pagination.js';
import type { Tx } from '../db/tx.js';
import { directAttachments } from '../memory/events.js';
import type { CompiledSchema } from '../schema/compiled.js';
import { ENTRY_DEFAULTS } from './entry.js';

/** An entry's title, all-day flag and time zone, read from `records r`. */
export const entryColumns = (tx: Tx) =>
  tx`coalesce(r.label,${ENTRY_DEFAULTS.title}) as title,
    coalesce((r.data->>'allDay')::boolean,false) as all_day,r.data->>'timeZone' as time_zone`;

type AttachedRow = {
  id: string;
  stamp: string;
  starts_at: Date;
  ends_at: Date;
  status: string;
  title: string;
  all_day: boolean;
  time_zone: string | null;
  rank: number;
  through: string | null;
};

export function calendarAttachments(
  tx: Tx,
  schema: CompiledSchema,
  workspace: string,
  record: string,
): Fragment {
  const typeId = schema.objectsByUniversalId.get(CALENDAR_ENTRY_TYPE_ID)?.id;
  const types = typeId ? [typeId] : [];
  return tx`(
    select distinct on (a.event_id) a.event_id,a.rank,a.through
    from (
      select d.event_id,d.rank,null::uuid as through,null::uuid as field_id
      from ${directAttachments(tx, schema, workspace, record, undefined, types)} d
      union all
      select d.event_id,d.rank,rollup.source_record_id,rollup.field_id
      from record_links rollup join records src on src.id=rollup.source_record_id and src.deleted_at is null
      cross join lateral ${directAttachments(tx, schema, workspace, tx`rollup.source_record_id`, undefined, types)} d
      where rollup.workspace_id=${workspace} and rollup.target_record_id=${record}
        and rollup.field_id=any(${schema.rollUpFieldIds}::uuid[]) and rollup.source_record_id<>${record}
    ) a order by a.event_id,a.through is not null,a.rank,a.field_id,a.through
  )`;
}

/** Live entries by ID, to pair with the rank and rollup a feed already read for each. */
export async function calendarEntriesById(tx: Tx, ids: string[]) {
  const rows = ids.length
    ? await tx<Omit<AttachedRow, 'stamp' | 'rank' | 'through'>[]>`
    select r.id,e.starts_at,e.ends_at,e.status,${entryColumns(tx)}
    from calendar_entries e join records r on r.id=e.record_id and r.deleted_at is null
    where e.record_id=any(${ids}::uuid[])`
    : [];
  return new Map(rows.map((row) => [row.id, row]));
}

export function calendarReference(row: Omit<AttachedRow, 'stamp'>): CalendarEntryReference {
  return {
    id: row.id,
    title: row.title,
    startsAt: row.starts_at.toISOString(),
    endsAt: row.ends_at.toISOString(),
    status: row.status,
    allDay: row.all_day,
    timeZone: row.time_zone,
    via: {
      link: row.rank === 1 ? 'participant' : 'about',
      ...(row.through ? { through: row.through } : {}),
    },
  };
}

export async function recordCalendar(
  tx: Tx,
  schema: CompiledSchema,
  workspace: string,
  record: string,
  { limit, cursor, period }: { limit: number; cursor?: string; period?: 'past' | 'upcoming' },
) {
  if (!schema.objectsByUniversalId.has(CALENDAR_ENTRY_TYPE_ID))
    return { items: [], nextCursor: null };
  const upcoming = period === 'upcoming';
  const rows = await tx<AttachedRow[]>`
    select r.id,e.starts_at::text as stamp,e.starts_at,e.ends_at,e.status,
      ${entryColumns(tx)},a.rank,a.through
    from ${calendarAttachments(tx, schema, workspace, record)} a
    join calendar_entries e on e.record_id=a.event_id
    join records r on r.id=e.record_id
    where ${after(tx, tx`e.starts_at`, tx`r.id`, cursor, !upcoming)}
      and ${
        upcoming
          ? tx`e.starts_at>statement_timestamp() and e.status<>'cancelled'`
          : period === 'past'
            ? tx`e.starts_at<=statement_timestamp()`
            : tx`true`
      }
    order by ${upcoming ? tx`e.starts_at,r.id` : tx`e.starts_at desc,r.id desc`}
    limit ${limit + 1}`;
  const result = page(rows, limit);
  return { items: result.items.map(calendarReference), nextCursor: result.nextCursor };
}

/** The next five entries attached to a record, as `upcoming` when there are any. */
export async function upcomingEntries(
  tx: Tx,
  schema: CompiledSchema,
  workspace: string,
  record: string,
): Promise<{ upcoming?: CalendarEntryReference[] }> {
  const { items } = await recordCalendar(tx, schema, workspace, record, {
    limit: 5,
    period: 'upcoming',
  });
  return items.length ? { upcoming: items } : {};
}
