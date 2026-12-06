import type { RecordingView } from '@retainer/shared';
import { canAddWithoutText, hasAudio, recallDiscardedContent } from './moves.js';
import type { PartRow, RecordingRow } from './types.js';

/** Who a recording belongs to, as `recordings.owner` stores it. */
export function ownerName(row: Pick<RecordingRow, 'actor'>): string | null {
  return row.actor.name ?? null;
}

/**
 * Clear meeting content before building a discarded Recall API response.
 * Older rows may still hold those details. The replay identity and the
 * provider cleanup reference remain available.
 */
export function redactDiscardedRecall(row: RecordingRow): RecordingRow {
  return row.status === 'discarded' && row.intake === 'recall'
    ? { ...row, ...recallDiscardedContent(), audio_erased_at: null }
    : row;
}

/** A recording as the API shows it to `viewer` (§9); `manage` is the owner or an admin. */
export function presentRecording(
  row: RecordingRow,
  parts: readonly PartRow[],
  viewer: { owner: string | null; admin: boolean; manage: boolean },
): RecordingView {
  const open = row.status === 'open';
  const retryFailed =
    row.status === 'failed' &&
    (row.error !== 'owner_left' || viewer.admin) &&
    (row.error !== 'transcription_failed' || hasAudio(row)) &&
    (row.intake !== 'recall' || row.error !== 'provider_failed');
  return {
    id: row.id,
    status: row.status,
    error: row.error,
    source: row.source,
    intake: row.intake,
    transcript: row.transcript,
    aiNotes: { status: row.notes_status, ...(row.notes_error ? { error: row.notes_error } : {}) },
    startedAt: row.started_at.toISOString(),
    durationMs: row.duration_ms,
    title: row.title,
    notes: viewer.owner === row.owner ? row.notes : '',
    mediaType: row.media_type,
    owner: { id: row.owner, name: ownerName(row) },
    mine: viewer.owner === row.owner,
    partial: row.partial,
    participants: row.participants,
    attendeeNames: row.attendee_names,
    about: row.about,
    meeting: row.meeting,
    calendarEntry: row.calendar_entry,
    eventId: row.event_id,
    audio:
      hasAudio(row) || row.audio_erased_at
        ? { bytes: Number(row.audio_bytes ?? 0), erased: !row.audio_key }
        : null,
    parts: open
      ? [...parts]
          .sort((a, b) => a.index - b.index)
          .map(({ index, bytes, sha256 }) => ({ index, bytes, sha256 }))
      : [],
    speakers: row.speakers,
    language: row.language,
    createdAt: row.created_at.toISOString(),
    actions: {
      // An uploaded file is never sealed without its client (§5.3).
      finishNow: viewer.manage && open && row.source !== 'upload',
      retry:
        viewer.manage &&
        (retryFailed ||
          (row.source === 'call' &&
            row.status === 'done' &&
            row.transcript === 'failed' &&
            hasAudio(row))),
      addWithoutText: viewer.manage && canAddWithoutText(row),
      discard: viewer.manage && ['open', 'sealed', 'joined', 'failed'].includes(row.status),
    },
  };
}
