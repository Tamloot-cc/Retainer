import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { RECORDING_LIMITS } from '@retainer/shared';
import { parseStream } from 'music-metadata';

/**
 * An MP4's parser keeps every metadata tag it reads until it is done, so a
 * file made of tags would hold memory the size of the file. Of anything the
 * parser might read as an MP4 (an ISO box at byte 4, a leading ID3 tag it
 * looks behind, or an MP4 declared type) it reads at most this much; past
 * it, the length is unmeasured. Over 2 hours
 * at 64 kbit/s; a longer MP4 whose header comes last keeps the sent length.
 */
const MP4_READ_LIMIT = 64 * 1024 * 1024;
/** The box types music-metadata reads as an MP4 at byte 4 (`MediaFileType`). */
const ISO_BOXES = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'styp', 'uuid']);
const MP4_TYPES = new Set([
  'audio/mp4',
  'audio/x-m4a',
  'audio/m4a',
  'video/mp4',
  'video/quicktime',
]);
/** What the reader may hold before the join waits for it. */
const BUFFER_BYTES = 4 * 1024 * 1024;

/**
 * Measures an audio file's length from its bytes as a join streams them
 * (recording spec §5.2, §6.3): the server's own count, not the client's. It
 * reads what each format keeps (a WebM's block times, an MP4's header, a
 * WAV's data size, MP3 frames) with music-metadata, and never decodes audio.
 *
 * It never fails or holds up the join: bytes it does not need (most formats
 * keep their length near the start) are dropped, and a file it cannot read,
 * or a length no recording can have, measures as null.
 */
export class AudioLength {
  private readonly input = new PassThrough({ highWaterMark: BUFFER_BYTES });
  private readonly result: Promise<number | null>;
  /** The first bytes, which say whether it is an MP4, then what it may read. */
  private head = new Uint8Array(0);
  private limit: number;
  private fed = 0;

  constructor(mediaType: string, parts: readonly { bytes: number }[]) {
    this.limit = MP4_TYPES.has(mediaType) ? MP4_READ_LIMIT : Number.POSITIVE_INFINITY;
    const size = parts.reduce((sum, part) => sum + part.bytes, 0);
    this.result = parseStream(
      this.input,
      { mimeType: mediaType, size },
      { duration: true, skipCovers: true },
    )
      .then(({ format }) => {
        const ms = Math.round((format.duration ?? 0) * 1000);
        return Number.isFinite(ms) && ms > 0 && ms <= RECORDING_LIMITS.durationMs ? ms : null;
      })
      .catch(() => null)
      .finally(() => this.input.destroy());
  }

  /** Feeds the next bytes, waiting while the reader catches up. */
  async write(chunk: Uint8Array): Promise<void> {
    if (this.input.destroyed) return;
    // A part can be a few bytes, so the signature may span several writes.
    if (this.head.length < 8) {
      this.head = Buffer.concat([this.head, chunk.subarray(0, 8 - this.head.length)]);
      if (mayBeMp4(this.head)) this.limit = MP4_READ_LIMIT;
    }
    this.fed += chunk.byteLength;
    if (this.fed > this.limit) {
      this.input.destroy(new Error('read limit'));
      return;
    }
    if (!this.input.write(chunk))
      await Promise.race([once(this.input, 'drain').catch(() => {}), this.result]);
  }

  /** The length in milliseconds once every byte is fed, or null. */
  async end(): Promise<number | null> {
    if (!this.input.destroyed) this.input.end();
    return this.result;
  }
}

/** Whether the first bytes may lead the parser to read an MP4. */
const mayBeMp4 = (head: Uint8Array) => {
  const text = Buffer.from(head).toString('latin1');
  return text.startsWith('ID3') || ISO_BOXES.has(text.slice(4, 8));
};
