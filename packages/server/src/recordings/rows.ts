import type { RecordingView } from '@retainer/shared';
import { canAddWithoutText } from './moves.js';
import type { PartRow, RecordingRow } from './types.js';

export type { PartRow, RecordingRow } from './types.js';

/** Who a recording belongs to, as `recordings.owner` stores it. */
export function ownerName(row: Pick<RecordingRow, 'actor'>): string | null {
  return row.actor.name ?? null;
}

/** A recording as the API shows it to `viewer` (§9); `manage` is the owner or an admin. */
export function presentRecording(
  row: RecordingRow,
  parts: readonly PartRow[],
  viewer: { owner: string | null; manage: boolean },
): RecordingView {
  const open = row.status === 'open';
  return {
    id: row.id,
    status: row.status,
    error: row.error,
    source: row.source,
    intake: row.intake,
    transcript: row.transcript,
    startedAt: row.started_at.toISOString(),
    durationMs: row.duration_ms,
    title: row.title,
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
    // A sealed recording's key names the join under way, not stored audio.
    audio:
      row.status !== 'open' && row.status !== 'sealed' && (row.audio_key || row.audio_erased_at)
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
      retry: viewer.manage && row.status === 'failed',
      addWithoutText: viewer.manage && canAddWithoutText(row),
      discard: viewer.manage && ['open', 'sealed', 'joined', 'failed'].includes(row.status),
    },
  };
}
