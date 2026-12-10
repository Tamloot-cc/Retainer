import { randomUUID } from 'node:crypto';
import {
  canonicalLinkedInProfile,
  EVENT_CONTENT_MAX,
  isoDateTimeSchema,
  LINKEDIN_SNAPSHOT_LIMITS,
  type LinkedInContactResult,
  type LinkedInSkipReason,
  type LinkedInSnapshotResult,
} from '@retainer/shared';
import { z } from 'zod';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { recheckRecorder } from '../db/recorder.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { storeEventBody } from '../memory/event-bodies.js';
import { logEvent } from '../memory/events.js';
import { lockLinkedInThread } from '../memory/linkedin-threads.js';
import { withRead, withWrite } from '../records/service.js';
import { resolveRecordId, type WriteContext } from '../records/write.js';
import type { CompiledObject, CompiledSchema } from '../schema/compiled.js';
import { linkedInBindingField, readWorkspaceBindings } from '../schema/workspace-bindings.js';
import {
  alignWindow,
  deltaTime,
  renderDelta,
  rowKey,
  type StoredRow,
  type TimeQuality,
} from './linkedin-transcript.js';

/**
 * LinkedIn conversations a recorder member imports from Companion
 * (docs/specs/companion-linkedin-sync.md). Each thread is keyed by
 * workspace, member and LinkedIn thread ID; each accepted extension is a
 * new event holding only its new rows, in one `event_bodies` thread.
 */

const channel = 'linkedin';

const threadId = z.string().regex(/^[A-Za-z0-9_=-]{1,256}$/);
const profileUrl = z
  .string()
  .max(1000)
  .refine((url) => canonicalLinkedInProfile(url) !== null, 'Expected a LinkedIn /in/ profile URL.');
const label = z.string().trim().min(1).max(200);
/** Rows compare by their exact time, so a finer precision than milliseconds would collapse. */
const timestamp = isoDateTimeSchema.refine(
  (value) => !/\.\d{4,}/.test(value),
  'Send times with at most millisecond precision.',
);
const row = z
  .strictObject({
    text: z
      .string()
      .max(LINKEDIN_SNAPSHOT_LIMITS.rowText)
      .refine((text) => /\S/.test(text), 'Message text cannot be blank.'),
    sender: label.optional(),
    displayedAt: label.optional(),
    occurredAt: timestamp.optional(),
    approximateOccurredAt: timestamp.optional(),
  })
  .refine(
    (r) => !(r.occurredAt && r.approximateOccurredAt),
    'Send an exact or an approximate time, not both.',
  );

export const linkedInContactInput = z.strictObject({ threadId, profileUrl });
export const linkedInSnapshotInput = z.strictObject({
  threadId,
  profileUrl,
  captureId: z.uuid(),
  expectedRevisionId: z.uuid().nullable(),
  messages: z.array(row).min(1).max(LINKEDIN_SNAPSHOT_LIMITS.rows),
  truncated: z.boolean().optional(),
});
type SnapshotInput = z.infer<typeof linkedInSnapshotInput>;

type Thread = {
  id: string;
  contact_id: string;
  /** Null until the first accepted capture. */
  head: string | null;
  retracted_at: Date | null;
};

function bindingMissing(): AppError {
  return new AppError(
    409,
    'workspace_binding_missing',
    "Bind the workspace contact's LinkedIn profile field and a conversation event type before syncing LinkedIn.",
  );
}

/** The bound contact type, its LinkedIn field and the conversation event type, or 409. */
async function destinations(tx: Tx, workspaceId: string, schema: CompiledSchema) {
  const bindings = await readWorkspaceBindings(tx, workspaceId);
  const contact = bindings && schema.objectsById.get(bindings.contact.object);
  const linkedin = linkedInBindingField(schema, bindings);
  const conversation = bindings && schema.objectsById.get(bindings.conversation.object);
  if (
    !contact ||
    contact.hidden ||
    contact.state.status !== 'active' ||
    !linkedin?.id ||
    !conversation?.isEvent ||
    conversation.hidden ||
    conversation.state.status !== 'active'
  )
    throw bindingMissing();
  return { contact, linkedin: linkedin.id, conversation };
}

/** The one live shared contact whose bound LinkedIn field holds this profile, else null. */
async function matchContact(
  tx: Tx,
  workspaceId: string,
  target: { contact: { id: string }; linkedin: string },
  slug: string,
): Promise<string | null> {
  const rows = await tx<{ id: string }[]>`
    select distinct r.id from record_identifiers i
    join records r on r.id = i.record_id and r.workspace_id = i.workspace_id
    where i.workspace_id = ${workspaceId} and i.kind = 'linkedin' and i.value = ${slug}
      and i.field_id = ${target.linkedin} and r.object_type_id = ${target.contact.id}
      and r.deleted_at is null and r.merged_into_id is null and r.private_to_user is null
    order by r.id limit 2`;
  return rows.length === 1 ? (rows[0]?.id ?? null) : null;
}

async function readThread(tx: Tx, workspaceId: string, userId: string, providerThreadId: string) {
  const [thread] = await tx<Thread[]>`
    select id, contact_id, head, retracted_at from linkedin_threads
    where workspace_id = ${workspaceId} and user_id = ${userId}
      and provider_thread_id = ${providerThreadId}`;
  return thread;
}

/** A deleted thread never syncs again, whatever its profile matches now. */
function refuseRetracted(thread: Thread | undefined) {
  if (thread?.retracted_at)
    throw new AppError(
      409,
      'source_retracted',
      'This LinkedIn conversation was deleted in Retainer and will not sync again.',
    );
}

/** Refuses a thread whose profile now matches a different contact. */
async function checkContact(
  tx: Tx,
  workspaceId: string,
  thread: Thread | undefined,
  contact: string,
) {
  if (!thread) return;
  let stored: string | null = thread.contact_id;
  try {
    stored = await resolveRecordId(tx, workspaceId, thread.contact_id);
  } catch {
    stored = null;
  }
  if (stored !== contact)
    throw new AppError(
      409,
      'thread_contact_changed',
      'This LinkedIn conversation now matches a different contact, so it was not synced.',
    );
}

function recorderOf(caller: Caller) {
  if (!caller.recorder?.linkedIn)
    throw new AppError(403, 'forbidden', 'Reconnect Retainer Companion to allow LinkedIn sync.');
  return caller.recorder;
}

/** `POST /v1/recorder/linkedin/contact`: whether the thread's profile matches, and its head. */
export function lookupLinkedInContact(
  sql: Sql,
  caller: Caller,
  input: z.infer<typeof linkedInContactInput>,
): Promise<LinkedInContactResult> {
  const recorder = recorderOf(caller);
  const profile = canonicalLinkedInProfile(input.profileUrl);
  if (!profile) throw new Error('The profile URL was validated');
  return withRead(
    sql,
    caller,
    async (tx, schema) => {
      await recheckRecorder(tx, caller, true);
      const target = await destinations(tx, caller.workspaceId, schema);
      const thread = await readThread(tx, caller.workspaceId, recorder.userId, input.threadId);
      refuseRetracted(thread);
      const contact = await matchContact(tx, caller.workspaceId, target, profile.slug);
      if (!contact) return { matched: false };
      await checkContact(tx, caller.workspaceId, thread, contact);
      return { matched: true, revisionId: thread?.head ?? null };
    },
    { schema: true },
  );
}

/** Everything a retry must repeat exactly for its capture ID to replay. */
function snapshotRequestHash(input: SnapshotInput, slug: string) {
  return requestHash({
    threadId: input.threadId,
    profile: slug,
    expectedRevisionId: input.expectedRevisionId,
    truncated: input.truncated === true,
    messages: input.messages.map((m) => ({
      text: m.text,
      sender: m.sender ?? null,
      displayedAt: m.displayedAt ?? null,
      occurredAt: m.occurredAt ?? null,
      approximateOccurredAt: m.approximateOccurredAt ?? null,
    })),
  });
}

type Delta = { eventId: string; position: number; rows: StoredRow[] };

async function readDeltas(tx: Tx, workspaceId: string, thread: string): Promise<Delta[]> {
  const rows = await tx<{ event_id: string; position: number; rows: StoredRow[] }[]>`
    select event_id, position, rows from linkedin_deltas
    where workspace_id = ${workspaceId} and thread_id = ${thread}
    order by position`;
  return rows.map((r) => ({ eventId: r.event_id, position: r.position, rows: r.rows }));
}

function summaryFor(quality: TimeQuality, occurredAt: string) {
  if (quality === 'exact') return undefined;
  if (quality === 'approximate') return "Approximate time, from LinkedIn's displayed date.";
  return `Message date unknown; captured from LinkedIn on ${occurredAt.slice(0, 10)}.`;
}

async function writeDelta(
  tx: Tx,
  context: WriteContext,
  target: { conversation: CompiledObject },
  thread: { id: string; contact: string; title: string },
  position: number,
  rows: StoredRow[],
) {
  const { occurredAt, quality } = deltaTime(rows);
  const medium = target.conversation.fieldsByName.get('medium');
  const fields =
    medium?.type === 'select' && medium.settings.options?.some((o) => o.value === 'message')
      ? { [medium.name]: 'message' }
      : {};
  const summary = summaryFor(quality, occurredAt);
  const event = await logEvent(
    tx,
    context,
    {
      type: target.conversation.name,
      channel,
      externalId: requestHash({ thread: thread.id, position }),
      occurredAt,
      title: thread.title,
      ...(summary && { summary }),
      fields,
      participants: [{ recordId: thread.contact }],
      about: [],
    },
    { resolveHandles: false },
  );
  if (!event.created)
    throw new AppError(
      409,
      'linkedin_identity_conflict',
      'LinkedIn evidence identity already in use',
    );
  await storeEventBody(tx, context.workspaceId, {
    eventId: event.id,
    threadId: thread.id,
    occurredAt: new Date(occurredAt),
    body: renderDelta(rows),
  });
  await tx`insert into linkedin_deltas (workspace_id, event_id, thread_id, position, rows)
    values (${context.workspaceId}, ${event.id}, ${thread.id}, ${position}, ${tx.json(rows)})`;
  return event.id;
}

/** `POST /v1/recorder/linkedin/snapshots`: import the new rows of an observed window. */
export function importLinkedInSnapshot(
  sql: Sql,
  caller: Caller,
  input: SnapshotInput,
): Promise<LinkedInSnapshotResult> {
  const recorder = recorderOf(caller);
  const profile = canonicalLinkedInProfile(input.profileUrl);
  if (!profile) throw new Error('The profile URL was validated');
  return withWrite(sql, caller, async (tx, context) => {
    const { workspaceId, schema } = context;
    const identity = { workspaceId, userId: recorder.userId, providerThreadId: input.threadId };
    // Recheck the live grant once this import holds the thread, so one queued
    // behind another cannot land after the member disconnects.
    await lockLinkedInThread(tx, identity);
    await recheckRecorder(tx, caller, true);
    const target = await destinations(tx, workspaceId, schema);
    const existing = await readThread(tx, workspaceId, recorder.userId, input.threadId);
    refuseRetracted(existing);
    const contact = await matchContact(tx, workspaceId, target, profile.slug);
    if (!contact) return { matched: false };
    await checkContact(tx, workspaceId, existing, contact);
    // The mapping exists from the first matched capture, so every capture ID,
    // skipped ones included, keeps a receipt.
    const thread =
      existing ??
      (
        await tx<Thread[]>`
          insert into linkedin_threads (workspace_id, user_id, provider_thread_id, contact_id)
          values (${workspaceId}, ${recorder.userId}, ${input.threadId}, ${contact})
          returning id, contact_id, head, retracted_at`
      )[0];
    if (!thread) throw new Error('LinkedIn thread insert returned no row');

    const hash = snapshotRequestHash(input, profile.slug);
    const [receipt] = await tx<{ request_hash: string; response: LinkedInSnapshotResult }[]>`
      select request_hash, response from linkedin_receipts
      where workspace_id = ${workspaceId} and thread_id = ${thread.id}
        and capture_id = ${input.captureId}`;
    if (receipt) {
      if (receipt.request_hash !== hash)
        throw new AppError(
          409,
          'capture_id_conflict',
          'This capture ID was already used for a different request.',
        );
      return receipt.response;
    }
    const remember = async (result: LinkedInSnapshotResult) => {
      await tx`insert into linkedin_receipts (workspace_id, thread_id, capture_id, request_hash, response)
        values (${workspaceId}, ${thread.id}, ${input.captureId}, ${hash}, ${tx.json(result)})`;
      return result;
    };
    const skip = (reason: LinkedInSkipReason) => remember({ matched: true, skipped: reason });

    if (thread.head !== input.expectedRevisionId)
      throw new AppError(
        409,
        'source_revision_conflict',
        'The LinkedIn conversation changed. Look up its current revision and capture it again.',
      );
    if (input.truncated) return skip('truncated');

    const deltas = await readDeltas(tx, workspaceId, thread.id);
    const stored = deltas.flatMap((d) => d.rows);
    const incoming = input.messages;
    const alignment = alignWindow(
      stored.map(rowKey),
      incoming.map(rowKey),
      incoming.map((m) => m.occurredAt !== undefined),
    );
    const newest = deltas.at(-1);
    if (alignment.kind === 'contained') {
      if (!thread.head || !newest) throw new Error('A contained window has a stored thread');
      return remember({
        matched: true,
        revisionId: thread.head,
        eventId: newest.eventId,
        created: false,
      });
    }
    if (alignment.kind === 'unresolved') return skip('unresolved_overlap');

    const [observed] = await tx<{ now: Date }[]>`select clock_timestamp() as now`;
    const observedAt = (observed?.now ?? new Date()).toISOString();
    const stamp = (rows: typeof incoming): StoredRow[] => rows.map((r) => ({ ...r, observedAt }));
    const parts =
      alignment.kind === 'seed'
        ? { prefix: [], suffix: stamp(incoming) }
        : {
            prefix: stamp(incoming.slice(0, alignment.prefix)),
            suffix: stamp(incoming.slice(incoming.length - alignment.suffix)),
          };
    if ([parts.prefix, parts.suffix].some((rows) => renderDelta(rows).length > EVENT_CONTENT_MAX))
      return skip('transcript_limit');

    const head = randomUUID();
    await tx`update linkedin_threads set head = ${head}, updated_at = clock_timestamp()
      where id = ${thread.id}`;
    const [contactRow] = await tx<
      { label: string }[]
    >`select label from records where id = ${contact}`;
    const about = {
      id: thread.id,
      contact,
      title: `LinkedIn conversation with ${contactRow?.label || 'contact'}`,
    };
    const first = deltas[0]?.position ?? 0;
    const last = newest?.position ?? -1;
    if (parts.prefix.length) await writeDelta(tx, context, target, about, first - 1, parts.prefix);
    const appended = parts.suffix.length
      ? await writeDelta(tx, context, target, about, last + 1, parts.suffix)
      : undefined;
    const eventId = appended ?? newest?.eventId;
    if (!eventId) throw new Error('A LinkedIn import wrote no event');
    return remember({ matched: true, revisionId: head, eventId, created: true });
  });
}
