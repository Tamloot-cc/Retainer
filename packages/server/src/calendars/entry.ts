import { calendarDayStart } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';

export const ENTRY_DEFAULTS = {
  title: '(No title)',
  allDay: false,
  status: 'confirmed',
  showAs: 'busy',
};

export function timeZoneValid(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return !/^[+-]/.test(zone);
  } catch {
    return false;
  }
}

function atDayStart(value: Date, timeZone: string): boolean {
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(value);
  return value.toISOString() === calendarDayStart(date, timeZone);
}

export function validateCalendarEntry(values: Record<string, unknown>) {
  const { startsAt, endsAt, allDay, timeZone, summary, location } = values;
  const start = new Date(typeof startsAt === 'string' ? startsAt : Number.NaN);
  const end = new Date(typeof endsAt === 'string' ? endsAt : Number.NaN);
  const error = (field: string, message: string): never => {
    throw new AppError(422, 'invalid_values', 'invalid calendar entry', {
      errors: [{ field, message }],
    });
  };
  if (!Number.isFinite(+start)) error('startsAt', 'is required');
  if (!Number.isFinite(+end) || end < start) error('endsAt', 'must be at or after startsAt');
  if (typeof timeZone === 'string' && !timeZoneValid(timeZone))
    error('timeZone', 'must be an IANA time zone');
  if (allDay === true) {
    const zone = typeof timeZone === 'string' ? timeZone : 'UTC';
    if (!atDayStart(start, zone))
      error('startsAt', 'must be the start of the day in the entry time zone');
    if (+end === +start || !atDayStart(end, zone))
      error('endsAt', 'must be the start of a later day in the entry time zone');
  }
  if (typeof summary === 'string' && [...summary].length > 8000)
    error('summary', 'must have at most 8,000 characters');
  if (typeof location === 'string' && [...location].length > 500)
    error('location', 'must have at most 500 characters');
}

export async function projectCalendarEntry(
  tx: Tx,
  workspaceId: string,
  recordId: string,
  data: Record<string, unknown>,
) {
  validateCalendarEntry(data);
  await tx`
    insert into calendar_entries (workspace_id,record_id,starts_at,ends_at,status,show_as)
    values (${workspaceId},${recordId},${data.startsAt as string},${data.endsAt as string},
      ${(data.status as string | null) ?? ENTRY_DEFAULTS.status},${(data.showAs as string | null) ?? ENTRY_DEFAULTS.showAs})
    on conflict (record_id) do update set starts_at=excluded.starts_at,ends_at=excluded.ends_at,
      status=excluded.status,show_as=excluded.show_as`;
}

export async function refuseManagedEntry(tx: Tx, recordId: string) {
  const [managed] = await tx`select 1 from calendar_meetings where record_id=${recordId}`;
  if (managed)
    throw new AppError(409, 'entry_managed', 'change this entry at its calendar provider');
}
