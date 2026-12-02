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
    expect(await measure(fixture('m4a.m4a'), 'audio/webm')).toBeGreaterThan(2900);
  });

  it.each([
    ['an MP4', 'audio/webm', '\0\0\0\x20ftypisom'],
    ['an APE tag first', 'audio/webm', 'APETAGEX'],
    ['an ID3 tag first', 'audio/mpeg', 'ID3\x04\0\0\0\0'],
    ['unknown bytes', 'audio/wav', 'RIFFxxxx'],
  ])('limits the read of %s', async (_, mediaType, start) => {
    const length = new AudioLength(mediaType, [{ bytes: 70 * 1024 * 1024 }]);
    await length.write(Buffer.from(start, 'latin1'));
    expect((length as unknown as { limit: number }).limit).toBe(64 * 1024 * 1024);
    await length.end();
  });

  it.each([
    ['a WebM', '\x1a\x45\xdf\xa3'],
    ['an Ogg', 'OggS'],
  ])('reads all of %s, even when its first bytes come in pieces', async (_, magic) => {
    const length = new AudioLength('audio/webm', [{ bytes: 8 }]);
    for (const byte of Buffer.from(magic, 'latin1')) await length.write(Uint8Array.of(byte));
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

  it('keeps a header’s length past the read limit, and nothing else', async () => {
    // A 70 MiB CD-quality WAV: its header says the length up front.
    const data = 70 * 1024 * 1024;
    const header = Buffer.alloc(44);
    header.write('RIFF', 0, 'latin1');
    header.writeUInt32LE(36 + data, 4);
    header.write('WAVEfmt ', 8, 'latin1');
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(2, 22);
    header.writeUInt32LE(44_100, 24);
    header.writeUInt32LE(176_400, 28);
    header.writeUInt16LE(4, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36, 'latin1');
    header.writeUInt32LE(data, 40);
    const wav = new AudioLength('audio/wav', [{ bytes: 44 + data }]);
    await wav.write(header);
    const silence = new Uint8Array(1024 * 1024);
    for (let i = 0; i < 70; i++) await wav.write(silence);
    expect(await wav.end()).toBe(Math.round((data / 176_400) * 1000));
    // An MP3 or FLAC cut at the limit could undercount its frames.
    for (const [file, type] of [
      ['vbr.mp3', 'audio/mpeg'],
      ['flac.flac', 'audio/flac'],
    ] as const) {
      const cut = new AudioLength(type, [{ bytes: 70 * 1024 * 1024 }]);
      await cut.write(fixture(file));
      for (let i = 0; i < 70; i++) await cut.write(silence);
      expect(await cut.end()).toBeNull();
    }
  });
});
