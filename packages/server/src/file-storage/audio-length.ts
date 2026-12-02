import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { RECORDING_LIMITS } from '@retainer/shared';
import { parseStream } from 'music-metadata';

/**
 * Some of music-metadata's parsers (MP4's above all) keep every metadata tag
 * they read until they are done, so a file made of tags would hold memory the
 * size of the file. Which parser reads a file is its choice (by signature,
 * behind leading tags, or by declared type), so the meter does not guess:
 * it reads at most this much of any file, except the two formats it knows
 * by their first bytes and must read to the end to measure, WebM (Matroska)
 * and Ogg. Past it, only a WAV's header length is kept;
 * otherwise the sent length stays.
 */
const READ_LIMIT = 64 * 1024 * 1024;
/** Matroska's EBML header, and Ogg's capture pattern. */
const FULL_READ = [Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('OggS', 'latin1')];
/**
 * Formats whose length is always in the header at the start, so a read cut
 * at the limit still knows it. Others would undercount: MP3 counts frames,
 * and so does a FLAC whose encoder left STREAMINFO's sample count at 0.
 */
const HEADER_LENGTH = new Set(['WAVE']);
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
  /** The first bytes, which say whether it may read the whole file. */
  private head = new Uint8Array(0);
  private limit = READ_LIMIT;
  private fed = 0;
  /** Whether the read stopped at the limit. */
  private cut = false;

  constructor(mediaType: string, parts: readonly { bytes: number }[]) {
    const size = parts.reduce((sum, part) => sum + part.bytes, 0);
    this.result = parseStream(
      this.input,
      { mimeType: mediaType, size },
      { duration: true, skipCovers: true },
    )
      .then(({ format }) => {
        if (this.cut && !HEADER_LENGTH.has(format.container ?? '')) return null;
        const ms = Math.round((format.duration ?? 0) * 1000);
        return Number.isFinite(ms) && ms > 0 && ms <= RECORDING_LIMITS.durationMs ? ms : null;
      })
      .catch(() => null)
      .finally(() => this.input.destroy());
  }

  /** Feeds the next bytes, waiting while the reader catches up. */
  async write(chunk: Uint8Array): Promise<void> {
    if (this.input.destroyed || this.cut) return;
    // A part can be a few bytes, so the signature may span several writes.
    if (this.head.length < 4) {
      this.head = Buffer.concat([this.head, chunk.subarray(0, 4 - this.head.length)]);
      if (FULL_READ.some((magic) => magic.equals(this.head))) this.limit = Number.POSITIVE_INFINITY;
    }
    this.fed += chunk.byteLength;
    if (this.fed > this.limit) {
      // Ends the read cleanly, so a length read from the header is kept.
      this.cut = true;
      this.input.end();
      return;
    }
    if (!this.input.write(chunk))
      await Promise.race([once(this.input, 'drain').catch(() => {}), this.result]);
  }

  /** The length in milliseconds once every byte is fed, or null. */
  async end(): Promise<number | null> {
    if (!this.input.destroyed && !this.cut) this.input.end();
    return this.result;
  }
}
