import { bindingWriteStampSchema } from '@retainer/extension';
import type {
  AddedLinks,
  AttachedEvent,
  EventAttachment,
  EventRetraction,
  LogEventResult,
  MemberReferences,
  PresentedRecord,
  RecordReference,
  SourceReference,
  Via,
} from '@retainer/shared';
import { isoDateTimeSchema, WHATSAPP_TEMPLATE_CHANNEL } from '@retainer/shared';
import type { Fragment } from 'postgres';
import { z } from 'zod';
import { refuseManagedEntry } from '../calendars/entry.js';
import { after, page } from '../db/pagination.js';
import type { Tx } from '../db/tx.js';
import { AppError, notFound, requireUser } from '../errors.js';
import { recordMembers } from '../records/members.js';
import { followMerges } from '../records/participant-matches.js';
import { getRecord, presentRecords, type RecordRow, recordColumns } from '../records/read.js';
import { references } from '../records/references.js';
import { normalizeFieldValue, prepareValues } from '../records/values.js';
import { sameValue } from '../records/winner.js';
import {
  insertRecord,
  type LockedRecord,
  lockRecordsForUpdate,
  type RemovedClaim,
  releaseAndRecompute,
  type WriteContext,
  writeFields,
} from '../records/write.js';
import {
  type CompiledObject,
  type CompiledSchema,
  eventText,
  objectNamed,
} from '../schema/compiled.js';
import type { FieldState } from '../schema/types.js';
import { detachEditedTasks } from '../sources/task-detach.js';
import { eventActivityTime, eventBodyOrder, linkedInDeltaJoin } from './event-bodies.js';
import {
  type AddLinksInput,
  addLinks,
  keepAddedAbout,
  linksInputSchema,
  loadLinks,
  lockLinkTargets,
  normalizeParticipants,
  presentLinks,
} from './event-links.js';

/**
 * Events (1.3, 4.1): records of an event type, for something that happened.
 * Only logging creates them: `log_event` writes the record, its built-in
 * columns, its initial field values and its links in one transaction. Edits
 * later are ordinary assertions; deleting an event retracts what cites it.
 */

/** How far past the server's clock `occurredAt` may be, for clock skew. */
const FUTURE_SKEW = '10 minutes';

export const VOICE_AGENT_CHANNEL = 'voice_agent';

export const logEventInputSchema = z
  .strictObject({
    type: z.string().trim().min(1).max(100),
    channel: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .refine(
        (channel) => channel !== VOICE_AGENT_CHANNEL && channel !== WHATSAPP_TEMPLATE_CHANNEL,
        {
          message: 'This channel is reserved for events logged by Retainer',
        },
      ),
    externalId: z.string().min(1).max(500).optional(),
    occurredAt: isoDateTimeSchema,
    title: z.string().max(500).optional(),
    summary: z.string().max(20_000).optional(),
    fields: z.record(z.string(), z.unknown()).default({}),
    bindings: bindingWriteStampSchema.optional(),
  })
  .extend(linksInputSchema.shape);
export type LogEventInput = z.infer<typeof logEventInputSchema>;

/** An event type by API name; entities and the hidden note type are refused. */
export function requireEventType(schema: CompiledSchema, name: string): CompiledObject {
  const types = [...schema.objectsByName.values()].filter((o) => o.isEvent);
  const object = objectNamed(schema, name);
  if (!object) {
    throw notFound(`event type "${name}"`, { eventTypes: types.map((o) => o.name) });
  }
  if (!object.isEvent) {
    throw new AppError(
      422,
      'not_an_event_type',
      `${object.name} is an entity, not an event type; log events of: ` +
        types.map((o) => o.name).join(', '),
      { eventTypes: types.map((o) => o.name) },
    );
  }
  return object;
}

/** The event type's core fields; every event type has them (6.1). */
function coreOf(object: CompiledObject) {
  if (!object.core) throw new AppError(500, 'internal', `${object.name} has no core fields`);
  return object.core;
}

/**
 * The values `log_event` writes as the event's initial assertions: the core
 * title and summary from the top level, and the other fields from `fields`.
 * Empty text is no value.
 */
function initialValues(object: CompiledObject, input: LogEventInput): Map<FieldState, unknown> {
  const core = coreOf(object);
  const coreNames = [core.title.name, core.summary.name];
  const misplaced = Object.keys(input.fields).filter((name) => coreNames.includes(name));
  if (misplaced.length > 0) {
    throw new AppError(422, 'invalid_values', `pass title and summary at the top level`, {
      errors: misplaced.map((field) => ({
        field,
        message: 'is a core field: pass it as title or summary, not in fields',
      })),
    });
  }
  const values = prepareValues(object, input.fields, 'create');
  for (const [field, text] of [
    [core.title, input.title],
    [core.summary, input.summary],
  ] as const) {
    if (text !== undefined && text !== '') values.set(field, normalizeFieldValue(field, text));
  }
  for (const [field, value] of values) if (value === null) values.delete(field);
  return values;
}

/** Advisory-lock class for event identities (6.2, 6.4). */
const IDENTITY_LOCK_CLASS = 0x5245; // "RE"

/**
 * Serializes everything that touches one event identity in a workspace:
 * concurrent logs of it.
 */
async function lockEventIdentity(
  tx: Tx,
  workspaceId: string,
  channel: string,
  externalId: string,
): Promise<void> {
  await tx`select pg_advisory_xact_lock(${IDENTITY_LOCK_CLASS}::int4,
    hashtext(${JSON.stringify([workspaceId, channel, externalId])}))`;
}

/**
 * Logs an event (4.1). Logging the same `(channel, externalId)` again with
 * the same type, time and initial values returns the existing event with
 * `created: false`, after adding any participants and `about` records it did
 * not have yet (1.3). A different payload is `event_conflict`; an identity
 * whose event was deleted is `event_retracted`. Without an
 * external ID there is no source deduplication.
 */
export async function logEvent(
  tx: Tx,
  context: WriteContext,
  input: LogEventInput,
  options: {
    resolveHandles?: boolean;
    sharedEmailMatchesOnly?: boolean;
  } = {},
): Promise<LogEventResult> {
  const { workspaceId, schema } = context;
  const object = requireEventType(schema, input.type);
  const participants = normalizeParticipants(input.participants);
  const values = initialValues(object, input);
  const occurredAt = new Date(input.occurredAt);
  const [check] = await tx<{ future: boolean }[]>`
    select ${occurredAt}::timestamptz > clock_timestamp() + ${FUTURE_SKEW}::interval as future`;
  if (check?.future) {
    throw new AppError(
      422,
      'invalid_occurred_at',
      'occurredAt is in the future; log events that already happened, with their UTC offset',
      { occurredAt: input.occurredAt },
    );
  }

  if (input.externalId !== undefined) {
    await lockEventIdentity(tx, workspaceId, input.channel, input.externalId);
    const [existing] = await tx<
      { record_id: string; object_type_id: string; deleted_at: Date | null; occurred_at: Date }[]
    >`
      select e.record_id, r.object_type_id, r.deleted_at, e.occurred_at
      from event_records e join records r on r.id = e.record_id
      where e.workspace_id = ${workspaceId} and e.channel = ${input.channel}
        and e.external_id = ${input.externalId}
      for no key update of r`;
    if (existing) {
      // Read under the lock: a delete that committed while this waited is
      // seen here, so a retry never lands on a deleted event (6.2, 6.4).
      if (existing.deleted_at) throw retracted(existing.record_id);
      await checkSameEvent(tx, context, existing, object, occurredAt, values);
      await context.changes?.capture(tx, existing.record_id);
      const stored = await loadLinks(tx, workspaceId, existing.record_id);
      const { rows, changed } = await addLinks(
        tx,
        workspaceId,
        schema,
        existing.record_id,
        stored,
        {
          participants,
          about: input.about,
          resolveHandles: options.resolveHandles,
          sharedEmailMatchesOnly: options.sharedEmailMatchesOnly,
        },
      );
      const links = await presentLinks(tx, workspaceId, schema, rows, changed);
      return {
        id: existing.record_id,
        type: object.name,
        created: false,
        participants: links.participants,
        about: links.about,
        added: links.added,
      };
    }
  }

  const record = await insertRecord(tx, context, object);
  await tx`
    insert into event_records (workspace_id, record_id, occurred_at, channel, external_id)
    values (${workspaceId}, ${record.id}, ${occurredAt}, ${input.channel},
      ${input.externalId ?? null})`;
  // The initial values cite the event itself and were true when it happened.
  await writeFields(tx, context, object, record, values, {
    sourceRecordId: record.id,
    observedAt: occurredAt,
    isInitial: true,
  });
  const { rows } = await addLinks(tx, workspaceId, schema, record.id, [], {
    participants,
    about: input.about,
    resolveHandles: options.resolveHandles,
    sharedEmailMatchesOnly: options.sharedEmailMatchesOnly,
  });
  const links = await presentLinks(tx, workspaceId, schema, rows);
  return {
    id: record.id,
    type: object.name,
    created: true,
    participants: links.participants,
    about: links.about,
  };
}

function retracted(id: string | null): AppError {
  return new AppError(
    409,
    'event_retracted',
    `${id ? `event ${id}` : 'an event'} with this channel and externalId was deleted; ` +
      'log an edited source with a new externalId',
    id ? { id } : {},
  );
}

/**
 * Checks a re-logged event against the one stored under its identity (6.2):
 * the same type and occurrence time, and the same values as its initial
 * assertions, field by field. Later edits do not count: retries compare
 * with what was first logged. A field added since is absent from the
 * original, so a retry that supplies it conflicts; a field deleted since is
 * not compared. Relation values are compared after following merges on
 * both sides, so a retry using the original or the surviving IDs matches.
 */
async function checkSameEvent(
  tx: Tx,
  context: WriteContext,
  existing: { record_id: string; object_type_id: string; occurred_at: Date },
  object: CompiledObject,
  occurredAt: Date,
  values: Map<FieldState, unknown>,
): Promise<void> {
  const conflict = (what: string) =>
    new AppError(
      409,
      'event_conflict',
      `event ${existing.record_id} was already logged with this channel and externalId and a ` +
        `different ${what}. Participants and about records may differ: logging it again adds ` +
        'the new ones. An edited source needs a new externalId; a person can delete the old ' +
        'event if it is wrong',
      { id: existing.record_id },
    );
  if (existing.object_type_id !== object.id) throw conflict('type');
  if (existing.occurred_at.getTime() !== occurredAt.getTime()) throw conflict('occurredAt');

  const initial = await tx<{ field_id: string; value: unknown }[]>`
    select field_id, value from field_assertions
    where workspace_id = ${context.workspaceId} and record_id = ${existing.record_id}
      and is_initial`;
  const original = new Map(initial.map((row) => [row.field_id, row.value]));
  const fields = object.activeFields.filter((f) => !f.settings.isInverse);

  // Relation values on both sides, resolved to their survivors in one read.
  const relationIds = fields
    .filter((f) => f.type === 'relation')
    .flatMap((f) => [values.get(f), original.get(f.id as string)])
    .flatMap((v) => (typeof v === 'string' ? [v] : Array.isArray(v) ? (v as string[]) : []));
  const survivors = await canonicalRecordsAll(tx, context, relationIds);
  const resolve = (field: FieldState, value: unknown) => {
    if (field.type !== 'relation' || value === undefined || value === null) return value;
    if (Array.isArray(value)) {
      return [...new Set(value.map((id) => survivors.get(id as string) ?? id))].sort();
    }
    return survivors.get(value as string) ?? value;
  };

  for (const field of fields) {
    const incoming = resolve(field, values.get(field));
    const stored = resolve(field, original.get(field.id as string));
    const absent = (v: unknown) => v === undefined || v === null;
    if (absent(incoming) && absent(stored)) continue;
    if (absent(incoming) || absent(stored) || !sameValue(incoming, stored)) {
      throw conflict(field.coreRole ?? field.name);
    }
  }
}

/** Survivors of record IDs after merges, including deleted and hidden records. */
async function canonicalRecordsAll(
  tx: Tx,
  context: WriteContext,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const rows = await followMerges(tx, context.workspaceId, ids);
  return new Map(rows.map((r) => [r.start_id, r.id]));
}

/** A live, visible event record, locked for a change to its links. */
async function lockEvent(
  tx: Tx,
  context: WriteContext,
  id: string,
  participants: boolean,
): Promise<{ id: string }> {
  const [row] = await tx<{ id: string; object_type_id: string; deleted_at: Date | null }[]>`
    select r.id, r.object_type_id, r.deleted_at from records r
    where r.id = ${id} and r.workspace_id = ${context.workspaceId}
    for no key update`;
  const object = row && context.schema.objectsById.get(row.object_type_id);
  if (
    !row ||
    !object ||
    object.hidden ||
    object.state.status !== 'active' ||
    object.state.class === 'entity'
  ) {
    throw notFound('event', { id });
  }
  if (row.deleted_at) {
    throw new AppError(404, 'record_deleted', `event ${id} was deleted`, { recordId: id });
  }
  if (participants && object.state.class === 'calendar') await refuseManagedEntry(tx, id);
  // An import locks this row before it replaces the event, so a link is either
  // here in time to be carried over, or refused here.
  const [replaced] = await tx<{ event_id: string }[]>`
    select now.event_id from source_revisions old
    join source_revisions now on now.item_id = old.item_id and now.is_current
    where old.event_id = ${id} and not old.is_current`;
  if (replaced) {
    throw new AppError(
      409,
      'source_superseded',
      `a later import replaced this event; use its current version ${replaced.event_id}`,
      { currentEventId: replaced.event_id },
    );
  }
  return row;
}

/**
 * Settles the links of an event just imported, before anyone can add to them.
 * They are its source's own. When it replaces another version, a participant
 * the source still lists keeps the record found for them, and every link
 * people and agents added moves along. The importer calls this with both
 * events locked.
 */
export async function settleSourceLinks(
  tx: Tx,
  context: WriteContext,
  eventId: string,
  previous?: string,
): Promise<void> {
  const { workspaceId, schema } = context;
  const old = previous ? await loadLinks(tx, workspaceId, previous) : [];
  const targets = await lockLinkTargets(
    tx,
    workspaceId,
    schema,
    old.flatMap(({ record_id }) => record_id ?? []),
  );
  // A record deleted since must not stop the import.
  const usable = old.filter(({ record_id }) => {
    const target = record_id ? targets.get(record_id) : undefined;
    return !record_id || (target && !target.deleted && !target.isEvent);
  });
  const asParticipants = (rows: typeof old) =>
    normalizeParticipants(
      rows.map(({ handle, role, record_id }) => ({
        ...(record_id && { recordId: record_id }),
        ...(handle && { handle }),
        ...(role && { role }),
      })),
    );
  const listed = new Set(
    (await loadLinks(tx, workspaceId, eventId)).flatMap(({ handle }) => handle ?? []),
  );
  // A record someone named for a participant outranks the source's match.
  const named = usable.flatMap((row) => (row.record_named && row.handle ? row.id : []));
  if (named.length)
    await tx`delete from event_links n using event_links p
      where n.workspace_id = ${workspaceId} and n.event_id = ${eventId} and n.link = 'participant'
        and p.workspace_id = ${workspaceId} and p.id = any(${named}::uuid[])
        and n.handle = p.handle and n.role is not distinct from p.role
        and n.record_id is distinct from p.record_id`;
  const matched = usable.filter(
    (row) =>
      row.link === 'participant' &&
      row.added_as !== 'participant' &&
      row.record_id &&
      listed.has(row.handle ?? ''),
  );
  if (matched.length)
    await addLinks(tx, workspaceId, schema, eventId, await loadLinks(tx, workspaceId, eventId), {
      participants: asParticipants(matched),
      about: [],
      resolveHandles: false,
    });
  await tx`update event_links set added_as = null, record_named = false
    where workspace_id = ${workspaceId} and event_id = ${eventId}`;
  if (!usable.length) return;

  const participants = usable.filter((row) => row.added_as === 'participant');
  const about = usable.flatMap((row) =>
    row.added_as === 'about' && row.record_id ? (targets.get(row.record_id)?.id ?? []) : [],
  );
  await addLinks(tx, workspaceId, schema, eventId, await loadLinks(tx, workspaceId, eventId), {
    participants: asParticipants(participants),
    about,
  });
  // The source may send the same ones now. They stay added here as well, and
  // only a record someone named counts as named.
  await tx`update event_links n
    set added_as = coalesce(nullif(p.added_as, 'about'), n.added_as),
      record_named = p.record_named and n.record_id is not distinct from p.record_id
    from event_links p
    where n.workspace_id = ${workspaceId} and n.event_id = ${eventId} and n.link = 'participant'
      and p.workspace_id = ${workspaceId} and p.id = any(${usable.map((row) => row.id)}::uuid[])
      and p.link = 'participant' and n.role is not distinct from p.role
      and n.handle is not distinct from p.handle
      and (n.handle is not null or n.record_id = p.record_id)`;
}

/**
 * Adds participants and `about` records to a logged event, with the same
 * matching as `logEvent` (1.3). Idempotent: links it already has are not
 * added again.
 */
export async function addEventLinks(
  tx: Tx,
  context: WriteContext,
  id: string,
  input: AddLinksInput,
  options: { resolveHandles?: boolean } = {},
): Promise<PresentedRecord & { added: AddedLinks }> {
  const participants = normalizeParticipants(input.participants);
  await lockEvent(tx, context, id, input.participants.length > 0);
  await context.changes?.capture(tx, id);
  const stored = await loadLinks(tx, context.workspaceId, id);
  const { changed, rows } = await addLinks(tx, context.workspaceId, context.schema, id, stored, {
    participants,
    about: input.about,
    resolveHandles: options.resolveHandles,
  });
  const links = await presentLinks(tx, context.workspaceId, context.schema, rows, changed);
  return {
    ...(await getRecord(tx, context.workspaceId, context.schema, id)),
    added: links.added,
  };
}

/**
 * Points a managed event's unresolved participants at people added since it was
 * imported. Only its importer calls this. What the source said stays as it was:
 * no participant is added, removed or moved to another record.
 */
export async function resolveSourceParticipants(
  tx: Tx,
  context: WriteContext,
  eventId: string,
  people: ReadonlyMap<string, string>,
): Promise<void> {
  const [event] = await tx`
    select id from records
    where id = ${eventId} and workspace_id = ${context.workspaceId} and deleted_at is null
    for no key update`;
  if (!event) return;
  const open = await tx<{ id: string; handle: string }[]>`
    select id, handle from event_links
    where workspace_id = ${context.workspaceId} and event_id = ${eventId}
      and link = 'participant' and record_id is null
      and handle = any(${[...people.keys()]}::text[])`;
  if (!open.length) return;
  const targets = await lockLinkTargets(tx, context.workspaceId, context.schema, [
    ...new Set(people.values()),
  ]);
  await context.changes?.capture(tx, eventId);
  for (const { id, handle } of open) {
    const target = targets.get(people.get(handle) ?? '');
    if (!target || target.deleted || target.isEvent) continue;
    await tx`update event_links set record_id = ${target.id}, unmatched_reason = null
      where id = ${id} and record_id is null`;
    // As in addLinks: a record that now takes part loses its about link.
    const [about] = await tx<{ added_as: string | null }[]>`delete from event_links
      where workspace_id = ${context.workspaceId} and event_id = ${eventId}
        and link = 'about' and record_id = ${target.id} returning added_as`;
    if (about?.added_as) await keepAddedAbout(tx, eventId, [target.id]);
  }
}

/**
 * Removes one participant, or one record from the `about` list, from an
 * event (1.3). Only a person removes links: what an agent logged stays
 * until someone decides otherwise.
 */
export async function removeEventLink(
  tx: Tx,
  context: WriteContext,
  id: string,
  target: { participant: string } | { about: string },
): Promise<PresentedRecord> {
  requireUser(context.actor, 'remove a participant or an about record');
  await lockEvent(tx, context, id, 'participant' in target);
  await context.changes?.capture(tx, id);
  // The about record is locked and followed through merges, as in addLinks,
  // so a merge cannot move its link to the survivor before the delete runs.
  const match =
    'participant' in target
      ? tx`link = 'participant' and id = ${target.participant}`
      : tx`link = 'about' and record_id = ${
          (await lockLinkTargets(tx, context.workspaceId, context.schema, [target.about])).get(
            target.about,
          )?.id ?? target.about
        }`;
  const [removed] = await tx<{ id: string }[]>`
    delete from event_links
    where workspace_id = ${context.workspaceId} and event_id = ${id} and ${match}
    returning id`;
  if (!removed) {
    throw 'participant' in target
      ? notFound('participant', { id: target.participant, event: id })
      : notFound('about record', { id: target.about, event: id });
  }
  return getRecord(tx, context.workspaceId, context.schema, id);
}

/** A live event cited as a source, and when it happened (rules 2.1, 2.2). */
export type CitedSource = { id: string; occurredAt: Date };

/**
 * Locks a cited event `FOR KEY SHARE` for the rest of the transaction.
 * Deleting an event locks it `FOR UPDATE`, so a write citing it either
 * commits before the deletion (which then retracts its claims) or sees it
 * deleted. Take this before any record lock. Only a live event record of a
 * visible type in this workspace can be a source: an entity record and
 * other workspaces' records cannot.
 */
export async function lockSource(
  tx: Tx,
  context: Pick<WriteContext, 'workspaceId' | 'schema'>,
  recordId: string,
): Promise<CitedSource> {
  const [row] = await tx<
    {
      id: string;
      object_type_id: string;
      deleted_at: Date | null;
      occurred_at: Date | null;
      current_evidence: boolean;
    }[]
  >`
    select r.id, r.object_type_id, r.deleted_at, e.occurred_at, ${currentSourceEvidence(tx, tx`r.id`)} as current_evidence from records r
    left join event_records e on e.record_id = r.id
    where r.id = ${recordId} and r.workspace_id = ${context.workspaceId}
    for key share of r`;
  const object = row && context.schema.objectsById.get(row.object_type_id);
  if (!row || !object || object.hidden || !row.occurred_at) {
    throw new AppError(
      422,
      'invalid_source',
      row && object && !object.isEvent
        ? `source ${recordId} is a ${object.name}, not an event; a source is an event record: ` +
            'log it with log_event first and pass the id it returns'
        : `source ${recordId} is not an event in this workspace; log it with log_event first ` +
            'and pass the id it returns',
      { source: recordId },
    );
  }
  if (row.deleted_at) {
    throw new AppError(409, 'source_retracted', `source event ${row.id} was deleted`, {
      source: row.id,
    });
  }
  if (!row.current_evidence)
    throw new AppError(
      409,
      'source_superseded',
      'this source revision was superseded; cite its current evidence',
      { source: row.id },
    );
  return { id: row.id, occurredAt: row.occurred_at };
}

/**
 * The deletion lifecycle of events (6.4), after they are soft-deleted and
 * locked `FOR UPDATE`: every field assertion on other records that cites
 * one of them becomes `retracted`, the fields where one was winning are
 * recomputed, and facts left with no live source are hidden on read. A
 * retracted assertion is never eligible again, so an older superseded claim
 * from the same source cannot win either (rule 2.4). The events' own
 * initial values stay with them.
 */
export async function retractEventClaims(
  tx: Tx,
  context: WriteContext,
  eventIds: readonly string[],
): Promise<EventRetraction> {
  if (eventIds.length === 0) {
    return { retractedAssertions: 0, recomputedRecordIds: [], hiddenFactIds: [] };
  }
  const ids = [...eventIds];
  // No new claim can cite the events now: writers lock their source first.
  const affectedRecords = async () =>
    (
      await tx<{ record_id: string }[]>`
    select distinct record_id from field_assertions
    where workspace_id = ${context.workspaceId} and source_record_id = any(${ids}::uuid[])
      and record_id <> all(${ids}::uuid[])
      and status in ('active', 'superseded', 'pending_review')
    union select record_id from source_tasks where source_event_id=any(${ids}::uuid[]) and state='synced'`
    ).map((a) => a.record_id);
  // The first read takes no lock, so a merge that commits before the lock is
  // granted can move a citing claim to a record not yet locked. Read again
  // under the locks until the set is stable; a locked record keeps its claims.
  const locked: LockedRecord[] = [];
  for (let pending = await affectedRecords(); pending.length > 0; ) {
    locked.push(...(await lockRecordsForUpdate(tx, context.workspaceId, pending)));
    const held = new Set(locked.map((r) => r.id));
    pending = (await affectedRecords()).filter((id) => !held.has(id));
  }
  await detachEditedTasks(tx, context, locked, ids);
  const retracted = await tx<RemovedClaim[]>`
    with target as (
      select id, record_id, field_id, status from field_assertions
      where workspace_id = ${context.workspaceId} and source_record_id = any(${ids}::uuid[])
        and record_id <> all(${ids}::uuid[])
        and status in ('active', 'superseded', 'pending_review')
    )
    update field_assertions a set status = 'retracted'
    from target t where a.id = t.id
    returning t.record_id, t.field_id, t.status`;
  // A claim from these very events on a record later in the order must not
  // block another record's previous value from coming back.
  const recomputed = await releaseAndRecompute(tx, context, locked, retracted);
  const hidden = await tx<{ id: string }[]>`
    select distinct f.id from facts f
    join fact_sources s on s.fact_id = f.id and s.source_record_id = any(${ids}::uuid[])
    where f.workspace_id = ${context.workspaceId} and f.deleted_at is null
      and not exists (${liveFactSource(tx, tx`f.id`)})
    order by f.id`;
  return {
    retractedAssertions: retracted.length,
    recomputedRecordIds: recomputed,
    hiddenFactIds: hidden.map((f) => f.id),
  };
}

/**
 * A current fact, as `f` (2.1, 5; personal memory 4.9): not retracted,
 * superseded, replaced or ended, and supported (2.1).
 */
export function currentFact(tx: Tx): Fragment {
  return tx`f.deleted_at is null and f.superseded_by is null and f.replaced_at is null
    and f.valid_to is null and ${supportedFact(tx, tx`f.id`)}`;
}

/**
 * A fact is supported while it rests on at least one live event, or when it
 * never cited one: then its actor is the source, as for a field write (2.1).
 * A fact whose cited events were all deleted is not supported.
 */
export function supportedFact(tx: Tx, factId: Fragment): Fragment {
  return tx`(exists (${liveFactSource(tx, factId)})
    or not exists (select 1 from fact_sources s where s.fact_id = ${factId}))`;
}

/** `select … from` a fact's live sources: events not deleted (2.1). */
export function liveFactSource(tx: Tx, factId: Fragment): Fragment {
  return tx`select 1 from fact_sources s
    join records src on src.id = s.source_record_id and src.deleted_at is null
    where s.fact_id = ${factId} and ${currentSourceEvidence(tx, tx`src.id`)}`;
}

/** Historical citations still resolve by ID; normal activity and new derivations use current evidence. */
export function currentSourceEvidence(tx: Tx, event: Fragment): Fragment {
  return tx`not exists(select 1 from source_revisions revision where revision.event_id=${event} and not revision.is_current)`;
}

/**
 * The event type's `medium` value for `medium`, or none when the type has no
 * medium field or classifies medium differently.
 */
export function mediumFields(object: CompiledObject, medium: string): Record<string, unknown> {
  const field = object.fieldsByName.get('medium');
  if (!field) return {};
  try {
    return { [field.name]: normalizeFieldValue(field, medium) };
  } catch {
    return {};
  }
}

/**
 * Every event of a thread remains citable, while activity shows the newest one
 * per thread. A thread is either all LinkedIn deltas, newest by position, or
 * has none and keeps its time order.
 */
export function currentActivityEvidence(tx: Tx, event: Fragment): Fragment {
  return tx`${currentSourceEvidence(tx, event)}
    and not exists(
      select 1 from event_bodies m
      left join whatsapp_messages wm on wm.workspace_id=m.workspace_id and wm.event_id=m.event_id
      ${linkedInDeltaJoin(tx, 'm', 'lm')}
      where m.event_id=${event} and case
        when lm.position is not null then exists(
          select 1 from linkedin_deltas ln
          where ln.workspace_id=lm.workspace_id and ln.thread_id=lm.thread_id
            and ln.position>lm.position)
        else exists(
          select 1 from event_bodies newer
          left join whatsapp_messages wn on wn.workspace_id=newer.workspace_id
            and wn.event_id=newer.event_id
          where newer.workspace_id=m.workspace_id and newer.thread_id=m.thread_id
            and (${eventBodyOrder(tx, 'newer', 'wn')})>(${eventBodyOrder(tx, 'm', 'wm')}))
      end
    )`;
}

/**
 * The live, visible event a claim cites, as callers see it (6.4), from a
 * row that left-joined it: null when it is gone or hidden.
 */
export function presentSource(
  schema: CompiledSchema,
  row: {
    source_record_id: string | null;
    source_type: string | null;
    source_data: Record<string, unknown> | null;
    occurred_at: Date | null;
  },
): SourceReference | null {
  if (!row.occurred_at || !row.source_record_id || !row.source_type) return null;
  const object = schema.objectsById.get(row.source_type);
  return {
    id: row.source_record_id,
    type: object?.name ?? 'unknown',
    title: eventText(object, row.source_data ?? {}).title,
    occurredAt: row.occurred_at.toISOString(),
  };
}

/** The precedence of attachment kinds (7.1): a lower rank wins. */
const VIA_RANK = { participant: 1, about: 2, field: 3, rollup: 4 } as const;

/**
 * Events directly attached to a record (6.3, 7.1): it took part, the event
 * is about it, or one of the event's own relation fields points at it. One
 * row per event, with the attachment that wins by precedence; among several
 * relation fields, the one with the smallest field ID. Live events of
 * visible types only.
 */
export function directAttachments(
  tx: Tx,
  schema: CompiledSchema,
  workspaceId: string,
  record: string | Fragment,
  link?: EventAttachment,
  eventTypeIds: string[] = schema.eventTypeIds,
): Fragment {
  const recordId = typeof record === 'string' ? tx`${record}::uuid` : record;
  const fieldIds = schema.eventRelationFieldIds;
  const want = (kind: EventAttachment) => !link || link === kind;
  const parts: Fragment[] = [];
  if (want('participant') || want('about')) {
    const kinds = (['participant', 'about'] as const).filter(want);
    parts.push(tx`
      select l.event_id, min(case l.link when 'participant' then ${VIA_RANK.participant}::int
          else ${VIA_RANK.about}::int end) as rank, null::uuid as field_id
      from event_links l
      where l.workspace_id = ${workspaceId} and l.record_id = ${recordId}
        and l.link = any(${kinds as unknown as string[]}::text[])
      group by l.event_id`);
  }
  if (want('field') && fieldIds.length > 0) {
    parts.push(tx`
      select l.source_record_id as event_id, ${VIA_RANK.field}::int as rank,
        min(l.field_id::text)::uuid as field_id
      from record_links l
      where l.workspace_id = ${workspaceId} and l.target_record_id = ${recordId}
        and l.field_id = any(${fieldIds}::uuid[])
      group by l.source_record_id`);
  }
  if (parts.length === 0) {
    parts.push(tx`select null::uuid as event_id, 0 as rank, null::uuid as field_id where false`);
  }
  const union = parts.reduce((a, b) => tx`${a} union all ${b}`);
  return tx`(
    select distinct on (a.event_id) a.event_id, a.rank, a.field_id
    from (${union}) a
    join records ev on ev.id = a.event_id and ev.deleted_at is null
      and ev.object_type_id = any(${eventTypeIds}::uuid[])
    where ${currentActivityEvidence(tx, tx`ev.id`)}
    order by a.event_id, a.rank, a.field_id)`;
}

/** A row of `eventHistory`: one event and the attachment that wins. */
export type HistoryRow = {
  event_id: string;
  occurred_at: Date;
  rank: number;
  field_id: string | null;
  via_record_id: string | null;
};

/**
 * The events in a record's history (7.1, 7.2): those attached to it
 * directly and, unless `link` asks for one direct kind, those attached
 * directly to a live record that points at it through a `rollUpEvents`
 * field. One row per event, with the attachment that wins: a direct kind
 * first (participant, about, field), then a rollup, the smallest field ID
 * and then source record ID among several. Never more than one hop: what a
 * source has only by rollup stays with it.
 *
 * `where` bounds the events by (occurred_at, id), for a keyset page or a
 * time range, and `eventTypeIds` narrows them to some event types (visible
 * ones only). With `limit`, the rows are at least the newest `limit` of
 * those, merged from each source's own newest `limit`: an event's position among one source's events is never later
 * than its position overall, so they hold the page and every path to its
 * events, and the full fan-out is never gathered. The caller orders and
 * limits. Without `limit`, every event, for counts.
 */
export function eventHistory(
  tx: Tx,
  schema: CompiledSchema,
  workspaceId: string,
  recordId: string,
  options: {
    link?: EventAttachment;
    limit?: number;
    where?: (time: Fragment, id: Fragment) => Fragment;
    eventTypeIds?: string[];
  } = {},
): Fragment {
  return tx`(
    select distinct on (m.event_id) m.event_id, m.occurred_at, m.rank, m.field_id,
      m.via_record_id
    from (${historyBranches(tx, schema, workspaceId, recordId, options)}) m
    order by m.event_id, m.rank, m.field_id, m.via_record_id)`;
}

/** Every path to every event in a record's history, before deduplication. */
function historyBranches(
  tx: Tx,
  schema: CompiledSchema,
  workspaceId: string,
  recordId: string,
  options: Parameters<typeof eventHistory>[4] = {},
): Fragment {
  const { link, limit, where } = options;
  const types = options.eventTypeIds
    ? options.eventTypeIds.filter((id) => schema.eventTypeIds.includes(id))
    : schema.eventTypeIds;
  const newest = (events: Fragment) => tx`
    select d.event_id, ${eventActivityTime(tx)} as occurred_at, d.rank, d.field_id
    from ${events} d
    join event_records e on e.record_id = d.event_id
    where ${where ? where(eventActivityTime(tx), tx`d.event_id`) : tx`true`}
    ${limit === undefined ? tx`` : tx`order by occurred_at desc, d.event_id desc limit ${limit}`}`;
  const branches = [
    tx`select t.*, null::uuid as via_record_id
      from (${newest(directAttachments(tx, schema, workspaceId, recordId, link, types))}) t`,
  ];
  const fieldIds = link ? [] : schema.rollUpFieldIds;
  if (fieldIds.length > 0) {
    branches.push(tx`
      select t.event_id, t.occurred_at, ${VIA_RANK.rollup}::int as rank, s.field_id,
        s.source_record_id as via_record_id
      from record_links s
      join records src on src.id = s.source_record_id and src.deleted_at is null
      cross join lateral (${newest(
        directAttachments(tx, schema, workspaceId, tx`s.source_record_id`, undefined, types),
      )}) t
      where s.target_record_id = ${recordId} and s.field_id = any(${fieldIds}::uuid[])
        and s.workspace_id = ${workspaceId} and s.source_record_id <> ${recordId}`);
  }
  return branches.reduce((a, b) => tx`${a} union all ${b}`);
}

/** The number of events in a record's history, each counted once (7.2). */
export async function countEventHistory(
  tx: Tx,
  schema: CompiledSchema,
  workspaceId: string,
  recordId: string,
): Promise<number> {
  // Counts distinct events over every path, without choosing each one's
  // winning attachment, which only a page needs.
  const [row] = await tx<{ total: string }[]>`
    select count(distinct m.event_id) as total
    from (${historyBranches(tx, schema, workspaceId, recordId)}) m`;
  return Number(row?.total ?? 0);
}

/** How a row from `directAttachments` or `eventHistory` presents its attachment. */
export function viaOf(
  schema: CompiledSchema,
  row: { rank: number; field_id: string | null; via_record_id?: string | null },
): Via {
  if (row.rank === VIA_RANK.participant) return { kind: 'participant' };
  if (row.rank === VIA_RANK.about) return { kind: 'about' };
  const field = row.field_id
    ? schema.fieldOwners.get(row.field_id)?.fieldsById.get(row.field_id)
    : undefined;
  const name = field?.name ?? 'unknown';
  if (row.rank === VIA_RANK.rollup && row.via_record_id) {
    return { kind: 'rollup', field: name, record: row.via_record_id };
  }
  return { kind: 'field', field: name };
}

/**
 * A page of a record's event history (7.1, 7.2), newest first, each event
 * once with how it is attached. Keyset on (occurred_at, id).
 */
export async function attachedEventPage(
  tx: Tx,
  schema: CompiledSchema,
  workspaceId: string,
  recordId: string,
  limit: number,
  cursor?: string,
  link?: EventAttachment,
  channel?: string,
  includeChannels = false,
): Promise<{
  channels?: string[];
  items: AttachedEvent[];
  nextCursor: string | null;
  references: Record<string, RecordReference>;
  members: MemberReferences;
}> {
  const history = eventHistory(tx, schema, workspaceId, recordId, {
    link,
    where: (time, id) =>
      tx`(${after(tx, time, id, cursor, true)}) and ${channel ? tx`e.channel = ${channel}` : tx`true`}`,
    limit: limit + 1,
  });
  const rows = await tx<
    (RecordRow & Omit<HistoryRow, 'event_id' | 'occurred_at'> & { stamp: string })[]
  >`
    select ${recordColumns(tx, 'r')}, h.occurred_at::text as stamp,
      h.rank, h.field_id, h.via_record_id
    from ${history} h
    join records r on r.id = h.event_id
    order by h.occurred_at desc, h.event_id desc
    limit ${limit + 1}`;
  const result = page(rows, limit);
  const presented = await presentRecords(tx, schema, result.items);
  const items = presented.flatMap((record, i): AttachedEvent[] => {
    const row = result.items[i];
    return row && record.event ? [{ ...record, event: record.event, via: viaOf(schema, row) }] : [];
  });
  // Offer sources from older pages too. The common single-page read needs no extra query.
  let channels: string[] | undefined;
  if (includeChannels && !cursor && !channel && !link) {
    channels = result.nextCursor
      ? (
          await tx<{ channel: string }[]>`
          select distinct e.channel from ${eventHistory(tx, schema, workspaceId, recordId)} h
          join event_records e on e.record_id=h.event_id where e.channel is not null
          order by e.channel`
        ).map((row) => row.channel)
      : [...new Set(items.flatMap(({ event }) => (event.channel ? [event.channel] : [])))].sort();
  }
  return {
    items,
    nextCursor: result.nextCursor,
    ...(channels ? { channels } : {}),
    references: await eventReferences(tx, schema, items),
    members: await recordMembers(tx, schema, items),
  };
}

export function eventReferences(
  tx: Tx,
  schema: CompiledSchema,
  items: Pick<AttachedEvent, 'via' | 'event'>[],
) {
  // Labels for every record the page names, in one read, so a client never
  // fetches one per participant.
  const named = items.flatMap(({ event, via }) => [
    ...event.participants.matched.map((p) => p.recordId),
    ...event.participants.unmatched.flatMap((p) => p.candidates ?? []),
    ...event.about,
    ...(via.kind === 'rollup' ? [via.record] : []),
  ]);
  return references(tx, schema, [...new Set(named)]);
}
