import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { parseStream } from 'music-metadata';

/**
 * MP4's parser keeps every metadata tag it reads until it is done, so a
 * file made of tags would hold memory the size of the file. It reads at most
 * this much; past it, the length is unmeasured. An hour at 128 kbit/s is 58 MB.
 */
const MP4_READ_LIMIT = 64 * 1024 * 1024;
const MP4_TYPES = new Set([
  'audio/mp4',
  'audio/x-m4a',
  'audio/m4a',
  'video/mp4',
  'video/quicktime',
]);

/**
 * Measures an audio file's length from its bytes as a join streams them
 * (recording spec §5.2, §6.3): the server's own count, not the client's. It
 * reads what each format keeps (a WebM's block times, an MP4's header, a
 * WAV's data size, MP3 frames) with music-metadata, and never decodes audio.
 *
 * It never fails or holds up the join: bytes it does not need (most formats
 * keep their length near the start) are dropped, and a file it cannot read
 * measures as null.
 */
export class AudioLength {
  private readonly input = new PassThrough();
  private readonly result: Promise<number | null>;
  private readonly limit: number;
  private fed = 0;
  private settled = false;

  constructor(mediaType: string, size: number) {
    this.limit = MP4_TYPES.has(mediaType) ? MP4_READ_LIMIT : Number.POSITIVE_INFINITY;
    this.result = parseStream(
      this.input,
      { mimeType: mediaType, size },
      { duration: true, skipCovers: true },
    )
      .then(({ format }) =>
        format.duration && Number.isFinite(format.duration) && format.duration > 0
          ? Math.round(format.duration * 1000)
          : null,
      )
      .catch(() => null)
      .finally(() => {
        this.settled = true;
        this.input.destroy();
      });
  }

  /** Feeds the next bytes, waiting while the reader catches up. */
  async write(chunk: Uint8Array): Promise<void> {
    if (this.settled || this.input.destroyed) return;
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
    if (!this.settled && !this.input.destroyed) this.input.end();
    return this.result;
  }
}
