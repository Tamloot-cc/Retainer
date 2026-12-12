import { expect, it } from 'vitest';
import { stereoRecording } from './recording.js';

function pcm(samples: number[]) {
  const bytes = Buffer.alloc(samples.length * 2);
  for (const [index, sample] of samples.entries()) bytes.writeInt16LE(sample, index * 2);
  return bytes;
}

it('uploads speech from both sides on separate channels with the wave header first on join', async () => {
  let time = 0;
  const bytes = new Map<number, Buffer>();
  const recording = stereoRecording(
    async (index, pcm) => {
      bytes.set(index, pcm);
      return { index, bytes: pcm.length, sha256: 'unused' };
    },
    async (parts, durationMs) => {
      expect(parts.map(({ index }) => index)).toEqual([0, 1, 2]);
      expect(durationMs).toBe(6000);
    },
    () => time,
  );
  recording.input(pcm([100, 200]));
  recording.output(pcm([300, 400]));
  time += 6000;
  recording.stop();
  // Waiting for the last transcript and review must not pad the WAV with silence.
  time += 7000;
  await recording.seal();
  expect(bytes.get(0)?.toString('ascii', 0, 4)).toBe('RIFF');
  expect(bytes.get(0)?.readUInt16LE(22)).toBe(2);
  expect([0, 2, 4, 6].map((offset) => bytes.get(1)?.readInt16LE(offset))).toEqual([
    100, 300, 200, 400,
  ]);
});
