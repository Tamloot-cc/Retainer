import type {
  Actor,
  RecordingError,
  RecordingNotesError,
  RecordingNotesStatus,
  RecordingParticipant,
  RecordingSource,
  RecordingSpeaker,
  RecordingStatus,
  RecordingTranscriptState,
  RecordingTurn,
} from '@retainer/shared';

/** A `recordings` row as postgres.js returns it. */
export type RecordingRow = {
  id: string;
  workspace_id: string;
  owner: string;
  recorded_by: string | null;
  actor: Actor;
  client_recording_id: string;
  source: RecordingSource;
  intake: 'parts' | 'recall';
  provider_ref: unknown;
  recall_wake: string | number;
  notes: string;
  provider_speaker_timeline:
    | { participantId: number; startMs: number; endMs: number; host: boolean; name?: string }[]
    | null;
  status: RecordingStatus;
  error: RecordingError | null;
  due_at: Date;
  lease_until: Date | null;
  fence: string | number;
  transcript: RecordingTranscriptState;
  notes_status: RecordingNotesStatus;
  notes_error: RecordingNotesError | null;
  notes_attempts: number;
  notes_answer: unknown;
  notes_run: { people?: string[] } | null;
  notes_field_id: string | null;
  fallback_title_assertion_id: string | null;
  started_at: Date;
  duration_ms: number | null;
  title: string | null;
  title_fallback: boolean;
  participants: RecordingParticipant[];
  attendee_names: string[];
  about: string[];
  meeting: { url?: string; platform?: string } | null;
  calendar_entry: string | null;
  media_type: string;
  storage_id: string;
  audio_key: string | null;
  audio_bytes: string | number | null;
  audio_sha256: string | null;
  audio_erased_at: Date | null;
  partial: boolean;
  part_count: number | null;
  seal_hash: string | null;
  sealed_at: Date | null;
  activity_at: Date;
  speakers: Record<string, RecordingSpeaker>;
  provider_speaker_names: Record<string, string> | null;
  turns: RecordingTurn[] | null;
  language: string | null;
  attempt_id: string | null;
  event_id: string | null;
  created_at: Date;
  updated_at: Date;
};

export type PartRow = { index: number; bytes: number; sha256: string; object_key: string };
