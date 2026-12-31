import {
  CALENDAR_ENTRY_TYPE_ID,
  type CalendarAvailability,
  type CalendarInterval,
  type CalendarQuery,
  type CalendarResponse,
  type CalendarResult,
} from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { recheckRecorder } from '../db/recorder.js';
import type { Tx } from '../db/tx.js';
import { AppError, forbidden } from '../errors.js';
import { memberReferences } from '../records/members.js';
import { withRead } from '../records/service.js';
import { hasBlockingObjects } from '../schema/calendar.js';
import type { CompiledSchema } from '../schema/compiled.js';
import { entryColumns } from './attachments.js';
import { scheduleDetails } from './details.js';
import { readBlockedIntervals, readObjectItems } from './object-items.js';

type CalendarRow = {
  id: string;
  kind: 'member' | 'resource';
  owner_id: string | null;
  name: string;
  time_zone: string | null;
  state: string;
  available: boolean;
  needs_reconnect: boolean;
  sync_interval: number | null;
  synced_at: Date | null;
  covered_from: Date | null;
  covered_to: Date | null;
  freshness: 'fresh' | 'stale' | 'not_ready';
};

export function mergeCalendarBusy(intervals: CalendarInterval[]): CalendarInterval[] {
  const merged: CalendarInterval[] = [];
  for (const interval of [...intervals].sort((a, b) => a.start.localeCompare(b.start))) {
    const previous = merged.at(-1);
    if (previous && interval.start <= previous.end) {
      if (interval.end > previous.end) previous.end = interval.end;
    } else merged.push({ ...interval });
  }
  return merged;
}

export async function queryCalendar(
  sql: Sql,
  caller: Caller,
  input: CalendarQuery,
): Promise<CalendarResult> {
  return withRead(sql, caller, (tx, schema) =>
    queryCalendarInTransaction(tx, schema, caller, input),
  );
}

export function calendarSelectors(
  caller: Caller,
  input: Pick<CalendarQuery, 'members' | 'calendars'>,
) {
  const members = [...new Set(input.members ?? [])];
  const ids = [...new Set(input.calendars ?? [])];
  if (caller.recorder) {
    const owner = caller.recorder.userId;
    if (ids.length || members.some((id) => id !== 'me' && id !== owner)) {
      throw forbidden('Recorder tokens can only read their own member schedule.');
    }
    return { members: [owner], ids };
  }
  const self = caller.staff
    ? undefined
    : (caller.person?.id ??
      caller.userId ??
      caller.connectedBy ??
      (caller.actor.type === 'user' && !caller.installation && !caller.run
        ? caller.actor.id
        : undefined));
  if (members.length === 0 && ids.length === 0 && self) members.push(self);
  return { members, ids };
}

/** The longest time one calendar read covers. */
export const CALENDAR_RANGE_MS = 62 * 86400_000;

export async function queryCalendarInTransaction(
  tx: Tx,
  schema: CompiledSchema,
  caller: Caller,
  input: CalendarQuery,
  ignoreRecords: readonly string[] = [],
): Promise<CalendarResult> {
  const from = new Date(input.from);
  const to = new Date(input.to);
  if (to <= from || +to - +from > CALENDAR_RANGE_MS) {
    throw new AppError(422, 'invalid_range', 'calendar queries require a range of up to 62 days');
  }
  if (caller.recorder && !caller.recorder.schedule) {
    throw forbidden('Reconnect Retainer Companion to allow schedule access.');
  }
  if (input.details && !caller.recorder) {
    throw forbidden('Expanded schedule details require Retainer Companion.');
  }
  const { members, ids } = calendarSelectors(caller, input);
  await recheckRecorder(tx, caller);
  const workspace = caller.workspaceId;
  // Their calendars are not theirs to be judged by, whoever connected them.
  const recordsOnly = members.filter((id) => caller.recordsOnlyMembers?.includes(id));
  const synced = members.filter((id) => !recordsOnly.includes(id));
  const rows = await tx<CalendarRow[]>`
      select c.*, c.state<>'disconnected' and i.state='active' and conn.state is distinct from 'disconnected' as available,
        coalesce(conn.state in ('setup_failed','needs_reconnect') or conn.health='needs_reconnect',false) as needs_reconnect, case
        when c.state<>'active' or i.state<>'active' or
          (c.kind='member' and conn.state is distinct from 'active') then 'not_ready'
        when c.sync_interval is null then 'fresh'
        when c.synced_at is null then 'not_ready'
        when c.synced_at + make_interval(secs => c.sync_interval) + interval '45 minutes' < statement_timestamp() then 'stale'
        else 'fresh' end as freshness
      from calendars c
      join extension_installations i on i.id=c.installation_id
      left join extension_connections conn on conn.id=c.connection_id
      where c.workspace_id=${workspace} and (${!caller.staff} or c.kind <> 'member')
        and (${!caller.recorder} or c.kind='member') and (
        c.id=any(${ids}::uuid[]) or (c.owner_id=any(${synced}::text[]) and (c.state<>'disconnected' or not exists (
          select 1 from calendars replacement where replacement.workspace_id=c.workspace_id
            and replacement.installation_id=c.installation_id and replacement.owner_id=c.owner_id
            and replacement.state<>'disconnected'
        )))
      )
      order by c.name,c.id`;
  // Without a calendar, the records that block a member's time are their whole schedule.
  // Staff cannot see member calendars, so for them a missing one proves nothing.
  const recordsSuffice = !caller.staff && hasBlockingObjects(schema);
  // Only a real member: a wrong ID matches no record either, and would look free.
  const uncovered = members.filter(
    (id) => recordsOnly.includes(id) || !rows.some((row) => row.owner_id === id),
  );
  const people = await memberReferences(tx, recordsSuffice ? uncovered : []);
  const coverageOf = (member: string | null, matches: CalendarRow[]) => {
    if (!matches.length)
      return member && people[member]?.status === 'active'
        ? ({ coverage: 'complete' } as const)
        : ({ coverage: 'unknown', reason: 'missing' } as const);
    if (matches.some((row) => row.freshness === 'not_ready'))
      return { coverage: 'unknown', reason: 'not_ready' } as const;
    if (matches.some((row) => row.freshness === 'stale'))
      return { coverage: 'unknown', reason: 'stale' } as const;
    if (
      matches.some(
        (row) =>
          row.sync_interval !== null &&
          (!row.covered_from || !row.covered_to || from < row.covered_from || to > row.covered_to),
      )
    ) {
      return { coverage: 'unknown', reason: 'outside_window' } as const;
    }
    return { coverage: 'complete' } as const;
  };
  const liveIds = rows.filter((row) => row.available).map((row) => row.id);
  const intervals = await tx<
    { calendar_id: string; starts_at: Date; ends_at: Date; record_id: string | null }[]
  >`
      select b.calendar_id,b.starts_at,b.ends_at,null::uuid as record_id from calendar_busy b
        where b.calendar_id=any(${liveIds}::uuid[]) and b.starts_at<${to} and b.ends_at>${from}
          and not exists (
            select 1 from calendar_copies copy
            join calendar_copies cancellation
              on cancellation.workspace_id=copy.workspace_id and cancellation.meeting_key=copy.meeting_key
              and cancellation.state='cancelled'
            where copy.calendar_id=b.calendar_id and copy.source_item_id=b.source_item_id
              and copy.state<>'cancelled'
          )
      union all
      select l.calendar_id,e.starts_at,e.ends_at,l.record_id from calendar_entry_calendars l
        join calendar_entries e on e.record_id=l.record_id
        where l.calendar_id=any(${liveIds}::uuid[]) and e.starts_at<${to} and e.ends_at>${from}
          and e.ends_at>e.starts_at and e.status<>'cancelled' and e.show_as='busy'
          and l.response is distinct from 'declined'`;
  const typeId = schema.objectsByUniversalId.get(CALENDAR_ENTRY_TYPE_ID)?.id;
  const entries =
    input.busyOnly || !typeId
      ? []
      : await tx<
          {
            calendar_id: string;
            id: string;
            title: string;
            starts_at: Date;
            ends_at: Date;
            all_day: boolean;
            time_zone: string | null;
            status: string;
            response: CalendarResponse | null;
            conference_link?: string | null;
            location?: string | null;
          }[]
        >`
      select l.calendar_id,r.id,${entryColumns(tx)},e.starts_at,e.ends_at,e.status,l.response
        ${input.details ? tx`,r.data#>>'{conferenceLink,primary,url}' as conference_link,r.data->>'location' as location` : tx``}
      from calendar_entry_calendars l
      join calendar_entries e on e.record_id=l.record_id
      join records r on r.id=l.record_id and r.deleted_at is null and r.object_type_id=${typeId}
      where l.calendar_id=any(${liveIds}::uuid[]) and e.starts_at<${to} and
        (e.ends_at>${from} or e.starts_at=e.ends_at and e.starts_at=${from}) and e.status<>'cancelled'
      order by e.starts_at,r.id`;
  const details = input.details
    ? await scheduleDetails(tx, schema, caller, entries, liveIds)
    : undefined;
  const intervalOf = (interval: (typeof intervals)[number]) => ({
    start: new Date(Math.max(+interval.starts_at, +from)).toISOString(),
    end: new Date(Math.min(+interval.ends_at, +to)).toISOString(),
  });
  // Staff don't read member calendars, so links to them don't change what a record blocks.
  const linkedMeetings = !caller.staff;
  const blockedOf = (ids: string[], linked: boolean) =>
    readBlockedIntervals(tx, schema, workspace, from, to, ids, linked, ignoreRecords);
  const blocked = await blockedOf(synced, linkedMeetings);
  if (recordsOnly.length)
    for (const [id, busy] of await blockedOf(recordsOnly, false)) blocked.set(id, busy);
  const schedule = (
    kind: 'member' | 'calendar',
    id: string,
    matches: CalendarRow[],
    records: CalendarInterval[] = [],
  ): CalendarAvailability => ({
    kind,
    id,
    busy: mergeCalendarBusy([
      ...intervals
        .filter((interval) => matches.some((row) => row.id === interval.calendar_id))
        .map(intervalOf),
      ...records,
    ]),
    ...coverageOf(kind === 'member' ? id : null, matches),
  });
  const availability = [
    ...members.map((id) =>
      schedule(
        'member',
        id,
        recordsOnly.includes(id) ? [] : rows.filter((row) => row.owner_id === id),
        blocked.get(id),
      ),
    ),
    ...ids.map((id) =>
      schedule(
        'calendar',
        id,
        rows.filter((row) => row.id === id),
      ),
    ),
  ];
  const readable = new Set(entries.map((entry) => entry.id));
  const objectItems =
    input.objectTimeZone && !input.busyOnly && !caller.recorder
      ? await readObjectItems(
          tx,
          schema,
          workspace,
          from,
          to,
          input.objectTimeZone,
          readable,
          linkedMeetings,
          input.includeLinkedObjects,
        )
      : undefined;
  return {
    ...objectItems,
    availability,
    calendars: rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      ...(row.owner_id ? { owner: row.owner_id } : {}),
      name: row.name,
      connected: row.available,
      ...(row.needs_reconnect ? { needsReconnect: true } : {}),
      timeZone: row.time_zone,
      freshness: row.freshness,
      syncedAt: row.synced_at?.toISOString() ?? null,
      coveredFrom: row.covered_from?.toISOString() ?? null,
      coveredTo: row.covered_to?.toISOString() ?? null,
      ...(!input.busyOnly && {
        busyBlocks: mergeCalendarBusy(
          intervals
            .filter(
              (interval) =>
                interval.calendar_id === row.id &&
                (!interval.record_id || !readable.has(interval.record_id)),
            )
            .map(intervalOf),
        ),
      }),
      ...(!input.busyOnly && {
        entries: entries
          .filter((entry) => entry.calendar_id === row.id)
          .map((entry) => ({
            id: entry.id,
            title: entry.title,
            startsAt: entry.starts_at.toISOString(),
            endsAt: entry.ends_at.toISOString(),
            allDay: entry.all_day,
            timeZone: entry.time_zone,
            status: entry.status,
            ...(entry.response ? { response: entry.response } : {}),
            ...details?.get(entry.id),
          })),
      }),
    })),
  };
}
