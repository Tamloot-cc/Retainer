import { type CalendarObjectItem, calendarDayStart } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { currentActivityEvidence } from '../memory/events.js';
import { typed } from '../records/query.js';
import type { CompiledSchema } from '../schema/compiled.js';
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
};

/** Only the display read uses these intervals. The calendar's busy read never uses them. */
export async function readObjectItems(
  tx: Tx,
  schema: CompiledSchema,
  workspace: string,
  from: Date,
  to: Date,
  zone: string,
  visibleEntries: Set<string>,
): Promise<CalendarObjectItem[]> {
  const items: CalendarObjectItem[] = [];
  // Many records share a date, and finding where a day starts is a search.
  const dayStarts = new Map<string, string>();
  const dayStart = (date: string) => {
    const known = dayStarts.get(date);
    if (known !== undefined) return known;
    const start = calendarDayStart(date, zone);
    dayStarts.set(date, start);
    return start;
  };
  for (const object of schema.objectsByName.values()) {
    const config = object.state.calendar;
    if (!config) continue;
    const field = (id?: string) => object.activeFields.find((f) => f.universalId === id);
    const start = field(config.start);
    if (!start) continue;
    const dateOnly = start.type === 'date';
    const end = field(config.end);
    const duration = field(config.duration?.field);
    const entry = field(config.entry);
    const status = field(config.hide?.field);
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
        ${durationValue}::float8 as duration
      from records r
      where r.workspace_id=${workspace} and r.object_type_id=${object.id}
        and r.deleted_at is null
        ${object.isEvent ? tx`and ${currentActivityEvidence(tx, tx`r.id`)}` : tx``}
        and ${startAt} < ${toCandidate}
        and (${startAt} >= ${fromCandidate}
          or ${endAt} > ${fromCandidate}
          or ${durationValue} * ${seconds} > extract(epoch from (${fromCandidate}::timestamptz - (${startAt}))))
        ${status && config.hide ? tx`and not coalesce((r.data->>${status.key}) = any(${config.hide.values}::text[]), false)` : tx``}
        ${entry && visibleEntries.size ? tx`and not coalesce((r.data->>${entry.key}) = any(${[...visibleEntries]}::text[]), false)` : tx``}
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
      });
    }
  }
  return items.sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.id.localeCompare(b.id));
}
