import { bindingWriteStampSchema } from '@retainer/extension';
import {
  type AddedLinks,
  type EventDetails,
  type Participants,
  WHATSAPP_TEMPLATE_CHANNEL,
} from '@retainer/shared';
import { z } from 'zod';
import type { EventLink, UnmatchedReason } from '../db/schema.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { type EmailMatch, followMerges, matchEmails } from '../records/participant-matches.js';
import { lockTargets } from '../records/write.js';
import { type CompiledSchema, eventText } from '../schema/compiled.js';
import { eventActivityTime } from './event-bodies.js';
import { type Handle, parseHandle } from './handles.js';

/**
 * Event links (1.3): who took part in an event and which records it is
 * about. They are not relation field values: a participant may be an
 * unresolved handle, re-logging adds links rather than replacing a ranked
 * value, and only a person removes them (5.4). Participants are matched
 * synchronously against unique identifiers; Retainer never creates records
 * for the ones it cannot match.
 */

export const MAX_PARTICIPANTS = 200;
/** How many records an event can be `about` in one write. */
const MAX_ABOUT = 200;

export const participantInputSchema = z.strictObject({
  handle: z.string().trim().min(1).max(320).optional(),
  recordId: z.uuid().optional(),
  role: z.string().trim().min(1).max(100).optional(),
});
type ParticipantInput = z.infer<typeof participantInputSchema>;

export const linksInputSchema = z.strictObject({
  participants: z.array(participantInputSchema).max(MAX_PARTICIPANTS).default([]),
  about: z.array(z.uuid()).max(MAX_ABOUT).default([]),
});

/** `POST /v1/events/:id/links`: links to add to a logged event. */
export const addLinksInputSchema = linksInputSchema
  .extend({ bindings: bindingWriteStampSchema.optional() })
  .refine((input) => input.participants.length > 0 || input.about.length > 0, {
    message: 'give participants, about, or both',
  });
export type AddLinksInput = z.infer<typeof addLinksInputSchema>;

type NormalizedParticipant = {
  handle: Handle | null;
  recordId: string | null;
  role: string | null;
};

type LinkRow = {
  id: string;
  handle: string | null;
  role: string | null;
  response?: import('@retainer/shared').CalendarResponse | null;
  record_id: string | null;
  unmatched_reason: UnmatchedReason | null;
  link: EventLink;
};

type StoredLink = LinkRow & { position: number; added_as: EventLink | null; record_named: boolean };

/** Parses every handle, listing all invalid participants in one error. */
export function normalizeParticipants(input: readonly ParticipantInput[]): NormalizedParticipant[] {
  const errors: { index: number; handle?: string; message: string }[] = [];
  const participants = input.map((p, index) => {
    if (p.handle === undefined && p.recordId === undefined) {
      errors.push({ index, message: 'give a handle (email or phone), a recordId, or both' });
    }
    let handle: Handle | null = null;
    if (p.handle !== undefined) {
      handle = parseHandle(p.handle);
      if (!handle) {
        errors.push({ index, handle: p.handle, message: 'not an email address or phone number' });
      }
    }
    return { handle, recordId: p.recordId ?? null, role: p.role ?? null };
  });
  if (errors.length > 0) {
    throw new AppError(422, 'invalid_participants', 'some participants are invalid', { errors });
  }
  return participants;
}

type CanonicalRecord = { id: string; deleted: boolean; isEvent?: boolean };

type Resolution = { recordId: string } | { reason: UnmatchedReason; candidates?: string[] };

/**
 * Resolves participants (4.1). A record ID the agent passes is used as
 * given, after following merges; an unknown or deleted one is an error,
 * since the agent named it explicitly. A handle alone resolves only through
 * a unique email claim: phones never resolve on their own, a handle claimed
 * only by deleted records stays unresolved for review (1.2), and one claimed
 * by several live records is ambiguous rather than matched to the first.
 */
export function resolveParticipants(
  participants: readonly NormalizedParticipant[],
  /** The participants' record IDs, following merges. Unknown IDs are absent. */
  records: Map<string, CanonicalRecord>,
  emailMatches: Map<string, EmailMatch>,
): Resolution[] {
  const errors: { index: number; recordId: string; message: string }[] = [];
  const resolutions = participants.map((p, index): Resolution => {
    if (p.recordId) {
      const record = records.get(p.recordId);
      if (!record) {
        errors.push({ index, recordId: p.recordId, message: 'no record with this ID' });
      } else if (record.isEvent) {
        errors.push({
          index,
          recordId: record.id,
          message: 'an event cannot take part in an event',
        });
      } else if (record.deleted) {
        errors.push({ index, recordId: record.id, message: 'the record is deleted' });
      }
      return { recordId: record?.id ?? p.recordId };
    }
    if (p.handle?.kind !== 'email') return { reason: 'phone_only' };
    const match = emailMatches.get(p.handle.value);
    if (!match) return { reason: 'no_match' };
    // The claims were read before the records were locked: a record deleted
    // or merged since counts as it is now.
    const live = [
      ...new Set(
        match.live.flatMap((id) => {
          const record = records.get(id);
          return record && !record.deleted ? [record.id] : [];
        }),
      ),
    ].sort();
    const [only, ...others] = live;
    if (only && others.length === 0) return { recordId: only };
    if (only) return { reason: 'ambiguous', candidates: live };
    return { reason: 'deleted_record' };
  });
  if (errors.length > 0) {
    throw new AppError(422, 'invalid_participants', 'some participant records cannot be used', {
      errors,
    });
  }
  return resolutions;
}

const ambiguousHandles = (rows: readonly LinkRow[]) =>
  rows.flatMap((r) => (r.unmatched_reason === 'ambiguous' && r.handle ? [r.handle] : []));

/**
 * Splits stored participant rows into matched and unmatched, in logged
 * order (6.2). `about` rows are left out: they are not attendees. A matched
 * participant whose record is no longer live (deleted, or its object
 * deleted) drops out of reads, as links to deleted records do.
 */
function presentParticipants(
  rows: readonly LinkRow[],
  live: ReadonlySet<string>,
  candidates: Map<string, EmailMatch>,
): Participants {
  const participants: Participants = { matched: [], unmatched: [] };
  for (const row of rows) {
    if (row.link !== 'participant') continue;
    if (row.record_id) {
      if (!live.has(row.record_id)) continue;
      participants.matched.push({
        id: row.id,
        handle: row.handle,
        role: row.role,
        ...(row.response ? { response: row.response } : {}),
        recordId: row.record_id,
      });
      continue;
    }
    const reason = row.unmatched_reason ?? 'no_match';
    participants.unmatched.push({
      id: row.id,
      handle: row.handle,
      role: row.role,
      ...(row.response ? { response: row.response } : {}),
      reason,
      ...(reason === 'ambiguous'
        ? { candidates: candidates.get(row.handle ?? '')?.live ?? [] }
        : {}),
    });
  }
  return participants;
}

/** The live records an event is `about`, in logged order. */
function aboutOf(rows: readonly LinkRow[], live: ReadonlySet<string>): string[] {
  return rows.flatMap((r) =>
    r.link === 'about' && r.record_id && live.has(r.record_id) ? [r.record_id] : [],
  );
}

/** Of the records links point at, those that are live and of a visible object. */
async function liveRecords(
  tx: Tx,
  schema: CompiledSchema,
  rows: readonly LinkRow[],
): Promise<Set<string>> {
  const ids = [...new Set(rows.flatMap((r) => (r.record_id ? [r.record_id] : [])))];
  if (ids.length === 0) return new Set();
  const found = await tx<{ id: string }[]>`
    select id from records
    where id = any(${ids}::uuid[]) and deleted_at is null
      and object_type_id = any(${schema.visibleObjectIds}::uuid[])`;
  return new Set(found.map((r) => r.id));
}

/** Links as an event presents them, with what a write `added` among them. */
export async function presentLinks(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  rows: readonly LinkRow[],
  changed: readonly LinkRow[] = [],
): Promise<{ participants: Participants; about: string[]; added: AddedLinks }> {
  const [candidates, live] = await Promise.all([
    matchEmails(tx, workspaceId, schema, ambiguousHandles(rows)),
    liveRecords(tx, schema, rows),
  ]);
  return {
    participants: presentParticipants(rows, live, candidates),
    about: aboutOf(rows, live),
    added: {
      participants: presentParticipants(changed, live, candidates),
      about: aboutOf(changed, live),
    },
  };
}

export async function loadLinks(
  tx: Tx,
  workspaceId: string,
  eventId: string,
): Promise<StoredLink[]> {
  return tx<StoredLink[]>`
    select id, position, handle, role, response, record_id, unmatched_reason, link, added_as,
      record_named
    from event_links
    where workspace_id = ${workspaceId} and event_id = ${eventId}
    order by position`;
}

/** Presents links for a page of records with shared target and email lookups. */
export async function presentLinksByRecord(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  ids: readonly string[],
) {
  if (!ids.length) return new Map<string, { participants: Participants; about: string[] }>();
  const links = await tx<(LinkRow & { event_id: string })[]>`
    select event_id,id,handle,role,response,record_id,unmatched_reason,link from event_links
    where workspace_id=${workspaceId} and event_id=any(${[...ids]}::uuid[])
    order by event_id,position`;
  const [candidates, live] = await Promise.all([
    matchEmails(tx, workspaceId, schema, ambiguousHandles(links)),
    liveRecords(tx, schema, links),
  ]);
  const byEvent = new Map<string, LinkRow[]>(ids.map((id) => [id, []]));
  for (const link of links) byEvent.get(link.event_id)?.push(link);
  return new Map(
    [...byEvent].map(([id, rows]) => [
      id,
      { participants: presentParticipants(rows, live, candidates), about: aboutOf(rows, live) },
    ]),
  );
}

type EventColumnsRow = {
  record_id: string;
  occurred_at: Date;
  channel: string | null;
  external_id: string | null;
  source: EventDetails['source'] | null;
  content: boolean;
  linkedin_sync: boolean;
  recording: EventDetails['recording'] | null;
  conversation: EventDetails['conversation'] | null;
  whatsapp: EventDetails['whatsappDelivery'] | null;
};

/**
 * A voice agent action's outcome, for a `customer_action_calls` row `a` and its
 * extension job `j`. A slow tool may finish after the agent was told `unknown`.
 * Null when no result came back.
 */
export const customerActionOutcome = (tx: Tx) =>
  tx`case when j.status = 'succeeded' then 'done' else a.result->>'outcome' end`;

/**
 * The built-in columns and links of event records, for a page of them, in
 * one read of each table and one shared candidate lookup.
 */
export async function eventDetails(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  events: readonly { id: string; object_type_id: string; data: Record<string, unknown> }[],
): Promise<Map<string, EventDetails>> {
  if (events.length === 0) return new Map();
  const ids = events.map((e) => e.id);
  const [columns, links] = await Promise.all([
    tx<EventColumnsRow[]>`
      select e.record_id,${eventActivityTime(tx)} as occurred_at,e.channel,e.external_id,
        exists(select 1 from event_bodies b where b.workspace_id=e.workspace_id and b.event_id=e.record_id) as content,
        exists(select 1 from linkedin_deltas d where d.workspace_id=e.workspace_id and d.event_id=e.record_id) as linkedin_sync,
        (select jsonb_build_object('id',rec.id,'durationMs',rec.duration_ms,'transcript',rec.transcript,
          'partial',rec.partial,'calendarEntry',rec.calendar_entry,'audio',rec.audio_key is not null)
          || case when rec.notes_status <> 'off' then jsonb_build_object('notesStatus',rec.notes_status) else '{}'::jsonb end
          from recordings rec where rec.workspace_id=e.workspace_id and rec.event_id=e.record_id limit 1) as recording,
        (select json_build_object('id',c.id,'agent',c.agent_id,'version',c.version_id,
          'line',c.line_id,'channel',c.channel,'direction',c.direction,'durationMs',
          (extract(epoch from c.ended_at - coalesce(c.started_at,c.created_at)) * 1000)::bigint,
          'messages',c.turns,'outcome',c.outcome,'actions',coalesce((
            select json_agg(json_build_object('name',a.name,'outcome',coalesce(${customerActionOutcome(tx)},'unknown'))
              order by a.created_at,a.key)
            from customer_action_calls a left join extension_jobs j on j.workspace_id=a.workspace_id and j.id=a.job_id
            where a.workspace_id=c.workspace_id and a.conversation_id=c.id),'[]'::json))
          from customer_conversations c where c.workspace_id=e.workspace_id and c.event_id=e.record_id
            -- A voice agent's. An agent's call is an event with its transcript, like its chats.
            and (c.agent_id is not null or c.preview_by is not null)) as conversation,
        (select jsonb_build_object('status',a.result->>'status','reason',a.result->>'reason')
          from job_actions a where e.channel=${WHATSAPP_TEMPLATE_CHANNEL} and a.workspace_id=e.workspace_id
            and a.id=case when e.channel=${WHATSAPP_TEMPLATE_CHANNEL} and e.external_id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then e.external_id::uuid end
            and a.result->>'eventId'=e.record_id::text and a.kind='whatsapp') as whatsapp,
        case when v.id is null then null else json_build_object('sourceItemId',v.item_id,'revisionId',v.id,'current',v.is_current,'previousEventId',v.previous_event_id) end as source
      from event_records e left join source_revisions v on v.workspace_id=e.workspace_id and v.event_id=e.record_id
      where e.workspace_id = ${workspaceId} and e.record_id = any(${ids}::uuid[])`,
    presentLinksByRecord(tx, workspaceId, schema, ids),
  ]);
  const byRecord = new Map(columns.map((c) => [c.record_id, c]));
  const details = new Map<string, EventDetails>();
  for (const event of events) {
    const row = byRecord.get(event.id);
    if (!row) continue;
    const eventLinks = links.get(event.id);
    details.set(event.id, {
      occurredAt: row.occurred_at.toISOString(),
      channel: row.channel,
      externalId: row.external_id,
      ...eventText(schema.objectsById.get(event.object_type_id), event.data),
      participants: eventLinks?.participants ?? { matched: [], unmatched: [] },
      about: eventLinks?.about ?? [],
      ...(row.source ? { source: row.source } : {}),
      ...(row.content ? { content: true as const } : {}),
      ...(row.linkedin_sync ? { linkedInSync: true as const } : {}),
      ...(row.recording ? { recording: row.recording } : {}),
      ...(row.whatsapp ? { whatsappDelivery: row.whatsapp } : {}),
      ...(row.conversation ? { conversation: row.conversation } : {}),
    });
  }
  return details;
}

/**
 * The identity of a participant when a write is compared with what is
 * stored (1.3): the role, and the handle if there is one, else the record
 * (after merges).
 */
export function participantKey(
  role: string | null,
  handle: string | null,
  recordId: string | null,
) {
  return JSON.stringify([role, handle ? `h:${handle}` : recordId ? `r:${recordId}` : 's']);
}

/** Only safe unresolved rows may be retried; ambiguous rows need a current candidate. */
export function canRematchParticipant(
  row: Pick<LinkRow, 'record_id' | 'unmatched_reason'>,
  participant: NormalizedParticipant,
  candidateIds: readonly string[],
  recordId: string | null,
): boolean {
  if (row.record_id) return false;
  return (
    row.unmatched_reason === 'no_match' ||
    row.unmatched_reason === 'phone_only' ||
    (row.unmatched_reason === 'ambiguous' &&
      participant.recordId !== null &&
      recordId !== null &&
      candidateIds.includes(recordId))
  );
}

/**
 * Locks records `FOR KEY SHARE` in sorted order, following merges (4.2), and
 * reports each one's survivor, whether it is deleted and whether it is an
 * event. Unknown IDs, merge
 * chains too long to follow, and records of hidden or deleted objects are
 * absent: an event links only to records a caller can read.
 */
export async function lockLinkTargets(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  ids: readonly string[],
): Promise<Map<string, CanonicalRecord>> {
  const targets = await lockTargets(tx, workspaceId, [...new Set(ids)]);
  const visible = new Set(schema.visibleObjectIds);
  const events = new Set(schema.eventTypeIds);
  const records = new Map<string, CanonicalRecord>();
  for (const [id, row] of targets) {
    if (row && visible.has(row.object_type_id)) {
      records.set(id, {
        id: row.id,
        deleted: row.deleted_at !== null,
        isEvent: events.has(row.object_type_id),
      });
    }
  }
  return records;
}

/**
 * Remembers on a record's remaining link that someone added the event as
 * `about` it, when that link stands in for the one they added.
 */
export async function keepAddedAbout(tx: Tx, eventId: string, recordIds: readonly string[]) {
  if (!recordIds.length) return;
  await tx`update event_links set added_as = 'about'
    where event_id = ${eventId} and record_id = any(${[...recordIds]}::uuid[])
      and added_as is null`;
}

/**
 * Adds participants and `about` records to an event whose links are
 * `stored` (1.3). A participant already stored (by handle, or by record when
 * it has none) is not added again. Eligible unmatched rows are re-resolved
 * in place; successful resolutions are reported alongside new links. An
 * `about` record already linked to the event is skipped, and a record added
 * as a participant replaces its `about` link: a record is linked once.
 * `about` names live entities only (C4): a new link to an event is refused
 * with `invalid_link`, even the event itself. A link to an event stored before
 * that rule stays, reads as usual and can be removed, and naming it again in a
 * retry is the no-op a retry always is, so no memory changes under anyone.
 *
 * The caller holds the event's row lock (or has just inserted it), so
 * positions never clash. Every record involved is locked `FOR KEY SHARE`
 * before links are compared or written, as relation writes do: a merge
 * locks the record it removes `FOR UPDATE`, so it either commits first and
 * the link goes to the survivor, or waits and then moves the new link too.
 * Returns the event's links after the write and the rows added or resolved.
 */
export async function addLinks(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  eventId: string,
  stored: readonly StoredLink[],
  input: {
    participants: readonly NormalizedParticipant[];
    about: readonly string[];
    resolveHandles?: boolean;
    sharedEmailMatchesOnly?: boolean;
    preserveAbout?: boolean;
  },
): Promise<{ rows: LinkRow[]; changed: LinkRow[] }> {
  const emailMatches =
    input.resolveHandles === false
      ? new Map<string, EmailMatch>()
      : await matchEmails(
          tx,
          workspaceId,
          schema,
          [
            ...new Set(
              input.participants.flatMap((p) =>
                p.handle?.kind === 'email' ? [p.handle.value] : [],
              ),
            ),
          ],
          input.sharedEmailMatchesOnly,
        );
  const records = await lockLinkTargets(tx, workspaceId, schema, [
    ...input.participants.flatMap((p) => (p.recordId ? [p.recordId] : [])),
    ...input.about,
    ...stored.flatMap((r) => (r.record_id ? [r.record_id] : [])),
    ...[...emailMatches.values()].flatMap((m) => m.live),
  ]);
  records.delete(eventId);
  const survivor = (id: string | null) => (id ? (records.get(id)?.id ?? id) : null);

  // Consume stored rows one at a time, preserving duplicate-handle counts.
  const remaining = new Map<string, LinkRow[]>();
  for (const row of stored) {
    if (row.link !== 'participant') continue;
    const key = participantKey(row.role, row.handle, survivor(row.record_id));
    const queue = remaining.get(key) ?? [];
    queue.push(row);
    remaining.set(key, queue);
  }
  const newParticipants: NormalizedParticipant[] = [];
  const retries: { row: LinkRow; participant: NormalizedParticipant }[] = [];
  for (const p of input.participants) {
    const key = participantKey(p.role, p.handle?.value ?? null, survivor(p.recordId));
    const row = remaining.get(key)?.shift();
    if (!row) {
      newParticipants.push(p);
      continue;
    }
    const candidates = (emailMatches.get(p.handle?.value ?? '')?.live ?? []).flatMap((id) => {
      const record = records.get(id);
      return record && !record.deleted ? [record.id] : [];
    });
    if (canRematchParticipant(row, p, candidates, survivor(p.recordId))) {
      retries.push({ row, participant: p });
    }
  }
  const retryResolutions = resolveParticipants(
    retries.map((r) => r.participant),
    records,
    emailMatches,
  );
  const resolved: LinkRow[] = [];
  for (const [index, retry] of retries.entries()) {
    const resolution = retryResolutions[index] as Resolution;
    if (!('recordId' in resolution)) continue;
    const [updated] = await tx<LinkRow[]>`
      update event_links set record_id = ${resolution.recordId}, unmatched_reason = null,
        record_named = ${retry.participant.recordId !== null}
      where id = ${retry.row.id}
      returning id, handle, role, record_id, unmatched_reason, link`;
    if (updated) resolved.push(updated);
  }
  const resolutions = resolveParticipants(newParticipants, records, emailMatches);
  const attending = new Set([
    ...resolutions.flatMap((r) => ('recordId' in r ? [r.recordId] : [])),
    ...resolved.flatMap((r) => (r.record_id ? [r.record_id] : [])),
  ]);

  // A record that now takes part loses its about link.
  const replaced = input.preserveAbout
    ? []
    : stored.filter((r) => r.link === 'about' && attending.has(survivor(r.record_id) as string));
  if (replaced.length > 0) {
    await tx`delete from event_links where id = any(${replaced.map((r) => r.id)}::uuid[])`;
    const added = replaced.flatMap((r) => (r.added_as && r.record_id ? r.record_id : []));
    await keepAddedAbout(tx, eventId, added.map(survivor) as string[]);
  }

  // About records: known and live, not linked already, each once.
  const linked = new Set([
    ...stored.flatMap((r) => (r.record_id ? [survivor(r.record_id) as string] : [])),
    ...attending,
  ]);
  const errors: { index: number; recordId: string; message: string }[] = [];
  let toEvent = false;
  const newAbout: string[] = [];
  const already: string[] = [];
  input.about.forEach((id, index) => {
    if (id === eventId) {
      toEvent = true;
      errors.push({ index, recordId: id, message: 'an event cannot be about itself' });
      return;
    }
    const record = records.get(id);
    if (!record) {
      errors.push({ index, recordId: id, message: 'no record with this ID' });
      return;
    }
    if (linked.has(record.id)) {
      already.push(record.id);
      return;
    }
    if (record.isEvent) {
      toEvent = true;
      errors.push({
        index,
        recordId: record.id,
        message: 'an event cannot be linked to another event; link the entities it concerns',
      });
      return;
    }
    if (record.deleted) {
      errors.push({ index, recordId: record.id, message: 'the record is deleted' });
      return;
    }
    linked.add(record.id);
    newAbout.push(record.id);
  });
  if (toEvent) {
    throw new AppError(
      422,
      'invalid_link',
      'about names people, companies and other entities, never an event',
      { errors },
    );
  }
  if (errors.length > 0) {
    throw new AppError(422, 'invalid_about', 'some about records cannot be used', { errors });
  }
  await keepAddedAbout(tx, eventId, already);

  let position = Math.max(-1, ...stored.map((r) => r.position)) + 1;
  const inserts = [
    ...newParticipants.map((p, n) => {
      const resolution = resolutions[n] as Resolution;
      const matched = 'recordId' in resolution;
      return {
        workspace_id: workspaceId,
        event_id: eventId,
        position: position++,
        handle: p.handle?.value ?? null,
        role: p.role,
        record_id: matched ? resolution.recordId : null,
        unmatched_reason: matched ? null : resolution.reason,
        link: 'participant',
        added_as: 'participant',
        record_named: p.recordId !== null,
      };
    }),
    ...newAbout.map((recordId) => ({
      workspace_id: workspaceId,
      event_id: eventId,
      position: position++,
      handle: null,
      role: null,
      record_id: recordId,
      unmatched_reason: null,
      link: 'about',
      added_as: 'about',
      record_named: false,
    })),
  ];
  const changed =
    inserts.length > 0
      ? await tx<LinkRow[]>`
          insert into event_links ${tx(inserts)}
          returning id, handle, role, record_id, unmatched_reason, link`
      : [];
  const gone = new Set(replaced.map((r) => r.id));
  const updated = new Map(resolved.map((r) => [r.id, r]));
  return {
    rows: [...stored.filter((r) => !gone.has(r.id)).map((r) => updated.get(r.id) ?? r), ...changed],
    changed: [...resolved, ...changed],
  };
}
