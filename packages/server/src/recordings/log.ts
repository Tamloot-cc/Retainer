import { EVENT_CONTENT_MAX, type RecordingTurn } from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { storeEventBody } from '../memory/event-bodies.js';
import { logEvent } from '../memory/events.js';
import { withWrite } from '../records/service.js';
import { readWorkspaceBindings } from '../schema/workspace-bindings.js';
import { logCallRecording } from './customer-call.js';
import { entryDefaults } from './entry-defaults.js';
import { move } from './moves.js';
import { capturedNotesField, enqueueNotes, readNotesSettings } from './notes-settings.js';
import { eventTypeProblem, readSettings } from './service.js';
import { speakerLabel } from './speakers.js';
import type { RecordingRow } from './types.js';

/**
 * A recording becomes an event once, when it reaches `done` (§7): logged
 * through the same service as `log_event`, as the recording's owner, with
 * the transcript as the event's full text in the same transaction. The
 * identity is the recording's ID on the `recording` channel, so a job that
 * crashes after logging and runs again finds the same event.
 */

export const RECORDING_CHANNEL = 'recording';

function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}`;
}

/**
 * The event's full text (§7): one line per turn, `[00:12:05] Speaker 1: …`.
 * A body holds at most EVENT_CONTENT_MAX characters, so a longer transcript
 * is cut at the end of a turn, and its last line says where the rest is.
 */
export function transcriptBody(
  turns: readonly RecordingTurn[],
  recordingId: string,
  budget = EVENT_CONTENT_MAX,
): string {
  const lines: string[] = [];
  let length = 0;
  for (const [index, turn] of turns.entries()) {
    const line = `[${clock(turn.startMs)}] ${speakerLabel(turn.speaker)}: ${turn.text}`;
    const note = `[The transcript continues: ${turns.length - index} more turns. Read all of it from recording ${recordingId}, GET /v1/recordings/${recordingId}/transcript.]`;
    if (length + line.length + 1 + note.length > budget) {
      lines.push(note);
      return lines.join('\n');
    }
    lines.push(line);
    length += line.length + 1;
  }
  return lines.join('\n');
}

function recordingBody(row: RecordingRow) {
  const notes = row.notes.trim() ? `Notes\n\n${row.notes}` : '';
  if (!row.turns?.length) return notes;
  const prefix = notes ? `${notes}\n\nTranscript\n\n` : '';
  return prefix + transcriptBody(row.turns, row.id, EVENT_CONTENT_MAX - prefix.length);
}

function defaultTitle(startedAt: Date): string {
  return `Recording ${startedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export type LogOutcome = 'logged' | 'cannot_log' | 'owner_left' | 'moved';

/**
 * Logs a joined recording as its event and moves it to `done`, or to
 * `failed` with `owner_left` or `cannot_log`. `fence` is the worker's
 * lease; a recording that moved on or changed hands is left alone.
 */
export async function logRecording(
  sql: Sql,
  workspaceId: string,
  id: string,
  fence: string,
  notes = false,
): Promise<LogOutcome> {
  const fail = (error: 'owner_left' | 'cannot_log') =>
    inWorkspace(sql, workspaceId, async (tx) => {
      const [locked] = await tx`select 1 from recordings
        where id=${id} and status='joined' and fence=${fence} for update`;
      if (!locked) return 'moved' as const;
      const moved = await move(tx, id, 'joined', 'failed', { error });
      return moved ? error : ('moved' as const);
    });
  const row = await inWorkspace(sql, workspaceId, async (tx) => {
    const [row] = await tx<(Pick<RecordingRow, 'actor' | 'source'> & { writer: boolean })[]>`
      select r.actor,r.source,retainer_recording_writer(r.workspace_id,r.owner) as writer
      from recordings r where r.id=${id} and r.status='joined' and r.fence=${fence}`;
    return row ?? null;
  });
  if (!row) return 'moved';
  if (row.source === 'call')
    return logCallRecording(sql, workspaceId, id, transcriptBody, fence, notes);
  // The event is logged later, by a job: the owner must still be able to write (§7).
  if (!row.writer) return fail('owner_left');
  const caller: Caller = { workspaceId, actor: row.actor, scopes: ['read', 'write'] };
  const outcome = await withWrite(
    sql,
    caller,
    async (tx, context): Promise<LogOutcome> => {
      const [locked] = await tx<(RecordingRow & { writer: boolean })[]>`
        select r.*,retainer_recording_writer(r.workspace_id,r.owner) as writer
        from recordings r where r.id=${id} for update`;
      if (locked?.status !== 'joined' || String(locked.fence) !== fence) return 'moved';
      // Checked again in the transaction that writes, so access removed
      // since the first check is seen.
      if (!locked.writer) return 'owner_left';
      const bindings = await readWorkspaceBindings(tx, workspaceId);
      // Only pre-contract recordings can reach logging without bindings. Finish them
      // using the destination the workspace had already selected in Recording settings.
      const destination = bindings?.conversation.object ?? (await readSettings(tx)).event_type_id;
      const object = destination ? context.schema.objectsById.get(destination) : undefined;
      if (!object?.isEvent || (!bindings && eventTypeProblem(object))) return 'cannot_log';
      const notesField = bindings
        ? bindings.conversation.notes
        : (
            await capturedNotesField(
              tx,
              workspaceId,
              object,
              (await readNotesSettings(tx)).notes_fields[object.id] ?? null,
            )
          )?.id;
      const entry = await entryDefaults(tx, locked.calendar_entry);
      const participants = locked.participants.length
        ? locked.participants
        : (entry?.participants.map((person) =>
            // An imported handle should match again at log time, even if its
            // former CRM record was deleted while the recording was open.
            entry.managed && person.handle
              ? { handle: person.handle, ...(person.role ? { role: person.role } : {}) }
              : person,
          ) ?? []);
      const about = locked.about.length ? locked.about : (entry?.about ?? []);
      const title = locked.title ?? entry?.title ?? null;
      // An event may not be in the future (§7).
      const [now] = await tx<{ now: Date }[]>`select clock_timestamp() as now`;
      const occurredAt = now && locked.started_at > now.now ? now.now : locked.started_at;
      let event: Awaited<ReturnType<typeof logEvent>>;
      try {
        event = await tx.savepoint((sp) =>
          logEvent(
            sp as unknown as Tx,
            context,
            {
              type: object.name,
              channel: RECORDING_CHANNEL,
              externalId: locked.id,
              occurredAt: occurredAt.toISOString(),
              title: title ?? defaultTitle(locked.started_at),
              fields: {},
              participants,
              about,
            },
            { sharedEmailMatchesOnly: entry?.managed && !locked.participants.length },
          ),
        );
      } catch (error) {
        // The type changed under it (a required field, a deleted participant
        // record): Settings shows it and Try again logs it once fixed.
        if (error instanceof AppError && error.status < 500) return 'cannot_log';
        throw error;
      }
      const body = recordingBody(locked);
      if (body)
        await storeEventBody(tx, workspaceId, {
          eventId: event.id,
          threadId: null,
          occurredAt,
          body,
        });
      const fallback = event.created ? title === null : locked.title_fallback;
      const [claim] =
        event.created && fallback
          ? await tx<{ id: string }[]>`
        select id from field_assertions where record_id=${event.id}
          and field_id=${object.core?.title.id ?? null} and is_initial and status='active'`
          : [];
      const moved = await move(tx, id, 'joined', 'done', {
        event_id: event.id,
        notes_field_id: notesField ?? null,
        title,
        title_fallback: fallback,
        fallback_title_assertion_id: claim?.id ?? locked.fallback_title_assertion_id,
      });
      if (moved && notes) await enqueueNotes(tx, id, event.id);
      return moved ? 'logged' : 'moved';
    },
    { asPerson: false },
  );
  if (outcome === 'cannot_log' || outcome === 'owner_left') return fail(outcome);
  return outcome;
}

/**
 * Stores the transcript of a recording logged without text, as its event's
 * first body (§7). Nothing is replaced, and nothing announces it.
 */
export async function storeLateTranscript(
  tx: Tx,
  workspaceId: string,
  row: RecordingRow,
  notes = false,
) {
  if (!row.event_id || !row.turns?.length) return;
  const [event] = await tx<{ occurred_at: Date }[]>`
    select occurred_at from event_records where record_id=${row.event_id}`;
  if (!event) return;
  await storeEventBody(
    tx,
    workspaceId,
    {
      eventId: row.event_id,
      threadId: null,
      occurredAt: event.occurred_at,
      body: recordingBody(row),
    },
    row.notes.trim() ? recordingBody({ ...row, turns: null }) : undefined,
  );
  if (notes) await enqueueNotes(tx, row.id, row.event_id);
}
