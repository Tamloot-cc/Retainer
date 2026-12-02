import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { RECORDING_LIMITS } from '@retainer/shared';
import { parseStream } from 'music-metadata';

/**
 * An MP4's parser keeps every metadata tag it reads until it is done, so a
 * file made of tags would hold memory the size of the file. Of anything
 * that looks like an MP4 (`ftyp` at byte 4, whatever its declared type) it
 * reads at most this much; past it, the length is unmeasured. Over 2 hours
 * at 64 kbit/s; a longer MP4 whose header comes last keeps the sent length.
 */
const MP4_READ_LIMIT = 64 * 1024 * 1024;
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
  /** Bytes it may still read; set once the first bytes say what the file is. */
  private remaining: number | null = null;

  constructor(mediaType: string, parts: readonly { bytes: number }[]) {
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
    this.remaining ??= isMp4(chunk) ? MP4_READ_LIMIT : Number.POSITIVE_INFINITY;
    this.remaining -= chunk.byteLength;
    if (this.remaining < 0) {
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

/** Whether the first bytes are an MP4's (an ISO media file's `ftyp` box). */
const isMp4 = (chunk: Uint8Array) =>
  chunk.length >= 8 && Buffer.from(chunk.subarray(4, 8)).toString('latin1') === 'ftyp';
