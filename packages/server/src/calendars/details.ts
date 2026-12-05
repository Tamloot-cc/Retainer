import { type CalendarScheduleDetails, normalizeEmail } from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { Tx } from '../db/tx.js';
import { presentLinksByRecord } from '../memory/event-links.js';
import { ownCalendarRecordings } from '../recordings/service.js';
import { references } from '../records/references.js';
import type { CompiledSchema } from '../schema/compiled.js';

const named = <T extends object>(person: T, name: string | undefined) =>
  name ? { ...person, name } : person;

/** Enrich only the entries the calendar query has already found readable. */
export async function scheduleDetails(
  tx: Tx,
  schema: CompiledSchema,
  caller: Caller,
  entries: { id: string; conference_link?: string | null; location?: string | null }[],
  calendars: string[],
): Promise<Map<string, CalendarScheduleDetails>> {
  if (!entries.length) return new Map();
  const ids = [...new Set(entries.map((entry) => entry.id))];
  const workspace = caller.workspaceId;
  const [links, recordings, names] = await Promise.all([
    presentLinksByRecord(tx, workspace, schema, ids),
    ownCalendarRecordings(tx, schema, caller, ids),
    // Provider names are stored on the imported copies, not on the canonical participant links.
    tx<{ record_id: string; email: string; name: string }[]>`
      select m.record_id,p.person->>'email' as email,btrim(p.person->>'name') as name
      from calendar_meetings m
      join calendar_copies c on c.workspace_id=m.workspace_id and c.meeting_key=m.key
      cross join lateral jsonb_array_elements(c.details->'entry'->'participants') as p(person)
      where m.workspace_id=${workspace} and m.record_id=any(${ids}::uuid[])
        and not m.private and not m.suppressed and c.state in ('live','frozen')
        and c.calendar_id=any(${calendars}::uuid[]) and btrim(p.person->>'name')<>''
      order by case when c.state='live' and c.authority then 0 when c.state='live' then 1 else 2 end,
        coalesce(c.provider_updated_at,c.seen_at) desc,c.calendar_id,c.source_item_id`,
  ]);
  const targets = await references(tx, schema, [
    ...new Set(
      [...links.values()].flatMap(({ participants }) =>
        participants.matched.map((p) => p.recordId),
      ),
    ),
  ]);
  const namesByEntry = new Map<string, Map<string, string>>();
  for (const { record_id, email, name } of names) {
    const handle = normalizeEmail(email);
    if (!handle) continue;
    const byEmail = namesByEntry.get(record_id) ?? new Map<string, string>();
    if (!byEmail.has(handle)) byEmail.set(handle, name);
    namesByEntry.set(record_id, byEmail);
  }
  const byEntry = new Map(recordings.map((row) => [row.calendar_entry, row]));
  const result = new Map<string, CalendarScheduleDetails>();
  for (const entry of entries) {
    if (result.has(entry.id)) continue;
    const participants = links.get(entry.id)?.participants;
    const byEmail = namesByEntry.get(entry.id);
    const recording = byEntry.get(entry.id);
    result.set(entry.id, {
      conferenceLink: entry.conference_link ?? null,
      location: entry.location ?? null,
      participants: {
        matched: (participants?.matched ?? []).map((person) =>
          named(person, targets[person.recordId]?.label || byEmail?.get(person.handle ?? '')),
        ),
        unmatched: (participants?.unmatched ?? []).map((person) =>
          named(person, byEmail?.get(person.handle ?? '')),
        ),
      },
      ...(recording && { recordingId: recording.id }),
      ...(recording?.event_id && { eventId: recording.event_id }),
    });
  }
  return result;
}
