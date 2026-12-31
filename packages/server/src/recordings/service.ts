import { randomBytes } from 'node:crypto';
import {
  LIVE_MEDIA_TYPES,
  type NameSpeakersInput,
  RECORDING_LIMITS,
  type RecorderPerson,
  type RecordingConfig,
  type RecordingElsewhere,
  type RecordingNotes,
  type RecordingPartInput,
  type RecordingPartTransfer,
  type RecordingPlayback,
  type RecordingSettings,
  type RecordingSettingsInput,
  type RecordingTranscriptPage,
  type RecordingView,
  type SealRecordingInput,
  type StartRecordingInput,
  type StartRecordingResult,
  sealRecordingSchema,
  startRecordingSchema,
  UPLOAD_MEDIA_TYPES,
  type UpdateRecordingInput,
  type WorkspaceBindingsInput,
  writeRules,
} from '@retainer/shared';
import type { Fragment } from 'postgres';
import { type Caller, canApproveDestructive } from '../caller.js';
import type { Sql } from '../db/client.js';
import { recheckRecorder } from '../db/recorder.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import type { FileStorage } from '../file-storage/contract.js';
import { requestHash } from '../idempotency.js';
import { log } from '../log.js';
import { normalizeParticipants } from '../memory/event-links.js';
import { withRead, withWrite } from '../records/service.js';
import type { CompiledObject, CompiledSchema } from '../schema/compiled.js';
import { readWorkspaceBindings } from '../schema/workspace-bindings.js';
import { entryDefaults, loggedDefaults } from './entry-defaults.js';
import { eraseAudioOf, erasePartsOf, forgetTranscriptsOf } from './erasure.js';
import {
  canAddWithoutText,
  hasAudio,
  move,
  NOW,
  recallDiscardedContent,
  retryTarget,
  wakeRecall,
} from './moves.js';
import {
  applyRecordingNotesSettings,
  configuredNotesField,
  personMapping,
  readNotesSettings,
  recordingNotesTypeIds,
} from './notes-settings.js';
import { searchPeople } from './people.js';
import { type RecallUploadAccess, recallRefSchema } from './recall.js';
import { presentRecording, redactDiscardedRecall } from './rows.js';
import { eventSpeakers, type SpeakerEntry } from './speakers.js';
import type { PartRow, RecordingRow } from './types.js';

/**
 * Recordings for one caller (docs/specs/recording.md §5, §9, §10): the
 * rows, their status moves and their reads. Each call is one short
 * transaction; storage is signed after it commits. The worker jobs that
 * join, transcribe and log are in `worker/recordings.ts`.
 */

/** Signed part, playback and provider addresses last an hour (§5.6). */
export const ADDRESS_SECONDS = 3600;
/** A live recording with no new part and no seal for this long is sealed by the server (§5.3). */
export const SILENT_HOURS = 24;
/** Other recordings of the same meeting count for this long after they started (§5.4). */
const SAME_MEETING_HOURS = 8;
/** Turns per page of `GET /recordings/:id/transcript`. */
const TURNS_PAGE = 500;
/** Advisory-lock class for a workspace's recording storage budget. */
const BUDGET_LOCK = 21066;

export async function lockRecordingBudget(tx: Tx, workspaceId: string) {
  await tx`select pg_advisory_xact_lock(${BUDGET_LOCK}::int4,hashtext(${workspaceId}))`;
}

export async function recordingUsage(tx: Tx): Promise<number> {
  const [row] = await tx<{ bytes: string }[]>`
      select (coalesce((select sum(bytes) from recording_parts),0)
        + coalesce((select sum(audio_bytes) from recordings where audio_key is not null),0))::text as bytes`;
  return Number(row?.bytes ?? 0);
}

export type RecordingOptions = {
  /** One recording's limit (`RETAINER_RECORDING_MAX_BYTES`). */
  maxBytes: number;
  /** Stored audio per workspace (`RETAINER_RECORDING_QUOTA_BYTES`). */
  quotaBytes: number;
  /** Whether a speech key is configured (§6.1). */
  transcription: boolean;
  /** Who the audio goes to, in plain words, for the notice (§6.3). */
  provider?: string;
  recall?: RecallUploadAccess | undefined;
  recallWebhookSecrets?: readonly string[] | undefined;
  notes?: boolean;
};

export const unavailable = () =>
  new AppError(
    503,
    'recording_unavailable',
    'recording needs file storage, which this server does not have (RETAINER_FILE_STORAGE)',
  );

/**
 * Who records, as `recordings.owner` stores it (§7): the signed-in person,
 * the person who connected an app, or `key:<actor id>` for a person's own
 * key. Agents and extensions cannot record.
 */
export function ownerOf(caller: Caller): string | null {
  if (caller.staff || caller.run || caller.installation || caller.agent) return null;
  if (caller.recorder) return caller.recorder.userId;
  if (caller.userId) return caller.userId;
  if (caller.connectedBy) return caller.connectedBy;
  if (caller.actor.type === 'user') return `key:${caller.actor.id}`;
  return null;
}

const liveRecordingEvent = (tx: Tx, schema: CompiledSchema, eventId: string | Fragment) =>
  tx`select 1 from records where id=${eventId} and deleted_at is null
    and object_type_id=any(${schema.visibleObjectIds}::uuid[])`;

/** Pick one recording the caller owns per entry, preferring a logged meeting. */
export async function ownCalendarRecordings(
  tx: Tx,
  schema: CompiledSchema,
  caller: Caller,
  entries: string[],
) {
  const owner = ownerOf(caller);
  if (!owner || !entries.length) return [];
  return tx<{ calendar_entry: string; id: string; event_id: string | null }[]>`
    select distinct on (calendar_entry) calendar_entry,id,event_id
    from recordings rec
    where workspace_id=${caller.workspaceId} and owner=${owner} and status<>'discarded'
      and calendar_entry=any(${entries}::uuid[])
      and (event_id is null or exists(${liveRecordingEvent(tx, schema, tx`rec.event_id`)}))
    order by calendar_entry,(event_id is not null) desc,started_at desc,id desc`;
}

/** A workspace admin who is a person: they see and manage every recording (§10.1). */
export function isAdmin(caller: Caller): boolean {
  return (
    !caller.run &&
    !caller.installation &&
    caller.scopes.includes('admin') &&
    ownerOf(caller) !== null
  );
}

const notOpen = (status: string) =>
  new AppError(409, 'recording_not_open', `the recording is ${status}, not open`, { status });

/** An event type a recording may become: an event type that can be logged with a title alone (§7). */
export function eventTypeProblem(object: CompiledObject | undefined) {
  // A deleted (deprecated) or hidden type is as good as missing.
  if (!object?.isEvent || object.state.status !== 'active' || object.hidden)
    return 'missing' as const;
  const title = object.core?.title.id;
  const required = object.activeFields.filter(
    (f) => f.id !== title && !f.settings.isInverse && writeRules(f).required,
  );
  return required.length ? ('required_fields' as const) : null;
}

type SettingsRow = {
  enabled: boolean;
  keep_audio_days: 30 | 90 | null;
};

export async function readSettings(tx: Tx, lock = false) {
  const [row] = await tx<(SettingsRow & { event_type_id: string | null })[]>`
    select enabled,keep_audio_days,event_type_id from recording_settings ${lock ? tx`for update` : tx``}`;
  return row ?? { enabled: false, keep_audio_days: null, event_type_id: null };
}

export class Recordings {
  constructor(
    private readonly sql: Sql,
    private readonly storage: FileStorage | undefined,
    private readonly options: RecordingOptions,
  ) {}

  private adapter(): FileStorage {
    if (!this.storage) throw unavailable();
    return this.storage;
  }

  private async parts(tx: Tx, id: string): Promise<PartRow[]> {
    return tx<
      PartRow[]
    >`select index,bytes,sha256,object_key from recording_parts where recording_id=${id} order by index`;
  }

  private async view(
    tx: Tx,
    stored: RecordingRow,
    caller: Caller,
    includeNotesText = false,
  ): Promise<RecordingView> {
    const row = redactDiscardedRecall(stored);
    const owner = ownerOf(caller);
    const admin = isAdmin(caller);
    const defaults =
      row.calendar_entry && (row.title === null || !row.participants.length)
        ? row.event_id
          ? await loggedDefaults(tx, row.event_id)
          : await entryDefaults(tx, row.calendar_entry)
        : null;
    const recording = presentRecording(
      {
        ...row,
        title: row.title ?? defaults?.title ?? null,
        participants: row.participants.length ? row.participants : (defaults?.participants ?? []),
      },
      row.status === 'open' && row.intake === 'parts' ? await this.parts(tx, row.id) : [],
      {
        owner,
        admin,
        manage:
          (owner === row.owner || admin) &&
          (caller.scopes.includes('write') || caller.scopes.includes('admin')),
      },
    );
    if (includeNotesText && row.notes_status === 'ready' && owner === row.owner)
      recording.aiNotes = await this.readNotes(tx, row);
    return recording;
  }

  /** The row, locked, if the caller is its owner (or, with `admin`, a workspace admin). */
  private async managed(
    tx: Tx,
    caller: Caller,
    id: string,
    who: 'owner' | 'admin',
  ): Promise<RecordingRow> {
    const [row] = await tx<RecordingRow[]>`select * from recordings where id=${id} for update`;
    const owner = ownerOf(caller);
    if (!row || !owner) throw notFound('recording', { id });
    await recheckRecorder(tx, caller, true);
    if (row.owner === owner) return row;
    if (who === 'admin' && isAdmin(caller)) return row;
    throw notFound('recording', { id });
  }

  /** Can the caller see this recording: its owner, an admin, or anyone who sees its event (§10.1). */
  private async visible(
    tx: Tx,
    caller: Caller,
    schema: CompiledSchema,
    id: string,
  ): Promise<RecordingRow> {
    const [row] = await tx<RecordingRow[]>`select * from recordings where id=${id}`;
    await recheckRecorder(tx, caller);
    if (!row || (caller.recorder && row.owner !== ownerOf(caller)))
      throw notFound('recording', { id });
    // Once the event exists it decides, for everyone: a deleted event hides
    // its transcript from its recorder and admins too (§10.1, §11).
    if (row.event_id) {
      const [event] = await liveRecordingEvent(tx, schema, row.event_id);
      if (event) return row;
      throw notFound('recording', { id });
    }
    if (ownerOf(caller) === row.owner || isAdmin(caller)) return row;
    throw notFound('recording', { id });
  }

  private quotaExceeded() {
    return new AppError(429, 'storage_quota_exceeded', 'the workspace has no room for more audio', {
      retryAfterSeconds: 60,
    });
  }

  private async checkLinks(
    tx: Tx,
    input: {
      participants?: StartRecordingInput['participants'];
      about?: string[];
      calendarEntry?: string;
    },
  ) {
    // Participants are what `log_event` matches; one that is none of them
    // would fail the whole log later, so it is refused now (§7).
    if (input.participants) normalizeParticipants(input.participants);
    if (input.calendarEntry) {
      const [entry] = await tx`select 1 from calendar_entries c join records r on r.id=c.record_id
        where c.record_id=${input.calendarEntry} and r.deleted_at is null`;
      if (!entry)
        throw new AppError(422, 'invalid_calendar_entry', 'no such calendar entry', {
          calendarEntry: input.calendarEntry,
        });
    }
  }

  /** Other open recordings of the same meeting (§5.4): the same calendar entry or meeting address. */
  private async elsewhere(
    tx: Tx,
    caller: Caller,
    meeting: { calendarEntry?: string | null; url?: string | null },
    except: string | null,
  ): Promise<RecordingElsewhere[]> {
    if (!meeting.calendarEntry && !meeting.url) return [];
    const owner = ownerOf(caller);
    const rows = await tx<
      Pick<RecordingRow, 'id' | 'owner' | 'actor' | 'source' | 'started_at'>[]
    >`select id,owner,actor,source,started_at from recordings
      where status='open' and (not ${!!caller.recorder} or owner=${owner}) and (${except}::uuid is null or id<>${except})
        and started_at>clock_timestamp()-${SAME_MEETING_HOURS}*interval '1 hour'
        and ((${meeting.calendarEntry ?? null}::uuid is not null and calendar_entry=${meeting.calendarEntry ?? null})
          or (${meeting.url ?? null}::text is not null and meeting->>'url'=${meeting.url ?? null}))
      order by started_at`;
    return rows.map((row) => ({
      id: row.id,
      owner: { id: row.owner, name: row.actor.name ?? null },
      mine: row.owner === owner,
      source: row.source,
      startedAt: row.started_at.toISOString(),
    }));
  }

  async start(caller: Caller, raw: StartRecordingInput): Promise<StartRecordingResult> {
    const input = startRecordingSchema.parse(raw);
    const recall = input.intake === 'recall' ? this.options.recall : undefined;
    if (input.intake === 'recall' && (!recall || !this.storage))
      throw new AppError(
        503,
        'recall_unavailable',
        'this server does not take recordings from Recall',
      );
    const storage = this.adapter();
    const owner = ownerOf(caller);
    if (!owner) throw forbidden('only a person can record');
    if (caller.recorder && !recall)
      throw forbidden('the recorder token only starts Recall captures');
    if (
      recall &&
      (input.source !== 'desktop' ||
        input.mediaType !== 'audio/mpeg' ||
        !input.appVersion ||
        !input.platform)
    )
      throw new AppError(
        422,
        'invalid_capture',
        'a Recall capture needs desktop, audio/mpeg, appVersion and platform',
      );
    if (
      !recall &&
      input.source !== 'upload' &&
      !(LIVE_MEDIA_TYPES as readonly string[]).includes(input.mediaType)
    )
      throw new AppError(
        422,
        'unsupported_media_type',
        `a live recording is ${LIVE_MEDIA_TYPES.join(' or ')}`,
        { mediaType: input.mediaType },
      );
    const result = await withWrite(
      this.sql,
      caller,
      async (tx) => {
        await lockRecordingBudget(tx, caller.workspaceId);
        await recheckRecorder(tx, caller, true);
        // The same client ID returns the same recording, whatever changed
        // since: a start whose answer was lost must find its recording.
        const [stored] = await tx<RecordingRow[]>`select * from recordings
          where owner=${owner} and client_recording_id=${input.clientRecordingId}`;
        const existing = stored && redactDiscardedRecall(stored);
        if (existing && existing.intake !== input.intake)
          throw new AppError(409, 'recording_id_conflict', 'this capture ID is already in use');
        if (existing)
          return {
            recording: await this.view(tx, existing, caller),
            created: false,
            alsoRecording: await this.elsewhere(
              tx,
              caller,
              { calendarEntry: existing.calendar_entry, url: existing.meeting?.url ?? null },
              existing.id,
            ),
          };
        const settings = await readSettings(tx);
        if (!(await readWorkspaceBindings(tx, caller.workspaceId)))
          throw new AppError(
            409,
            'workspace_setup_required',
            'Ask your agent to declare the workspace contact and conversation destinations before recording.',
          );
        if (!settings.enabled)
          throw new AppError(
            409,
            'recording_off',
            'recording is off in this workspace; an admin turns it on in Settings',
          );
        await this.checkLinks(tx, input);
        const meeting = {
          calendarEntry: input.calendarEntry ?? null,
          url: input.meeting?.url ?? null,
        };
        if ((await recordingUsage(tx)) >= this.options.quotaBytes) throw this.quotaExceeded();
        const [row] = await tx<
          RecordingRow[]
        >`insert into recordings(workspace_id,owner,recorded_by,actor,
            client_recording_id,source,intake,media_type,storage_id,started_at,title,participants,
            attendee_names,about,meeting,calendar_entry,due_at,app_version,app_platform)
          values(${caller.workspaceId},${owner},${caller.userId ?? caller.connectedBy ?? null},${tx.json(caller.actor)},${input.clientRecordingId},
            ${input.source},${input.intake},${input.mediaType},${storage.id},${new Date(input.startedAt)},
            ${input.title ?? null},${tx.json(input.participants ?? [])},
            ${tx.json(input.attendeeNames ?? [])},${tx.json(input.about ?? [])},
            ${input.meeting ? tx.json(input.meeting) : null},${input.calendarEntry ?? null},
            clock_timestamp()+${recall ? 1 : SILENT_HOURS}*interval '1 hour',
            ${input.appVersion ?? null},${input.platform ?? null})
          returning *`;
        if (!row) throw new Error('recording insert returned no row');
        return {
          recording: await this.view(tx, row, caller),
          created: true,
          alsoRecording: await this.elsewhere(tx, caller, meeting, row.id),
        };
      },
      { asPerson: false },
    );
    if (!recall) return result;
    return this.allocateRecall(caller, result, recall);
  }

  /**
   * Serialize the bounded provider call on this capture's row. Recall does
   * not deduplicate allocations, so a concurrent retry waits to reuse the
   * saved upload ID. The workspace budget lock is already released.
   */
  private async allocateRecall(
    caller: Caller,
    result: StartRecordingResult,
    recall: RecallUploadAccess,
  ) {
    const id = result.recording.id;
    let allocating = false;
    try {
      return await inWorkspace(this.sql, caller.workspaceId, async (tx) => {
        const row = await this.managed(tx, caller, id, 'owner');
        const recording = await this.view(tx, row, caller);
        if (row.status !== 'open') return { ...result, recording };
        const ref = recallRefSchema.safeParse(row.provider_ref).data;
        if (ref) {
          if (ref.region !== recall.region) throw new Error('Recall region changed');
          const upload = await recall.upload(ref.uploadId);
          if (!upload) throw new Error('Recall upload is unavailable');
          if (upload.status.code !== 'pending') {
            if (upload.status.code === 'complete' || upload.status.code === 'failed')
              await wakeRecall(tx, row.id);
            return { ...result, recording };
          }
          if (!upload.upload_token) throw new Error('Recall upload token is unavailable');
          return { ...result, recording, uploadToken: upload.upload_token };
        }
        allocating = true;
        const upload = await recall.create(id);
        await tx`update recordings set provider_ref=${tx.json({ uploadId: upload.uploadId, region: recall.region })}
          where id=${row.id}`;
        return { ...result, recording, uploadToken: upload.token };
      });
    } catch (error) {
      // The provider might have allocated an unused placeholder even if its
      // answer, or the commit saving its ID, failed. Identify it for support
      // using only the opaque correlation ID passed in Recall metadata.
      if (allocating)
        log.warn('Recall upload allocation could not be confirmed', {
          recordingId: id,
          region: recall.region,
        });
      if (error instanceof AppError) throw error;
      throw new AppError(
        503,
        'recall_unavailable',
        'Recall could not prepare this capture; try the same capture ID again',
      );
    }
  }

  async updateDetails(caller: Caller, id: string, input: UpdateRecordingInput) {
    return withWrite(
      this.sql,
      caller,
      async (tx) => {
        const row = await this.managed(tx, caller, id, 'admin');
        if (row.status === 'done' || row.status === 'discarded')
          throw new AppError(409, 'recording_closed', 'this recording can no longer be edited');
        if (input.notes !== undefined && row.owner !== ownerOf(caller))
          throw forbidden('only the recorder can edit the notes');
        await this.checkLinks(tx, {
          ...(input.calendarEntry ? { calendarEntry: input.calendarEntry } : {}),
          ...(input.participants ? { participants: input.participants } : {}),
        });
        const [updated] = await tx<RecordingRow[]>`update recordings set
        title=${input.title === undefined ? row.title : input.title},
        participants=${tx.json(input.participants ?? row.participants)},
        about=${tx.json(input.about ?? row.about)},
        calendar_entry=${input.calendarEntry === undefined ? row.calendar_entry : input.calendarEntry},
        notes=${input.notes ?? row.notes},updated_at=clock_timestamp()
        where id=${id} returning *`;
        if (!updated) throw notFound('recording', { id });
        return this.view(tx, updated, caller);
      },
      { asPerson: false },
    );
  }

  /** A signed upload address for one part (§5.1). The same index and hash again is a retry. */
  async part(caller: Caller, id: string, part: RecordingPartInput): Promise<RecordingPartTransfer> {
    const storage = this.adapter();
    const { row, key } = await withWrite(
      this.sql,
      caller,
      async (tx) => {
        const row = await this.managed(tx, caller, id, 'owner');
        return this.recordPart(tx, row, part);
      },
      { asPerson: false },
    );
    return this.signPart(row, key, part, storage);
  }

  private async recordPart(tx: Tx, row: RecordingRow, part: RecordingPartInput) {
    if (row.intake !== 'parts')
      throw new AppError(409, 'wrong_intake', 'Recall recordings have no parts');
    const { id } = row;
    if (row.status !== 'open') throw notOpen(row.status);
    const [existing] = await tx<PartRow[]>`select index,bytes,sha256,object_key from recording_parts
          where recording_id=${id} and index=${part.index}`;
    if (existing) {
      if (existing.sha256 !== part.sha256 || existing.bytes !== part.bytes)
        throw new AppError(
          409,
          'part_conflict',
          `part ${part.index} was already issued for different bytes`,
          { index: part.index },
        );
      return { row, key: existing.object_key };
    }
    const [sum] = await tx<{ bytes: string; count: number }[]>`
          select coalesce(sum(bytes),0)::text as bytes,count(*)::int as count
          from recording_parts where recording_id=${id}`;
    if (
      Number(sum?.bytes ?? 0) + part.bytes > this.options.maxBytes ||
      (sum?.count ?? 0) >= RECORDING_LIMITS.parts
    )
      throw new AppError(
        413,
        'recording_too_large',
        'the recording has reached its limit; seal what was sent',
        { maxBytes: this.options.maxBytes },
      );
    await lockRecordingBudget(tx, row.workspace_id);
    if ((await recordingUsage(tx)) + part.bytes > this.options.quotaBytes)
      throw this.quotaExceeded();
    const key = randomBytes(32).toString('hex');
    await tx`insert into recording_parts(workspace_id,recording_id,index,bytes,sha256,storage_id,object_key)
          values(${row.workspace_id},${id},${part.index},${part.bytes},${part.sha256},${row.storage_id},${key})`;
    await tx`update recordings set activity_at=clock_timestamp(),
            due_at=clock_timestamp()+${SILENT_HOURS}*interval '1 hour',updated_at=clock_timestamp()
          where id=${id}`;
    return { row, key };
  }

  private async signPart(
    row: RecordingRow,
    key: string,
    part: RecordingPartInput,
    storage = this.adapter(),
  ) {
    if (row.storage_id !== storage.id) throw unavailable();
    const transfer = await storage.uploadLong(
      key,
      { mediaType: row.media_type, bytes: part.bytes, sha256: part.sha256 },
      ADDRESS_SECONDS,
    );
    return { index: part.index, ...transfer };
  }

  async callPart(
    tx: Tx,
    call: { id: string; workspace: string; actor: Caller['actor']; startedAt: Date },
    part: RecordingPartInput,
  ) {
    const storage = this.adapter();
    // The conversation route holds its row lock before entering Recording.
    // One conversation creates at most one call recording.
    const [row] = await tx<
      RecordingRow[]
    >`select * from recordings where id=${call.id} and source='call' for update`;
    let recording = row;
    if (!recording) {
      [recording] = await tx<RecordingRow[]>`insert into recordings (
        id,workspace_id,owner,actor,client_recording_id,source,media_type,storage_id,started_at,due_at
      ) values (${call.id},${call.workspace},${`agent:${call.actor.id}`},${tx.json(call.actor)},
        ${call.id},'call','audio/wav',${storage.id},${call.startedAt},now()+interval '24 hours') returning *`;
    }
    if (!recording) throw new Error('Call recording insertion returned no row');
    const { key } = await this.recordPart(tx, recording, part);
    return this.signPart(recording, key, part, storage);
  }

  async sealCall(tx: Tx, id: string, input: SealRecordingInput) {
    const [row] = await tx<
      RecordingRow[]
    >`select * from recordings where id=${id} and source='call' for update`;
    if (!row) throw notFound('call recording');
    await this.sealRow(tx, row, sealRecordingSchema.parse(input));
    return { id };
  }

  /**
   * Fixes the list of parts and the duration (§5.1). It checks the list
   * against the parts issued, not against storage: the join job checks the
   * stored bytes. The same list again returns the same answer; a different
   * one is `already_sealed`.
   */
  async seal(caller: Caller, id: string, raw: SealRecordingInput): Promise<RecordingView> {
    const input = sealRecordingSchema.parse(raw);
    return withWrite(
      this.sql,
      caller,
      async (tx) => {
        const row = await this.managed(tx, caller, id, 'owner');
        if (row.intake !== 'parts')
          throw new AppError(409, 'wrong_intake', 'Recall recordings have no parts');
        return this.view(tx, await this.sealRow(tx, row, input), caller);
      },
      { asPerson: false },
    );
  }

  private async sealRow(
    tx: Tx,
    row: RecordingRow,
    input: ReturnType<typeof sealRecordingSchema.parse>,
  ) {
    const { id } = row;
    const hash = requestHash({
      parts: input.parts.map(({ index, bytes, sha256 }) => ({ index, bytes, sha256 })),
      durationMs: input.durationMs,
    });
    if (row.status !== 'open') {
      if (row.seal_hash === hash) return row;
      throw new AppError(409, 'already_sealed', 'the recording was already sealed', {
        status: row.status,
      });
    }
    if (row.intake !== 'parts') throw notOpen(row.status);
    const issued = new Map((await this.parts(tx, id)).map((p) => [p.index, p]));
    const errors: { index: number; message: string }[] = [];
    input.parts.forEach((part, position) => {
      const stored = issued.get(part.index);
      if (part.index !== position)
        errors.push({ index: part.index, message: 'parts are listed in order from index 0' });
      else if (!stored) errors.push({ index: part.index, message: 'no address was issued' });
      else if (stored.bytes !== part.bytes || stored.sha256 !== part.sha256)
        errors.push({ index: part.index, message: 'size or hash differs from the one issued' });
    });
    if (errors.length)
      throw new AppError(422, 'invalid_parts', 'the list of parts does not match', {
        errors: errors.slice(0, 50),
      });
    await this.checkLinks(tx, input);
    const details: Record<string, unknown> = {};
    if (input.title !== undefined) details.title = input.title;
    if (input.participants !== undefined) details.participants = tx.json(input.participants);
    if (input.attendeeNames !== undefined) details.attendee_names = tx.json(input.attendeeNames);
    if (input.about !== undefined) details.about = tx.json(input.about);
    if (input.calendarEntry !== undefined) details.calendar_entry = input.calendarEntry;
    if (Object.keys(details).length)
      await tx`update recordings set ${tx(details as Record<string, never>, Object.keys(details) as never[])} where id=${id}`;
    const moved = await move(tx, id, 'open', 'sealed', {
      part_count: input.parts.length,
      seal_hash: hash,
      sealed_at: NOW,
      duration_ms: input.durationMs,
      due_at: NOW,
    });
    if (!moved) throw new Error('sealing a locked open recording failed');
    return moved;
  }

  /** Finish now (§5.3): seals a live recording with what arrived. Never an uploaded file. */
  async finish(caller: Caller, id: string): Promise<RecordingView> {
    return withWrite(
      this.sql,
      caller,
      async (tx) => {
        const row = await this.managed(tx, caller, id, 'admin');
        if (row.intake === 'recall') {
          if (row.status === 'open') await wakeRecall(tx, id);
          return this.view(tx, row, caller);
        }
        if (row.source === 'upload')
          throw new AppError(
            409,
            'finish_unavailable',
            'an uploaded file is never sealed without its client: send the rest, or discard it',
          );
        if (row.status !== 'open') throw notOpen(row.status);
        const moved = await sealByServer(tx, row);
        return this.view(tx, moved, caller);
      },
      { asPerson: false },
    );
  }

  /** Discard (§4.1): erases everything the recording has; there is no event. */
  async discard(caller: Caller, id: string): Promise<RecordingView> {
    return withWrite(
      this.sql,
      caller,
      async (tx) => {
        const row = await this.managed(tx, caller, id, 'admin');
        if (row.status === 'discarded') return this.view(tx, row, caller);
        if (row.status === 'done')
          throw new AppError(
            409,
            'recording_logged',
            'the recording is an event now: delete the event, or erase only its audio',
            { eventId: row.event_id },
          );
        const moved = await discardRow(tx, row);
        return this.view(tx, moved, caller);
      },
      { asPerson: false },
    );
  }

  /** Try again (§4.1): returns a failed recording to the step that failed. */
  async retry(caller: Caller, id: string): Promise<RecordingView> {
    return withWrite(
      this.sql,
      caller,
      async (tx) => {
        const row = await this.managed(tx, caller, id, 'admin');
        if (row.source === 'call' && row.status === 'done' && row.transcript === 'failed') {
          if (!row.audio_key) throw new AppError(409, 'audio_erased', 'the audio is gone');
          await forgetTranscriptsOf(tx, id);
          const [pending] = await tx<RecordingRow[]>`update recordings set transcript='pending',
            attempt_id=null, due_at=now(), lease_until=null, updated_at=now() where id=${id} returning *`;
          if (!pending) throw new Error('retrying a call transcription returned no recording');
          return this.view(tx, pending, caller);
        }
        if (row.status !== 'failed' || !row.error)
          throw new AppError(409, 'not_failed', 'only a failed recording can be tried again', {
            status: row.status,
          });
        if (row.intake === 'recall' && row.error === 'provider_failed')
          throw new AppError(409, 'retry_unavailable', 'Recall reported a terminal failure');
        const target = retryTarget(row.error);
        if (target === 'joined' && !row.audio_key && row.error === 'transcription_failed')
          throw new AppError(409, 'audio_erased', 'the audio is gone, so it cannot be written out');
        // An owner who left is replaced by the admin who tries again (§7).
        if (row.error === 'owner_left') {
          const owner = ownerOf(caller);
          if (!owner || !isAdmin(caller)) throw forbidden('only a workspace admin can log it now');
          await tx`update recordings set owner=${owner},actor=${tx.json(caller.actor)} where id=${id}`;
        }
        if (row.error === 'transcription_failed') {
          await forgetTranscriptsOf(tx, id);
        }
        const moved = await move(tx, id, 'failed', target, {
          ...(row.error === 'transcription_failed'
            ? { attempt_id: null, transcript: 'pending' as const }
            : {}),
          due_at: NOW,
          ...(target === 'sealed' ? { sealed_at: NOW } : {}),
        });
        if (!moved) throw new Error('retrying a locked failed recording failed');
        return this.view(tx, moved, caller);
      },
      { asPerson: false },
    );
  }

  /** Add without text (§4.1): logs the event with no transcript, after transcription failed. */
  async addWithoutText(caller: Caller, id: string): Promise<RecordingView> {
    return withWrite(
      this.sql,
      caller,
      async (tx) => {
        const row = await this.managed(tx, caller, id, 'admin');
        if (!canAddWithoutText(row))
          throw new AppError(
            409,
            'cannot_add_without_text',
            'Add without text is for a recording whose audio is stored and whose transcription failed',
            { status: row.status, error: row.error },
          );
        await forgetTranscriptsOf(tx, id);
        const moved = await move(tx, id, 'failed', 'joined', {
          transcript: 'failed',
          attempt_id: null,
          due_at: NOW,
        });
        if (!moved) throw new Error('adding a locked failed recording failed');
        return this.view(tx, moved, caller);
      },
      { asPerson: false },
    );
  }

  /** The caller's own recordings, and for an admin everyone's, newest first. */
  async list(
    caller: Caller,
    /** `outstanding`: only recordings still under way or failed (§12). */
    options: { all?: boolean; limit?: number; before?: string; outstanding?: boolean } = {},
  ): Promise<{ recordings: RecordingView[]; nextBefore: string | null }> {
    const owner = ownerOf(caller);
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    return withRead(this.sql, caller, async (tx) => {
      await recheckRecorder(tx, caller);
      if (!owner) return { recordings: [], nextBefore: null };
      const everyone = !!options.all && isAdmin(caller);
      const rows = await tx<RecordingRow[]>`select * from recordings
        where (${everyone} or owner=${owner}) and status<>'discarded'
          and (event_id is null or exists(select 1 from records e
            where e.id=recordings.event_id and e.deleted_at is null))
          and (${options.before ?? null}::uuid is null or id<${options.before ?? null})
          ${
            // `isOutstanding` (@retainer/shared), served by recordings_outstanding_idx.
            options.outstanding
              ? tx`and (status in ('sealed','joined','failed') or (status='done' and transcript='pending'))`
              : tx``
          }
        order by id desc limit ${limit + 1}`;
      const page = rows.slice(0, limit);
      return {
        recordings: await Promise.all(page.map((row) => this.view(tx, row, caller))),
        nextBefore: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
      };
    });
  }

  async get(caller: Caller, id: string): Promise<RecordingView> {
    return withRead(this.sql, caller, async (tx, schema) =>
      this.view(tx, await this.visible(tx, caller, schema, id), caller, true),
    );
  }

  private async readNotes(tx: Tx, row: RecordingRow): Promise<RecordingNotes> {
    const notes: RecordingNotes = {
      status: row.notes_status,
      ...(row.notes_error ? { error: row.notes_error } : {}),
    };
    if (row.notes_status !== 'ready') return notes;
    const [event] = await tx<{ text: string | null }[]>`select e.data->>f.key as text
      from records e join fields f on f.id=${row.notes_field_id} and f.object_type_id=e.object_type_id
      where e.id=${row.event_id} and e.deleted_at is null and f.status='active' and f.type='text'`;
    if (event?.text != null) notes.text = event.text;
    const people = row.notes_run?.people ?? [];
    if (people.length) {
      const rows = await tx<{ id: string }[]>`select id from records where id=any(${people}::uuid[])
        and deleted_at is null and private_to_user is null`;
      notes.people = rows.map((person) => person.id);
    }
    return notes;
  }

  async notes(caller: Caller, id: string) {
    return withRead(this.sql, caller, async (tx, schema) =>
      this.readNotes(tx, await this.visible(tx, caller, schema, id)),
    );
  }

  /** Who is recording a meeting now (§5.4): visible to every member, before anyone starts. */
  async active(
    caller: Caller,
    meeting: { calendarEntry?: string; url?: string },
  ): Promise<RecordingElsewhere[]> {
    return withRead(this.sql, caller, async (tx) => {
      await recheckRecorder(tx, caller);
      return this.elsewhere(tx, caller, meeting, null);
    });
  }

  /** People to add to a meeting, for a recorder login only (companion-app.md §6.2, §9.1). */
  async people(caller: Caller, query: string): Promise<RecorderPerson[]> {
    return withRead(
      this.sql,
      caller,
      async (tx) => {
        await recheckRecorder(tx, caller);
        return searchPeople(
          tx,
          caller.workspaceId,
          await readWorkspaceBindings(tx, caller.workspaceId),
          query,
        );
      },
      { schema: true },
    );
  }

  /** The whole transcript, in pages of turns (§7), with the speakers map. */
  async transcript(
    caller: Caller,
    id: string,
    after: number | null,
  ): Promise<RecordingTranscriptPage> {
    return withRead(this.sql, caller, async (tx, schema) => {
      const row = await this.visible(tx, caller, schema, id);
      if (!row.turns)
        throw new AppError(404, 'not_found', 'the recording has no transcript', { id });
      const start = after === null ? 0 : after + 1;
      const turns = row.turns.slice(start, start + TURNS_PAGE);
      return {
        turns,
        speakers: row.speakers,
        nextAfter: start + TURNS_PAGE < row.turns.length ? start + TURNS_PAGE - 1 : null,
      };
    });
  }

  /** A signed address to play the audio (§5.6), with the length saved with the recording. */
  async playback(caller: Caller, id: string): Promise<RecordingPlayback> {
    const storage = this.adapter();
    const row = await withRead(this.sql, caller, (tx, schema) =>
      this.visible(tx, caller, schema, id),
    );
    if (!hasAudio(row) || !row.audio_key)
      throw new AppError(404, 'not_found', 'the recording has no stored audio', { id });
    if (row.storage_id !== storage.id) throw unavailable();
    const signed = await storage.downloadLong(
      row.audio_key,
      { mediaType: row.media_type, bytes: Number(row.audio_bytes) },
      ADDRESS_SECONDS,
    );
    return {
      url: signed.url,
      expiresAt: signed.expiresAt,
      mediaType: row.media_type,
      durationMs: row.duration_ms,
    };
  }

  /**
   * Names the speakers (§8.2): a label maps to a record or a plain name;
   * null removes it. The owner, an admin, or anyone who can write and sees
   * the event (a person on the event page, an agent that read it).
   */
  async nameSpeakers(caller: Caller, id: string, input: NameSpeakersInput): Promise<RecordingView> {
    return withWrite(
      this.sql,
      caller,
      async (tx, context) => {
        await this.visible(tx, caller, context.schema, id);
        return this.view(tx, await applySpeakerNames(tx, context.schema, id, input), caller);
      },
      { asPerson: false },
    );
  }

  /** Erases the audio only (§11): the event and its transcript stay. */
  async eraseAudio(caller: Caller, id: string): Promise<RecordingView> {
    return withWrite(
      this.sql,
      caller,
      async (tx) => {
        const row = await this.managed(tx, caller, id, 'admin');
        if (row.status !== 'done')
          throw new AppError(
            409,
            'recording_not_logged',
            'erase the audio of a logged recording; discard one that is not logged yet',
            { status: row.status },
          );
        await eraseAudioOf(tx, id);
        const [fresh] = await tx<RecordingRow[]>`select * from recordings where id=${id}`;
        if (!fresh) throw notFound('recording', { id });
        return this.view(tx, fresh, caller);
      },
      { asPerson: false },
    );
  }

  /** Transcribes a logged recording that has no text (§7, §9); the body is stored later. */
  async transcribe(caller: Caller, id: string): Promise<RecordingView> {
    if (!this.options.transcription)
      throw new AppError(503, 'transcription_unavailable', 'this server does not transcribe');
    return withWrite(
      this.sql,
      caller,
      async (tx) => {
        const row = await this.managed(tx, caller, id, 'admin');
        if (row.status !== 'done' || row.turns || !['failed', 'off'].includes(row.transcript))
          throw new AppError(
            409,
            'cannot_transcribe',
            'only a logged recording with no transcript can be written out later',
            { status: row.status, transcript: row.transcript },
          );
        if (!row.audio_key)
          throw new AppError(409, 'audio_erased', 'the audio is gone, so it cannot be written out');
        await forgetTranscriptsOf(tx, id);
        const [updated] = await tx<RecordingRow[]>`update recordings set transcript='pending',
          attempt_id=null,due_at=clock_timestamp(),updated_at=clock_timestamp() where id=${id} returning *`;
        if (!updated) throw notFound('recording', { id });
        return this.view(tx, updated, caller);
      },
      { asPerson: false },
    );
  }

  async settings(caller: Caller): Promise<RecordingSettings> {
    return withRead(
      this.sql,
      caller,
      async (tx, schema) =>
        this.presentSettings(
          tx,
          await readSettings(tx),
          schema,
          await readWorkspaceBindings(tx, caller.workspaceId),
        ),
      { schema: true },
    );
  }

  private async presentSettings(
    tx: Tx,
    row: SettingsRow,
    schema: CompiledSchema,
    bindings: WorkspaceBindingsInput | null,
  ): Promise<RecordingSettings> {
    const notes = await readNotesSettings(tx);
    const person = personMapping(notes, schema, bindings);
    const contact = person && schema.objectsById.get(person.typeId);
    const object = bindings && schema.objectsById.get(bindings.conversation.object);
    const problems: string[] = [];
    const problemTypes: { id: string; label: string | null }[] = [];
    const fields: Record<string, string> = {};
    const types = this.options.notes ? await recordingNotesTypeIds(tx, schema, bindings) : [];
    for (const type of types) {
      const field = configuredNotesField(schema, notes, type, bindings);
      if (field?.id) fields[type] = field.id;
      else if (type === object?.id || Object.hasOwn(notes.notes_fields, type)) {
        const label = schema.objectsById.get(type)?.state.labelSingular ?? null;
        problems.push(
          `${label ?? 'A recording event type'} needs an optional text field for AI notes.`,
        );
        problemTypes.push({ id: type, label });
      }
    }
    return {
      enabled: row.enabled,
      ...(this.options.notes
        ? {
            notes: {
              enabled: notes.notes_enabled,
              fields,
              createGuests: notes.create_guests,
              guestCompany: person?.company ?? null,
              contact: contact ? { id: contact.id, label: contact.state.labelSingular } : null,
              problems,
              problemTypes,
              instructions: notes.notes_instructions,
            },
          }
        : {}),
      eventType: object
        ? { id: object.id, name: object.name, label: object.state.labelSingular }
        : null,
      eventTypeProblem: object ? eventTypeProblem(object) : null,
      keepAudioDays: row.keep_audio_days,
      transcription: this.options.transcription,
      provider: this.options.transcription ? (this.options.provider ?? null) : null,
    };
  }

  /** Workspace admins manage recording enablement, notes and retention. */
  async updateSettings(caller: Caller, input: RecordingSettingsInput): Promise<RecordingSettings> {
    const admin = caller.staff
      ? canApproveDestructive(caller.actor, caller.scopes)
      : isAdmin(caller);
    if (!admin) throw forbidden('only a workspace admin changes Recording settings');
    if (input.notes && !this.options.notes)
      throw new AppError(
        503,
        'notes_unavailable',
        'AI recording notes are not available on this server',
      );
    return withWrite(
      this.sql,
      caller,
      async (tx, context) => {
        const bindings = await readWorkspaceBindings(tx, caller.workspaceId);
        const current = await readSettings(tx, true);
        if (
          !bindings &&
          ((input.enabled && !current.enabled) || input.notes?.enabled || input.notes?.createGuests)
        )
          throw new AppError(
            422,
            'workspace_setup_required',
            'Complete workspace schema setup before turning on recording or AI notes.',
          );
        const keep =
          input.keepAudioDays === undefined ? current.keep_audio_days : input.keepAudioDays;
        const [row] = await tx<
          SettingsRow[]
        >`insert into recording_settings(workspace_id,enabled,keep_audio_days,updated_by)
          values(${caller.workspaceId},${input.enabled},${keep},${tx.json(caller.actor)})
          on conflict(workspace_id) do update set enabled=excluded.enabled,
            keep_audio_days=excluded.keep_audio_days,updated_by=excluded.updated_by,updated_at=clock_timestamp()
          returning enabled,keep_audio_days`;
        if (!row) throw new Error('settings upsert returned no row');
        if (input.notes)
          await applyRecordingNotesSettings(
            tx,
            caller.workspaceId,
            context.schema,
            bindings,
            input.notes,
          );
        return this.presentSettings(tx, row, context.schema, bindings);
      },
      { asPerson: false, ...(input.notes ? { schema: 'exclusive' } : {}) },
    );
  }

  /** What this server supports, for clients that update more slowly than it (§9). */
  async config(caller: Caller): Promise<RecordingConfig> {
    const enabled = await withRead(
      this.sql,
      caller,
      async (tx) => {
        await recheckRecorder(tx, caller);
        const settings = await readSettings(tx);
        return settings.enabled && !!(await readWorkspaceBindings(tx, caller.workspaceId));
      },
      { schema: true },
    );
    const recallRegion = this.storage ? (this.options.recall?.region ?? null) : null;
    return {
      available: !!this.storage,
      enabled: !!this.storage && enabled,
      transcription: this.options.transcription,
      limits: {
        partBytes: RECORDING_LIMITS.partBytes,
        parts: RECORDING_LIMITS.parts,
        bytes: this.options.maxBytes,
        durationMs: RECORDING_LIMITS.durationMs,
      },
      liveMediaTypes: LIVE_MEDIA_TYPES,
      uploadMediaTypes: UPLOAD_MEDIA_TYPES,
      intakes: recallRegion ? ['parts', 'recall'] : ['parts'],
      recallRegion,
      liveText: false,
      minimumClientVersion: '0.0.0',
    };
  }
}

/**
 * Seals a live recording without its client (§5.3): Finish now, or the
 * worker after 24 silent hours. It names no list: the join takes the
 * unbroken run of stored parts from index 0, and the recording is partial.
 */
export async function sealByServer(tx: Tx, row: RecordingRow): Promise<RecordingRow> {
  const moved = await move(tx, row.id, 'open', 'sealed', {
    partial: true,
    sealed_at: NOW,
    due_at: NOW,
  });
  if (!moved) throw new AppError(409, 'recording_not_open', 'the recording is no longer open');
  return moved;
}

/** Discards a recording: everything it has is erased (§4.1). */
export async function discardRow(tx: Tx, row: RecordingRow): Promise<RecordingRow> {
  await erasePartsOf(tx, row.id);
  await eraseAudioOf(tx, row.id);
  await forgetTranscriptsOf(tx, row.id);
  const moved = await move(tx, row.id, ['open', 'sealed', 'joined', 'failed'], 'discarded', {
    turns: null,
    provider_speaker_names: null,
    notes: '',
    ...(row.intake === 'recall' ? recallDiscardedContent() : {}),
    attempt_id: null,
  });
  if (!moved) throw new AppError(409, 'recording_moved', 'the recording moved on; look again');
  return moved;
}

/**
 * Applies speaker names to a recording the caller may see (§8.2): each label
 * must appear in the turns, and a named record must be a live entity.
 */
async function applySpeakerNames(
  tx: Tx,
  schema: CompiledSchema,
  id: string,
  input: NameSpeakersInput,
): Promise<RecordingRow> {
  const [fresh] = await tx<RecordingRow[]>`select * from recordings where id=${id} for update`;
  if (!fresh) throw notFound('recording', { id });
  const labels = new Set((fresh.turns ?? []).map((t) => t.speaker));
  const speakers = { ...fresh.speakers };
  for (const [label, speaker] of Object.entries(input.speakers)) {
    if (!labels.has(label))
      throw new AppError(422, 'unknown_speaker', `no turn is labeled ${label}`, { label });
    if (speaker === null) {
      delete speakers[label];
      continue;
    }
    if ('recordId' in speaker) {
      const [record] = await tx`select 1 from records where id=${speaker.recordId}
        and deleted_at is null and object_type_id=any(${schema.entityTypeIds}::uuid[])`;
      if (!record)
        throw new AppError(422, 'invalid_speaker', 'a speaker is a person or other entity', {
          label,
          recordId: speaker.recordId,
        });
    }
    speakers[label] = speaker;
  }
  const [updated] = await tx<RecordingRow[]>`update recordings set speakers=${tx.json(speakers)},
      updated_at=clock_timestamp() where id=${id} returning *`;
  if (!updated) throw notFound('recording', { id });
  return updated;
}

/**
 * Names the speakers of the recording that became an event (§8.2), for the
 * `name_speakers` tool: agents know events, not recordings. Returns every
 * speaker as `get_event_content` shows them.
 */
export async function nameEventSpeakers(
  sql: Sql,
  caller: Caller,
  eventId: string,
  input: NameSpeakersInput,
): Promise<{ event: string; speakers: SpeakerEntry[] }> {
  return withWrite(
    sql,
    caller,
    async (tx, context) => {
      // Visible through its event, which must be live and visible to the caller.
      const [found] = await tx<{ id: string }[]>`select r.id from recordings r
        join records e on e.id=r.event_id and e.deleted_at is null
          and e.object_type_id=any(${context.schema.visibleObjectIds}::uuid[])
        where r.event_id=${eventId}`;
      if (!found)
        throw new AppError(404, 'not_found', `event ${eventId} is not a recorded meeting`, {
          eventId,
        });
      await applySpeakerNames(tx, context.schema, found.id, input);
      return {
        event: eventId,
        speakers: (await eventSpeakers(tx, caller.workspaceId, eventId)) ?? [],
      };
    },
    { asPerson: false },
  );
}

/** Audio of a mailbox is not kept: its recording is discarded and its stored parts are erased. */
export async function discardCallAudio(tx: Tx, id: string) {
  const [recording] = await tx<RecordingRow[]>`select * from recordings
    where id=${id} and source='call' and status in ('open','sealed') for update`;
  if (recording) await discardRow(tx, recording);
}
