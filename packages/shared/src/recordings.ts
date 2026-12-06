import { z } from 'zod';
import { isoDateTimeSchema } from './values.js';

/**
 * Recording and transcription (docs/specs/recording.md): the public API
 * every client records through. The shapes here are shared by the server,
 * the SDK and the web app.
 */

export const RECORDING_LIMITS = {
  /** A part is at most 8 MiB (§5.1). */
  partBytes: 8 * 1024 * 1024,
  parts: 2000,
  /** Eight hours. */
  durationMs: 8 * 60 * 60 * 1000,
} as const;

/** What a live recording is written as (§5.1): fragmented MP4 with AAC, or WebM with Opus. */
export const LIVE_MEDIA_TYPES = ['audio/mp4', 'audio/webm'] as const;
/** Formats an uploaded audio file may be in: anything the speech provider reads. */
export const UPLOAD_MEDIA_TYPES = [
  'audio/mp4',
  'audio/x-m4a',
  'audio/m4a',
  'audio/aac',
  'audio/webm',
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/ogg',
  'audio/flac',
  'audio/x-flac',
  'video/mp4',
  'video/webm',
] as const;

export const RECORDING_SOURCES = ['web', 'upload', 'desktop', 'extension', 'ios'] as const;
export type RecordingSource = (typeof RECORDING_SOURCES)[number] | 'call';
export type RecordingStatus = 'open' | 'sealed' | 'joined' | 'failed' | 'done' | 'discarded';

/**
 * Whether a recording is outstanding (§12): still on its way to an event and
 * its text, or failed. The list's `outstanding=true` filter is the same rule.
 */
export const isOutstanding = (r: { status: RecordingStatus; transcript: string }) =>
  r.status === 'sealed' ||
  r.status === 'joined' ||
  r.status === 'failed' ||
  (r.status === 'done' && r.transcript === 'pending');
export type RecordingError =
  | 'missing_parts'
  | 'join_failed'
  | 'provider_failed'
  | 'transcription_failed'
  | 'cannot_log'
  | 'owner_left';
export type RecordingTranscriptState = 'pending' | 'ready' | 'failed' | 'off';

const sha256 = z.string().regex(/^[a-f0-9]{64}$/, 'a lowercase hex SHA-256');
const mediaType = z
  .string()
  .max(150)
  .transform((value) => value.split(';')[0]?.trim().toLowerCase() ?? '')
  .pipe(z.enum(UPLOAD_MEDIA_TYPES));

/** A participant as `log_event` takes it: an email or phone handle, a record ID, or both. */
export const recordingParticipantSchema = z.strictObject({
  handle: z.string().trim().min(1).max(320).optional(),
  recordId: z.uuid().optional(),
  role: z.string().trim().min(1).max(100).optional(),
});
export type RecordingParticipant = z.infer<typeof recordingParticipantSchema>;

export const RECORDER_CLIENT_ID = 'retainer-companion';
export const RECALL_REGIONS = ['us-east-1', 'us-west-2', 'eu-central-1', 'ap-northeast-1'] as const;
export type RecallRegion = (typeof RECALL_REGIONS)[number];

const details = {
  title: z.string().trim().min(1).max(500).optional(),
  participants: z.array(recordingParticipantSchema).max(200).optional(),
  /** Names with no email or phone; kept for people and agents to read, never participants (§7). */
  attendeeNames: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
  about: z.array(z.uuid()).max(200).optional(),
  calendarEntry: z.uuid().optional(),
};

export const startRecordingSchema = z.strictObject({
  clientRecordingId: z.string().trim().min(1).max(200),
  source: z.enum(RECORDING_SOURCES),
  intake: z.enum(['parts', 'recall']).default('parts'),
  mediaType,
  startedAt: isoDateTimeSchema,
  appVersion: z
    .string()
    .max(100)
    .regex(/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.+-]+)?$/)
    .optional(),
  platform: z.enum(['darwin', 'win32']).optional(),
  meeting: z
    .strictObject({
      url: z.url().max(2000).optional(),
      platform: z.string().trim().min(1).max(100).optional(),
    })
    .optional(),
  ...details,
});
export type StartRecordingInput = z.input<typeof startRecordingSchema>;

export const updateRecordingSchema = z.strictObject({
  title: details.title.unwrap().nullable().optional(),
  participants: details.participants,
  about: details.about,
  calendarEntry: details.calendarEntry.unwrap().nullable().optional(),
  notes: z
    .string()
    .max(20_000)
    .refine((value) => !value.includes('\0'), 'notes contain a null character')
    .optional(),
});
export type UpdateRecordingInput = z.infer<typeof updateRecordingSchema>;
export type RecorderIdentityView = {
  workspace: { id: string; name: string; slug: string };
  googleCalendarInstallationId?: string;
  person: { id: string; name: string };
  canRecord: boolean;
};

/** A person a recorder can add to a meeting (companion-app.md §6.2): the record, its name and email. */
export type RecorderPerson = { id: string; name: string | null; email: string | null };
export type RecorderPeopleView = { people: RecorderPerson[] };
export const RECORDER_PEOPLE_LIMIT = 10;

export const recordingPartSchema = z.strictObject({
  index: z
    .number()
    .int()
    .min(0)
    .max(RECORDING_LIMITS.parts - 1),
  bytes: z.number().int().min(1).max(RECORDING_LIMITS.partBytes),
  sha256,
});
export type RecordingPartInput = z.infer<typeof recordingPartSchema>;

export const sealRecordingSchema = z.strictObject({
  parts: z.array(recordingPartSchema).min(1).max(RECORDING_LIMITS.parts),
  durationMs: z.number().int().min(0).max(RECORDING_LIMITS.durationMs),
  ...details,
});
export type SealRecordingInput = z.input<typeof sealRecordingSchema>;

/** A speaker label named by a person or an agent (§8.2): a record, or a plain name. */
export const recordingSpeakerSchema = z.union([
  z.strictObject({ recordId: z.uuid() }),
  z.strictObject({ name: z.string().trim().min(1).max(200) }),
]);
export type RecordingSpeaker = z.infer<typeof recordingSpeakerSchema>;
export const nameSpeakersSchema = z.strictObject({
  speakers: z.record(z.string().regex(/^speaker_\d{1,3}$/), recordingSpeakerSchema.nullable()),
});
export type NameSpeakersInput = z.infer<typeof nameSpeakersSchema>;

export const recordingNotesSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  fields: z.record(z.uuid(), z.union([z.uuid(), z.literal('create')])).optional(),
  person: z
    .union([
      z.literal('create'),
      z.strictObject({
        typeId: z.uuid(),
        email: z.uuid(),
        name: z.uuid(),
        company: z.uuid().optional(),
      }),
    ])
    .nullable()
    .optional(),
  instructions: z.string().trim().max(2000).nullable().optional(),
});
export type RecordingNotesSettingsInput = z.infer<typeof recordingNotesSettingsSchema>;
export type RecordingNotesStatus = 'off' | 'pending' | 'ready' | 'failed';
export type RecordingNotesError = 'model' | 'empty' | 'too_long' | 'refused' | 'write';
export type RecordingNotes = {
  status: RecordingNotesStatus;
  error?: RecordingNotesError;
  text?: string;
  people?: string[];
};

export const recordingSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  notes: recordingNotesSettingsSchema.optional(),
  /** The event type recordings become: its API name or its ID. */
  eventType: z.string().trim().min(1).max(100).nullable().optional(),
  /** Days after the recording its audio is erased; null keeps it. */
  keepAudioDays: z
    .union([z.literal(30), z.literal(90)])
    .nullable()
    .optional(),
});
export type RecordingSettingsInput = z.infer<typeof recordingSettingsSchema>;

export type RecordingNotesPlan = {
  fields: {
    typeId: string;
    label: string;
    field: string;
    reason: string;
    options: { id: string; label: string }[];
  }[];
  person: Exclude<RecordingNotesSettingsInput['person'], undefined>;
  personReason: string;
  people: {
    typeId: string;
    label: string;
    emails: { id: string; label: string }[];
    names: { id: string; label: string }[];
    companies: { id: string; label: string }[];
  }[];
};

export type RecordingSettings = {
  notes?: {
    enabled: boolean;
    fields: Record<string, string>;
    person: Exclude<RecordingNotesSettingsInput['person'], undefined>;
    instructions: string | null;
    problems: string[];
  };
  enabled: boolean;
  eventType: { id: string; name: string; label: string } | null;
  /** Set when the chosen type was deleted or now needs another field (§7). */
  eventTypeProblem: 'missing' | 'required_fields' | null;
  keepAudioDays: 30 | 90 | null;
  /** Whether this server transcribes; without a speech key it stores audio only. */
  transcription: boolean;
  /** Who the audio is sent to, in plain words, when it is transcribed. */
  provider: string | null;
};

export type RecordingTurn = { speaker: string; startMs: number; text: string };

export type RecordingView = {
  id: string;
  status: RecordingStatus;
  error: RecordingError | null;
  source: RecordingSource;
  intake: 'parts' | 'recall';
  transcript: RecordingTranscriptState;
  aiNotes?: RecordingNotes;
  startedAt: string;
  durationMs: number | null;
  title: string | null;
  notes: string;
  mediaType: string;
  owner: { id: string; name: string | null };
  mine: boolean;
  partial: boolean;
  participants: RecordingParticipant[];
  attendeeNames: string[];
  about: string[];
  meeting: { url?: string; platform?: string } | null;
  calendarEntry: string | null;
  eventId: string | null;
  audio: { bytes: number; erased: boolean } | null;
  /** Parts issued so far, for a client that resumes an upload. */
  parts: { index: number; bytes: number; sha256: string }[];
  speakers: Record<string, RecordingSpeaker>;
  language: string | null;
  createdAt: string;
  /** What a person can do now (§4.1, §12). */
  actions: { finishNow: boolean; retry: boolean; addWithoutText: boolean; discard: boolean };
};

/** Another open recording of the same meeting (§5.4). */
export type RecordingElsewhere = {
  id: string;
  owner: { id: string; name: string | null };
  mine: boolean;
  source: RecordingSource;
  startedAt: string;
};

export type StartRecordingResult = {
  recording: RecordingView;
  created: boolean;
  /** The short-lived Recall upload token, only returned at start while open. */
  uploadToken?: string;
  /** Recordings of the same meeting already running: a client must say so. */
  alsoRecording: RecordingElsewhere[];
};

export type RecordingPartTransfer = {
  index: number;
  url: string;
  headers: Record<string, string>;
  expiresAt: string;
};

export type RecordingPlayback = {
  url: string;
  expiresAt: string;
  mediaType: string;
  /** The length saved with the recording; a joined WebM reports none (§12). */
  durationMs: number | null;
};

export type RecordingTranscriptPage = {
  turns: RecordingTurn[];
  speakers: Record<string, RecordingSpeaker>;
  nextAfter: number | null;
};

export type RecordingConfig = {
  /** False when the server has no file storage (§13). */
  available: boolean;
  /** Whether the workspace has Recording turned on. */
  enabled: boolean;
  transcription: boolean;
  limits: { partBytes: number; parts: number; bytes: number; durationMs: number };
  liveMediaTypes: readonly string[];
  uploadMediaTypes: readonly string[];
  intakes: ('parts' | 'recall')[];
  recallRegion: RecallRegion | null;
  /** Text while the meeting is going (§6.4); not in this release. */
  liveText: boolean;
  /** The oldest client version this server still supports. */
  minimumClientVersion: string;
};
