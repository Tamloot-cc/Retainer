import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AudioLength } from './audio-length.js';

const fixture = (name: string) =>
  readFileSync(new URL(`../../test/fixtures/audio/${name}`, import.meta.url));

/** Feeds a file in small chunks, as a join streams its parts. */
async function measure(bytes: Uint8Array, mediaType: string, chunk = 1000) {
  const length = new AudioLength(mediaType, [{ bytes: bytes.length }]);
  for (let at = 0; at < bytes.length; at += chunk)
    await length.write(bytes.subarray(at, at + chunk));
  return length.end();
}

describe('measuring audio from its bytes (§5.2)', () => {
  it.each([
    ['live.webm', 'audio/webm'],
    ['vbr.mp3', 'audio/mpeg'],
    ['wav.wav', 'audio/wav'],
    ['flac.flac', 'audio/flac'],
    ['m4a.m4a', 'audio/mp4'],
    ['frag.mp4', 'audio/mp4'],
    ['ogg.ogg', 'audio/ogg'],
    ['adts.aac', 'audio/aac'],
  ])('measures %s', async (name, mediaType) => {
    const ms = await measure(fixture(name), mediaType);
    expect(ms).toBeGreaterThan(2900);
    expect(ms).toBeLessThan(3100);
  });

  it('measures a WebM with no length in its header, like a browser recording', async () => {
    // Written as a live stream: no Duration and no cues, only block times.
    expect(await measure(fixture('live.webm'), 'audio/webm', 7)).toBeGreaterThan(2900);
  });

  it('answers null for bytes that are not audio, and never holds up the writer', async () => {
    expect(await measure(new Uint8Array(200_000).fill(7), 'audio/webm')).toBeNull();
    expect(await measure(new Uint8Array(), 'audio/mpeg')).toBeNull();
  });

  it('reads a file by its bytes, not its declared type', async () => {
    // So the MP4 limit below keys on the bytes too.
    expect(await measure(fixture('m4a.m4a'), 'audio/webm')).toBeGreaterThan(2900);
  });

  it.each([
    ['a free box first', 'audio/webm', '\0\0\0\x08free'],
    ['an ID3 tag first', 'audio/webm', 'ID3\x04\0\0\0\0'],
    ['an MP4 declared type', 'audio/mp4', 'RIFFxxxx'],
    ['a split ftyp', 'audio/webm', '\0\0\0'],
  ])('keeps the MP4 read limit with %s', async (_, mediaType, start) => {
    const length = new AudioLength(mediaType, [{ bytes: 70 * 1024 * 1024 }]);
    await length.write(Buffer.from(start, 'latin1'));
    if (start === '\0\0\0') await length.write(Buffer.from('\x20ftypisom', 'latin1'));
    expect((length as unknown as { limit: number }).limit).toBe(64 * 1024 * 1024);
    await length.end();
  });

  it('reads a WebM without a limit', async () => {
    const length = new AudioLength('audio/webm', [{ bytes: 8 }]);
    await length.write(Buffer.from('\x1a\x45\xdf\xa3\0\0\0\0', 'latin1'));
    expect((length as unknown as { limit: number }).limit).toBe(Number.POSITIVE_INFINITY);
    await length.end();
  });

  it('stops reading an MP4 past its limit, whatever its declared type', async () => {
    const length = new AudioLength('audio/webm', [{ bytes: 70 * 1024 * 1024 }]);
    // The signature split over parts of a few bytes each.
    for (const piece of ['\0\0\0', '\x20ft', 'yp', 'isom'])
      await length.write(Buffer.from(piece, 'latin1'));
    const rest = new Uint8Array(1024 * 1024);
    for (let i = 1; i < 70; i++) await length.write(rest);
    expect(await length.end()).toBeNull();
  });
});
