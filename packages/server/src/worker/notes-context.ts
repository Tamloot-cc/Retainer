import type { ContextPack } from '@retainer/shared';
import type { Caller, CallerPerson } from '../caller.js';
import type { Sql } from '../db/client.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { resolveProfile } from '../memory/profiles.js';
import { readNotesSettings } from '../recordings/notes-settings.js';
import { speakerWithMostOverlap } from '../recordings/speakers.js';
import type { RecordingRow } from '../recordings/types.js';
import { withRead } from '../records/service.js';
import { CHARS_PER_TOKEN } from '../retrieval/budget.js';
import { contextPack, DEFAULT_TOKEN_BUDGET, profileContextPack } from '../retrieval/context.js';
import { type NotesKeys, notesTranscript } from './notes-answer.js';

export const NOTES_ACTOR = { type: 'agent', id: 'recording-notes', name: 'Meeting notes' } as const;
export const notesCaller = (workspaceId: string, person?: CallerPerson): Caller => ({
  workspaceId,
  actor: NOTES_ACTOR,
  scopes: ['read', 'write'],
  ...(person ? { person } : {}),
});
export const recorderId = (row: RecordingRow) =>
  row.recorded_by === row.owner ? row.recorded_by : null;
export const leftWorkspace = (error: unknown) =>
  error instanceof AppError && error.code === 'not_a_member';
export const recorderPerson = (id: string, name: string): CallerPerson => ({
  id,
  name,
  check: { kind: 'agent', userId: id },
});
type Link = {
  record_id: string | null;
  visible_record_id: string | null;
  label: string | null;
  handle: string | null;
  unmatched_reason: string | null;
  link: string;
};

type ContextRecord = {
  key: string;
  label: string | null;
  role: string;
  facts: { key: string; text: string }[];
  fields: ContextPack['record']['fields'];
  links: ContextPack['linkedRecords'];
  events: ContextPack['recentEvents'];
};

export function eliminateSpeaker(
  turns: readonly { speaker: string }[],
  attendees: readonly string[],
  people: ReadonlyMap<string, string>,
  named: Record<string, string>,
) {
  const labels = [...new Set(turns.map((turn) => turn.speaker))];
  const names = [...new Set(attendees.map((name) => name.trim().toLowerCase()))];
  if (labels.length !== 2 || names.length !== 2) return {};
  const present = names.map((name) => {
    const keys = [...people].filter(([, label]) => label.trim().toLowerCase() === name);
    return keys.length === 1 ? keys[0]?.[0] : undefined;
  });
  const known = labels.filter((label) => Object.hasOwn(named, label));
  const missing = labels.find((label) => !Object.hasOwn(named, label));
  const knownKey = known[0] ? named[known[0]] : undefined;
  if (known.length !== 1 || !missing || !knownKey || !present.includes(knownKey)) return {};
  const other = present.find((key) => key !== knownKey);
  return other && present.every(Boolean) ? { [missing]: other } : {};
}

/** A name needs one matching person and a label with strictly greatest overlap. */
export function nameFromTimeline(
  row: Pick<RecordingRow, 'provider_speaker_timeline' | 'turns' | 'duration_ms'>,
  people: ReadonlyMap<string, string>,
) {
  const candidates = new Map<string, string[]>();
  const timeline = row.provider_speaker_timeline ?? [];
  for (const [key, name] of people) {
    const normalized = name.trim().toLowerCase();
    if (
      [...people.values()].filter((label) => label.trim().toLowerCase() === normalized).length !== 1
    )
      continue;
    const slices = timeline.filter(
      (slice) =>
        (slice.host && key === 'recorder') || slice.name?.trim().toLowerCase() === normalized,
    );
    if (!slices.length || new Set(slices.map((slice) => slice.participantId)).size !== 1) continue;
    const label = speakerWithMostOverlap(row.turns ?? [], slices, row.duration_ms);
    if (!label) continue;
    const matched = candidates.get(label) ?? [];
    matched.push(key);
    candidates.set(label, matched);
  }
  return Object.fromEntries(
    [...candidates].flatMap(([label, keys]) =>
      keys.length === 1 && keys[0] ? [[label, keys[0]]] : [],
    ),
  );
}

export async function buildNotesContext(sql: Sql, workspaceId: string, row: RecordingRow) {
  const recorder = recorderId(row);
  const build = (person?: CallerPerson) =>
    withRead(sql, notesCaller(workspaceId, person), async (tx, schema) => {
      const loaded: string[] = [];
      const omitted: string[] = [];
      const part = async <T>(
        name: string,
        read: (sp: Tx) => Promise<T>,
      ): Promise<T | undefined> => {
        try {
          const value = await tx.savepoint((sp) => read(sp as unknown as Tx));
          loaded.push(name);
          return value;
        } catch {
          omitted.push(name);
        }
      };
      const keys: NotesKeys = {
        records: {},
        guests: {},
        facts: {},
        named: {},
        recorder: person?.id ?? null,
      };
      const knownPeople = new Map<string, string>();
      const transcript = notesTranscript(row.turns ?? []);
      const linkRows =
        (await part(
          'participants',
          (sp) => sp<
            Link[]
          >`select l.record_id, r.id as visible_record_id, r.label, l.handle, l.unmatched_reason, l.link
      from event_links l left join records r on r.id=l.record_id and r.deleted_at is null
        and r.private_to_user is null and r.object_type_id=any(${schema.visibleObjectIds}::uuid[])
      where l.event_id=${row.event_id} order by case l.link when 'participant' then 0 else 1 end, l.position`,
        )) ?? [];
      const profileContext = { workspaceId, schema, person };
      const budget = { tokenBudget: DEFAULT_TOKEN_BUDGET };
      const keyedFacts = (about: string, facts: { id: string; content: string }[]) =>
        facts.map(({ id, content }) => {
          const key = `f${Object.keys(keys.facts).length + 1}`;
          keys.facts[key] = { id, about };
          return { key, text: content };
        });
      const profile = (alias: 'workspace' | 'me') =>
        part(alias, async (sp) => {
          const resolved = await resolveProfile(sp, profileContext, alias);
          const pack = await profileContextPack(sp, profileContext, resolved, budget);
          return keyedFacts(alias, pack.facts);
        });
      const settings = await part('instructions', (sp) => readNotesSettings(sp));
      const workspace = await profile('workspace');
      const [member] = person
        ? await tx<{ user_name: string }[]>`select user_name
      from retainer_agent_access(${person.id}::uuid,${workspaceId}::uuid,null)`
        : [];
      const recorderName = member?.user_name ?? row.actor.name ?? null;
      const personal = person ? await profile('me') : undefined;
      if (person && recorderName) knownPeople.set('recorder', recorderName);
      const calendar = row.calendar_entry
        ? await part('calendar', async (sp) => {
            const [entry] = await sp<{ label: string; data: Record<string, unknown> }[]>`
        select r.label,r.data from records r join calendar_entries c on c.record_id=r.id
        where r.id=${row.calendar_entry} and r.deleted_at is null and r.private_to_user is null`;
            if (!entry) return undefined;
            const [source] = await sp<
              {
                participants: {
                  name?: string;
                  email: string;
                  role: string;
                  response?: string;
                  resource?: boolean;
                }[];
              }[]
            >`
          select c.details->'entry'->'participants' as participants
          from calendar_meetings m join calendar_copies c on c.workspace_id=m.workspace_id and c.meeting_key=m.key
          where m.record_id=${row.calendar_entry} and c.state='live' and c.details is not null
          order by c.authority desc,c.seen_at desc limit 1`;
            return { title: entry.label, guests: source?.participants ?? [] };
          })
        : undefined;
      const records: ContextRecord[] = [];
      const guests: { key: string; email: string; name?: string }[] = [];
      for (const link of linkRows) {
        if (
          link.record_id &&
          link.visible_record_id &&
          !Object.values(keys.records).includes(link.record_id) &&
          records.length < 10
        ) {
          const key: string = `p${records.length + 1}`;
          keys.records[key] = link.record_id;
          if (link.label) knownPeople.set(key, link.label);
          const pack = await part(key, (sp) =>
            contextPack(sp, workspaceId, schema, link.record_id as string, budget),
          );
          const entry: ContextRecord = {
            key,
            label: link.label,
            role: link.link,
            facts: keyedFacts(key, pack?.facts ?? []),
            fields: {},
            links: [],
            events: [],
          };
          const fits = () => JSON.stringify(entry).length <= DEFAULT_TOKEN_BUDGET * CHARS_PER_TOKEN;
          for (const [name, value] of Object.entries(pack?.record.fields ?? {})) {
            entry.fields[name] = value;
            if (!fits()) delete entry.fields[name];
          }
          for (const link of pack?.linkedRecords ?? []) {
            entry.links.push(link);
            if (!fits()) {
              entry.links.pop();
              break;
            }
          }
          for (const event of pack?.recentEvents ?? []) {
            entry.events.push(event);
            if (!fits()) {
              entry.events.pop();
              break;
            }
          }
          records.push(entry);
        } else if (
          link.unmatched_reason === 'no_match' &&
          link.handle?.includes('@') &&
          !Object.values(keys.guests).includes(link.handle)
        ) {
          const invited = calendar?.guests.find(
            (guest) => guest.email.toLowerCase() === link.handle?.toLowerCase(),
          );
          if (invited?.resource) continue;
          const key = `g${guests.length + 1}`;
          keys.guests[key] = link.handle;
          const name = invited?.name?.trim().slice(0, 200);
          if (name) {
            keys.guestNames ??= {};
            keys.guestNames[key] = name;
            knownPeople.set(key, name);
          }
          guests.push({
            key,
            email: link.handle,
            ...(name ? { name } : {}),
          });
        }
      }
      for (const [label, speaker] of Object.entries(row.speakers)) {
        const key =
          'recordId' in speaker
            ? Object.keys(keys.records).find((key) => keys.records[key] === speaker.recordId)
            : [...knownPeople].find(
                ([, name]) => name.trim().toLowerCase() === speaker.name.trim().toLowerCase(),
              )?.[0];
        if (key) keys.named[label] = key;
      }
      const labelsWithNames = Object.fromEntries(
        Object.keys(row.speakers).map((label) => [label, keys.named[label] ?? 'known']),
      );
      for (const [label, key] of Object.entries(nameFromTimeline(row, knownPeople))) {
        if (!Object.hasOwn(labelsWithNames, label)) labelsWithNames[label] = key;
      }
      Object.assign(
        keys.named,
        eliminateSpeaker(row.turns ?? [], row.attendee_names, knownPeople, labelsWithNames),
      );
      for (const [label, key] of Object.entries(labelsWithNames)) keys.named[label] = key;
      const earlierMeetings = await part(
        'earlier meetings',
        (sp) => sp`
      select prior.started_at, e.label as title, left(e.data->>f.key,6000) as notes
      from recordings prior join records e on e.id=prior.event_id and e.deleted_at is null
        and e.private_to_user is null
      join fields f on f.id=prior.notes_field_id and f.object_type_id=e.object_type_id
        and f.status='active'
      where prior.id<>${row.id} and prior.status='done' and prior.notes_status='ready'
        and prior.started_at<${row.started_at} and exists(
          select 1 from event_links prior_link join event_links our_link
          on our_link.record_id=prior_link.record_id and our_link.event_id=${row.event_id}
          join records person on person.id=prior_link.record_id and person.deleted_at is null
          where prior_link.event_id=e.id and prior_link.link='participant' and our_link.link='participant')
        and e.data->>f.key is not null
      order by prior.started_at desc,prior.id desc limit 5`,
      );
      return {
        keys,
        transcript,
        loaded,
        omitted,
        context: {
          instructions: settings?.notes_instructions,
          workspace,
          recorder: recorderName
            ? { name: recorderName, ...(person ? { key: 'recorder', memory: personal } : {}) }
            : null,
          meeting: {
            title: row.title ?? calendar?.title,
            startedAt: row.started_at,
            durationMs: row.duration_ms,
            memberNotes: row.notes || undefined,
            calendar,
            guests,
            attendees: row.attendee_names,
            named: row.speakers,
            inferred: keys.named,
          },
          records,
          earlierMeetings,
          transcript: transcript.text,
        },
      };
    });
  if (recorder) {
    try {
      return await build(recorderPerson(recorder, row.actor.name ?? ''));
    } catch (error) {
      if (!leftWorkspace(error)) throw error;
    }
  }
  return build();
}
