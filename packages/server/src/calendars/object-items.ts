import {
  type CalendarInterval,
  type CalendarObjectItem,
  calendarDayStart,
  isMemberSet,
  isRecordId,
} from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { currentActivityEvidence } from '../memory/events.js';
import { memberIdsIn, memberReferences } from '../records/members.js';
import { typed } from '../records/query.js';
import { workspaceTimeZone } from '../records/relative-date.js';
import { hasBlockingObjects } from '../schema/calendar.js';
import type { CompiledObject, CompiledSchema } from '../schema/compiled.js';
import type { FieldState } from '../schema/types.js';

const DAY = 86400_000;
const LAST_DATE = '9999-12-31';
const LAST_INSTANT = Date.parse(`${LAST_DATE}T23:59:59.999Z`);
const nextDate = (date: string) =>
  date === LAST_DATE
    ? date
    : new Date(Date.parse(`${date}T00:00:00Z`) + DAY).toISOString().slice(0, 10);

type ObjectRow = {
  id: string;
  label: string | null;
  start: string;
  end: string | null;
  duration: number | null;
  entry: string | null;
  members: unknown;
};

type MappedItem = CalendarObjectItem & { entry: string | null; assigned?: string[] };

/** Shared row and time reader for overlays and blocking. */
async function readMappedItems(
  tx: Tx,
  schema: CompiledSchema,
  workspace: string,
  from: Date,
  to: Date,
  zone: string,
  requestedMembers?: readonly string[],
  record?: { id: string; object: CompiledObject },
): Promise<MappedItem[]> {
  const items: MappedItem[] = [];
  // Many records share a date, and finding where a day starts is a search.
  const dayStarts = new Map<string, string>();
  const dayStart = (date: string) => {
    const known = dayStarts.get(date);
    if (known !== undefined) return known;
    const start = calendarDayStart(date, zone);
    dayStarts.set(date, start);
    return start;
  };
  for (const object of record ? [record.object] : schema.objectsByName.values()) {
    const config = object.state.calendar;
    if (!config || (requestedMembers && !config.blocks)) continue;
    const field = (id?: string) => object.activeFields.find((f) => f.universalId === id);
    const start = field(config.start);
    if (!start) continue;
    const dateOnly = start.type === 'date';
    const end = field(config.end);
    const duration = field(config.duration?.field);
    const entry = field(config.entry);
    const status = field(config.hide?.field);
    const blocks = config.blocks;
    if (
      requestedMembers &&
      blocks &&
      'member' in blocks &&
      !requestedMembers.includes(blocks.member)
    )
      continue;
    const memberField = blocks && 'field' in blocks ? field(blocks.field) : undefined;
    const seconds = config.duration?.unit === 'hours' ? 3600 : 60;
    const startValue = tx`r.data->>${start.key}`;
    const endValue = end ? tx`r.data->>${end.key}` : tx`null::text`;
    const durationValue = duration ? typed(tx, duration) : tx`null::numeric`;
    // Date-only values are civil dates. Use a conservative UTC window for
    // candidates, then resolve the exact instants in the display zone below.
    const fromCandidate = dateOnly ? new Date(+from - 2 * DAY) : from;
    const toCandidate = dateOnly ? new Date(+to + 2 * DAY) : to;
    const instant = (field: FieldState) =>
      dateOnly ? tx`${typed(tx, field)}::timestamp at time zone 'UTC'` : typed(tx, field);
    const startAt = instant(start);
    const endAt = end ? instant(end) : tx`null::timestamptz`;
    const rows = await tx<ObjectRow[]>`
      select r.id, r.label, ${startValue} as start, ${endValue} as end,
        ${durationValue}::float8 as duration,
        ${entry ? tx`r.data->>${entry.key}` : tx`null::text`} as entry,
        ${memberField ? tx`r.data->${memberField.key}` : tx`null::jsonb`} as members
      from records r
      where r.workspace_id=${workspace} and r.object_type_id=${object.id}
        and r.deleted_at is null
        ${record ? tx`and r.id=${record.id}` : tx``}
        ${
          requestedMembers && memberField
            ? isMemberSet(memberField)
              ? tx`and r.data->${memberField.key} ?| ${requestedMembers}::text[]`
              : tx`and r.data->>${memberField.key}=any(${requestedMembers}::text[])`
            : tx``
        }
        ${object.isEvent ? tx`and ${currentActivityEvidence(tx, tx`r.id`)}` : tx``}
        and ${startAt} < ${toCandidate}
        and (${startAt} >= ${fromCandidate}
          or ${endAt} > ${fromCandidate}
          or ${durationValue} * ${seconds} > extract(epoch from (${fromCandidate}::timestamptz - (${startAt}))))
        ${status && config.hide ? tx`and not coalesce((r.data->>${status.key}) = any(${config.hide.values}::text[]), false)` : tx``}
    `;
    for (const row of rows) {
      const startsAt = dateOnly ? dayStart(row.start) : row.start;
      const length = row.duration ?? 0;
      let endsAt = startsAt;
      let dates: [string, string] | undefined;
      if (dateOnly && length <= 0) {
        const last = row.end && row.end >= row.start ? row.end : row.start;
        const endDate = nextDate(last);
        if (endDate > row.start) {
          dates = [row.start, endDate];
          endsAt = dayStart(endDate);
        }
      } else if (row.end && Date.parse(row.end) > Date.parse(startsAt)) {
        endsAt = row.end;
      } else if (length > 0) {
        const endTime = Math.min(Date.parse(startsAt) + length * seconds * 1000, LAST_INSTANT);
        endsAt = new Date(endTime).toISOString();
      }
      const first = Date.parse(startsAt);
      const last = Date.parse(endsAt);
      if (first >= +to || (first === last ? first < +from : last <= +from)) continue;
      items.push({
        id: row.id,
        title: row.label ?? object.state.labelSingular,
        objectId: object.id,
        object: object.name,
        objectLabel: object.state.labelPlural,
        startsAt,
        endsAt,
        ...(dates && { dates }),
        entry: isRecordId(row.entry) ? row.entry.toLowerCase() : row.entry,
        ...(blocks && {
          assigned: 'member' in blocks ? [blocks.member] : memberIdsIn(row.members),
        }),
      });
    }
  }
  return items.sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.id.localeCompare(b.id));
}

/** A linked, live meeting decides each member's time even if it moved outside the range. */
async function blockingMembers(
  tx: Tx,
  items: MappedItem[],
  calendarMembers?: readonly string[],
  /** Members whose calendar is never consulted, so a meeting on it decides nothing. */
  recordsOnly: readonly string[] = [],
) {
  const members = await memberReferences(
    tx,
    items.flatMap((item) => item.assigned ?? []),
  );
  const links = [
    ...new Set(
      items.flatMap((item) =>
        item.assigned?.length && isRecordId(item.entry) ? [item.entry] : [],
      ),
    ),
  ];
  const linked =
    links.length && calendarMembers?.length !== 0
      ? await tx<{ record_id: string; owner_id: string }[]>`
      select l.record_id, c.owner_id from (
        select l.record_id, l.calendar_id from calendar_entry_calendars l
        join calendar_entries e on e.record_id=l.record_id
        join records r on r.id=l.record_id and r.deleted_at is null
        where l.record_id=any(${links}::uuid[]) and e.status<>'cancelled'
        union
        select m.record_id, p.calendar_id from calendar_meetings m
        join calendar_copies p on p.workspace_id=m.workspace_id and p.meeting_key=m.key
        where m.record_id=any(${links}::uuid[]) and m.suppressed and not m.private
          and p.state='live'
          and not exists (select 1 from calendar_copies x
            where x.workspace_id=m.workspace_id and x.meeting_key=m.key and x.state='cancelled')
      ) l
      join calendars c on c.id=l.calendar_id
      join extension_installations i on i.id=c.installation_id
      join extension_connections conn on conn.id=c.connection_id
      where c.kind='member' and c.state<>'disconnected' and i.state='active'
        and conn.state<>'disconnected'
        ${calendarMembers ? tx`and c.owner_id=any(${calendarMembers}::text[])` : tx``}
        and c.owner_id<>all(${recordsOnly}::text[])
    `
      : [];
  const decided = new Set(linked.map((link) => `${link.record_id}:${link.owner_id}`));
  return {
    members,
    blocks(
      item: MappedItem,
    ): Pick<CalendarObjectItem, 'assignedMembers' | 'blocks' | 'notBlocking'> {
      if (!item.assigned) return {};
      const active = item.assigned.filter((id) => members[id]?.status === 'active');
      const notBlocking = !item.assigned.length
        ? ('no_member' as const)
        : !active.length
          ? ('member_left' as const)
          : Date.parse(item.endsAt) <= Date.parse(item.startsAt)
            ? ('no_length' as const)
            : undefined;
      return {
        assignedMembers: active,
        blocks: notBlocking ? [] : active.filter((id) => !decided.has(`${item.entry}:${id}`)),
        ...(notBlocking && { notBlocking }),
      };
    },
  };
}

export async function readBlockedIntervals(
  tx: Tx,
  schema: CompiledSchema,
  workspace: string,
  from: Date,
  to: Date,
  members: readonly string[],
  linkedMeetings: boolean,
  ignoreRecords: readonly string[] = [],
): Promise<Map<string, CalendarInterval[]>> {
  const result = new Map<string, CalendarInterval[]>(members.map((id) => [id, []]));
  if (!members.length || !hasBlockingObjects(schema)) return result;
  const [row] = await tx<{ zone: string }[]>`select ${workspaceTimeZone(tx)} as zone`;
  const items = (
    await readMappedItems(tx, schema, workspace, from, to, row?.zone ?? 'UTC', members)
  ).filter(
    (item) => !ignoreRecords.includes(item.id) && item.assigned?.some((id) => result.has(id)),
  );
  const owners = await blockingMembers(tx, items, linkedMeetings ? members : []);
  for (const item of items) {
    for (const id of owners.blocks(item).blocks ?? []) {
      result.get(id)?.push({
        start: new Date(Math.max(+from, Date.parse(item.startsAt))).toISOString(),
        end: new Date(Math.min(+to, Date.parse(item.endsAt))).toISOString(),
      });
    }
  }
  return result;
}

/** The time one record takes from now on, and whose. Undefined when it blocks nobody. */
export async function readRecordBlock(
  tx: Tx,
  schema: CompiledSchema,
  workspace: string,
  record: { id: string; object: CompiledObject },
  recordsOnly: readonly string[] = [],
) {
  if (!record.object.state.calendar?.blocks) return undefined;
  const [row] = await tx<{ zone: string }[]>`select ${workspaceTimeZone(tx)} as zone`;
  const [item] = await readMappedItems(
    tx,
    schema,
    workspace,
    new Date(),
    new Date(LAST_INSTANT - 3 * DAY),
    row?.zone ?? 'UTC',
    undefined,
    record,
  );
  if (!item) return undefined;
  const { blocks } = (await blockingMembers(tx, [item], undefined, recordsOnly)).blocks(item);
  return blocks?.length
    ? { startsAt: item.startsAt, endsAt: item.endsAt, members: blocks }
    : undefined;
}

export async function readObjectItems(
  tx: Tx,
  schema: CompiledSchema,
  workspace: string,
  from: Date,
  to: Date,
  zone: string,
  visibleEntries: Set<string>,
  linkedMeetings: boolean,
  includeLinkedObjects = false,
) {
  const items = (await readMappedItems(tx, schema, workspace, from, to, zone)).filter(
    (item) => includeLinkedObjects || !item.entry || !visibleEntries.has(item.entry),
  );
  const owners = await blockingMembers(tx, items, linkedMeetings ? undefined : []);
  return {
    objectItems: items.map((item) => {
      const { entry, assigned: _assigned, ...display } = item;
      return {
        ...display,
        ...(entry && visibleEntries.has(entry) && { linkedEntryId: entry }),
        ...owners.blocks(item),
      };
    }),
    members: owners.members,
  };
}
