import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import { RetainerApiError } from '@retainer/sdk';
import { isOutstanding, type RecordingSpeaker, type RecordingView } from '@retainer/shared';
import { createUiI18n } from '../../locales/i18n.js';

/**
 * The pure pieces of recording in the browser (recording spec §5.1, §12):
 * which format to record, how audio becomes parts, and the plain words a
 * member reads. Kept apart from IndexedDB and the network so they test alone.
 */

/** About 20 seconds of speech a part: 8 hours stays under 2,000 parts (§5.1). */
export const PART_SECONDS = 20;
/** MediaRecorder hands over audio every second; each second is saved at once. */
export const CHUNK_MS = 1000;

/** Fragmented MP4 with AAC is preferred; WebM with Opus otherwise (§5.1). */
export function liveMediaType(isTypeSupported: (type: string) => boolean): string | null {
  for (const type of ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'])
    if (isTypeSupported(type)) return type;
  return null;
}

/** The media type the server keeps: no codec parameters. */
export const baseMediaType = (type: string) => type.split(';')[0]?.trim().toLowerCase() ?? '';

const EXTENSIONS: Record<string, string> = {
  m4a: 'audio/x-m4a',
  mp4: 'audio/mp4',
  aac: 'audio/aac',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  webm: 'audio/webm',
  flac: 'audio/flac',
};
/** An uploaded file's media type, from the browser or its name; null when not accepted. */
export function uploadMediaType(
  file: { type: string; name: string },
  accepted: readonly string[],
): string | null {
  const given = baseMediaType(file.type);
  if (given && accepted.includes(given)) return given;
  const guess = EXTENSIONS[file.name.split('.').pop()?.toLowerCase() ?? ''];
  return guess && accepted.includes(guess) ? guess : null;
}

/** Byte ranges of a file cut into parts of at most `partBytes` (§5.1: sliced byte by byte). */
export function fileSlices(
  size: number,
  partBytes: number,
): { index: number; start: number; end: number }[] {
  const slices = [];
  for (let start = 0, index = 0; start < size; start += partBytes, index++)
    slices.push({ index, start, end: Math.min(size, start + partBytes) });
  return slices;
}

/**
 * Groups saved one-second chunks into parts: a part closes after
 * `PART_SECONDS` chunks or before it would pass `partBytes`. With `final`
 * the last, shorter group closes too.
 */
export function groupChunks<T extends { size: number }>(
  chunks: T[],
  partBytes: number,
  final: boolean,
  perPart = PART_SECONDS,
): T[][] {
  const groups: T[][] = [];
  let current: T[] = [];
  let bytes = 0;
  for (const chunk of chunks) {
    if (current.length && (current.length >= perPart || bytes + chunk.size > partBytes)) {
      groups.push(current);
      current = [];
      bytes = 0;
    }
    current.push(chunk);
    bytes += chunk.size;
  }
  if (current.length && (final || current.length >= perPart)) groups.push(current);
  return groups;
}

export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const RECORDING_STATUS = {
  open: msg({ message: 'Recording', context: 'recording status' }),
  sealed: msg({ message: 'Uploading', context: 'recording status' }),
  joined: msg({ message: 'Saving', context: 'recording status' }),
  done: msg({ message: 'Done', context: 'recording status' }),
  discarded: msg({ message: 'Discarded', context: 'recording status' }),
  failed: msg({ message: 'Failed', context: 'recording status' }),
};
const TRANSCRIBING = msg`Writing out the text`;
export const RECORD_ACTION = msg({
  message: 'Record',
  context: 'start or manage audio recordings',
});

/** A status a member understands (§12): no "transcribing", no "sealed". */
export function statusWords(recording: Pick<RecordingView, 'status' | 'transcript' | 'error'>) {
  return (recording.status === 'joined' || recording.status === 'done') &&
    recording.transcript === 'pending'
    ? TRANSCRIBING
    : RECORDING_STATUS[recording.status];
}

/** Why a recording failed, in plain words. */
export const ERROR_WORDS: Record<NonNullable<RecordingView['error']>, MessageDescriptor> = {
  missing_parts: msg`Part of the audio never arrived.`,
  join_failed: msg`The audio could not be put together.`,
  provider_failed: msg`The audio could not be sent to be written out.`,
  transcription_failed: msg`The text could not be written out.`,
  cannot_log: msg`It could not be added to the timeline. An admin can check Settings → Recording.`,
  owner_left: msg`The person who recorded it can no longer add to this workspace.`,
};

const RECORDING_CHANGED = msg`The recording’s status changed. Check the available actions below.`;
const RECORDING_ACTION_ERRORS = new Map<string, MessageDescriptor>([
  ['recording_not_open', RECORDING_CHANGED],
  ['recording_moved', RECORDING_CHANGED],
  ['not_failed', RECORDING_CHANGED],
  ['already_sealed', RECORDING_CHANGED],
  ['cannot_add_without_text', RECORDING_CHANGED],
  [
    'recording_logged',
    msg`This recording is already on the timeline. Open its event to manage it.`,
  ],
  [
    'finish_unavailable',
    msg`Send the rest of the audio file from the device that uploaded it, or discard the recording.`,
  ],
  ['retry_unavailable', msg`This recording can no longer be retried.`],
  ['audio_erased', msg`The audio has been erased, so the recording cannot be transcribed.`],
  [
    'recording_off',
    msg`Recording is turned off in this workspace. An admin can enable it in Settings.`,
  ],
  [
    'workspace_setup_required',
    msg`Ask your workspace agent to set up recording destinations before recording.`,
  ],
  [
    'storage_quota_exceeded',
    msg`There is no room for more audio in this workspace. Ask an admin to check audio storage.`,
  ],
  [
    'recording_unavailable',
    msg`Recording is unavailable. Ask an admin to check the recording settings.`,
  ],
  [
    'invalid_calendar_entry',
    msg`The selected meeting is no longer available. Choose another meeting.`,
  ],
  [
    'unsupported_media_type',
    msg`That audio format is unsupported. Try uploading a supported audio file.`,
  ],
]);
export class RecordingLocalError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
  }
}
const RECORDING_BROWSER_ERRORS = new Map<string, MessageDescriptor>([
  ['UnsupportedRecordingBrowser', msg`This browser cannot record audio.`],
  [
    'RecordingInAnotherTab',
    msg`This recording is still going in another tab. Switch to that tab to finish it.`,
  ],
  [
    'DiscardStillPending',
    msg`The recording could not be discarded yet. Retainer keeps trying, and sends nothing more of it.`,
  ],
  [
    'AlreadyFinishedOnServer',
    msg`The recording was already finished on the server, so it was not discarded.`,
  ],

  [
    'NotAllowedError',
    msg`The browser was not allowed to use the microphone. Allow it in the address bar, then try again.`,
  ],
  ['NotFoundError', msg`No microphone was found.`],
  ['UnsupportedAudioFormat', msg`That file is not an audio format Retainer takes.`],
  ['AudioFileTooLarge', msg`That file is too large to upload.`],
]);
const RECORDING_UNCERTAIN = msg`Couldn’t confirm the recording update. Check its current status before trying again.`;
const RECORDING_SIGN_IN = msg`Sign in to continue.`;
const RECORDING_FORBIDDEN = msg`You don’t have permission to change this recording.`;
const RECORDING_GONE = msg`This recording is no longer available to you.`;

/** Explain failed actions using their stable error codes, including uncertain writes. */
export function recordingActionMessage(error: Error): MessageDescriptor {
  if (error instanceof RetainerApiError) {
    if (error.status === 401) return RECORDING_SIGN_IN;
    if (error.status === 403) return RECORDING_FORBIDDEN;
    if (error.status === 404 || error.status === 410) return RECORDING_GONE;
    return RECORDING_ACTION_ERRORS.get(error.code) ?? RECORDING_UNCERTAIN;
  }
  return RECORDING_BROWSER_ERRORS.get(error.name) ?? RECORDING_UNCERTAIN;
}

/** Whether the Record button shows a mark: something still in progress, or failed. */
export function recordingsMark(
  recordings: Pick<RecordingView, 'status' | 'transcript' | 'mine'>[],
) {
  const mine = recordings.filter((r) => r.mine && isOutstanding(r));
  if (mine.some((r) => r.status === 'failed')) return 'failed' as const;
  return mine.length ? ('busy' as const) : null;
}

/** `1:02:05` or `2:05`. */
export function clock(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600),
    m = Math.floor((total % 3600) / 60),
    s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** `speaker_0` → "Speaker 1", the label the stored text uses (§8.2). */
export function speakerLabel(speaker: string, i18n: I18n = createUiI18n()) {
  const n = /^speaker_(\d+)$/.exec(speaker)?.[1];
  return n === undefined ? speaker : t(i18n)`Speaker ${Number(n) + 1}`;
}

/** The plain name set for a label, if any; a record's name is looked up by the caller. */
export function speakerName(speaker: string, speakers: Record<string, RecordingSpeaker>) {
  const named = speakers[speaker];
  return named && 'name' in named ? named.name : null;
}

/**
 * A member's outstanding recordings for the mark: every page, until one
 * holds a failure (which outranks busy) or the list ends.
 */
export async function outstandingRecordings<R extends { status: string }>(
  page: (before?: string) => Promise<{ recordings: R[]; nextBefore?: string | null }>,
): Promise<{ recordings: R[] }> {
  const recordings: R[] = [];
  let before: string | undefined;
  do {
    const next = await page(before);
    recordings.push(...next.recordings);
    if (next.recordings.some((r) => r.status === 'failed')) break;
    before = next.nextBefore ?? undefined;
  } while (before);
  return { recordings };
}
