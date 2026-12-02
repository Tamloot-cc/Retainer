import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AudioLength } from './audio-length.js';

const fixture = (name: string) =>
  readFileSync(new URL(`../../test/fixtures/audio/${name}`, import.meta.url));

/** Feeds a file in small chunks, as a join streams its parts. */
async function measure(bytes: Uint8Array, mediaType: string, chunk = 1000) {
  const length = new AudioLength(mediaType, bytes.length);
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

  it('stops reading an MP4 past its limit, and measures nothing', async () => {
    const length = new AudioLength('video/mp4', 70 * 1024 * 1024);
    const chunk = new Uint8Array(1024 * 1024);
    for (let i = 0; i < 70; i++) await length.write(chunk);
    expect(await length.end()).toBeNull();
  });
});
