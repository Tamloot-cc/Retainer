import { isOutstanding, type RecordingSpeaker, type RecordingView } from '@retainer/shared';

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

/** A status a member understands (§12): no "transcribing", no "sealed". */
export function statusWords(recording: Pick<RecordingView, 'status' | 'transcript' | 'error'>) {
  switch (recording.status) {
    case 'open':
      return 'Recording';
    case 'sealed':
      return 'Uploading';
    case 'joined':
      return recording.transcript === 'pending' ? 'Writing out the text' : 'Saving';
    case 'done':
      return recording.transcript === 'pending' ? 'Writing out the text' : 'Done';
    case 'discarded':
      return 'Discarded';
    case 'failed':
      return 'Failed';
  }
}

/** Why a recording failed, in plain words. */
export const ERROR_WORDS: Record<NonNullable<RecordingView['error']>, string> = {
  missing_parts: 'Part of the audio never arrived.',
  join_failed: 'The audio could not be put together.',
  provider_failed: 'The audio could not be sent to be written out.',
  transcription_failed: 'The text could not be written out.',
  cannot_log: 'It could not be added to the timeline. An admin can check Settings → Recording.',
  owner_left: 'The person who recorded it can no longer add to this workspace.',
};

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
export function speakerLabel(speaker: string) {
  const n = /^speaker_(\d+)$/.exec(speaker)?.[1];
  return n === undefined ? speaker : `Speaker ${Number(n) + 1}`;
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
