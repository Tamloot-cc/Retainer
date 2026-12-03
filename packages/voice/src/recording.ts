import { createHash } from 'node:crypto';
import type { CustomerRuntimeApi, RecordingPartInput } from '@retainer/shared';
import type { CallRecording } from './call.js';

const sampleRate = 24_000;
const frameBytes = 4;

function waveHeader(frames: number) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + frames * frameBytes, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * frameBytes, 28);
  header.writeUInt16LE(frameBytes, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(frames * frameBytes, 40);
  return header;
}

type Send = (index: number, pcm: Buffer) => Promise<RecordingPartInput>;

export function stereoRecording(
  upload: Send,
  complete: (parts: RecordingPartInput[], durationMs: number) => Promise<unknown>,
  now = () => performance.now(),
): CallRecording {
  const start = now();
  const partFrames = sampleRate * 5;
  const parts = new Map<number, Buffer>();
  const next = [0, 0];
  const uploaded: RecordingPartInput[] = [];
  let publishedFrames = 0;
  let failure = false;
  let flush = Promise.resolve();
  let sealed = false;
  const elapsed = () => Math.max(0, Math.floor(((now() - start) * sampleRate) / 1000));

  const send = (index: number, bytes: Buffer) => {
    flush = flush
      .then(async () => {
        if (!failure) uploaded.push(await upload(index, bytes));
      })
      .catch(() => {
        failure = true;
      });
  };
  const flushThrough = (until: number, last = false) => {
    while (publishedFrames + partFrames <= until || (last && publishedFrames < until)) {
      const index = publishedFrames / partFrames;
      const frames = Math.min(until - publishedFrames, partFrames);
      const bytes = parts.get(index) ?? Buffer.alloc(frames * frameBytes);
      parts.delete(index);
      send(index + 1, bytes.subarray(0, frames * frameBytes));
      publishedFrames += frames;
    }
  };
  const add = (channel: 0 | 1, pcm: Buffer) => {
    if (sealed || failure) return;
    const time = elapsed();
    const frames = Math.floor(pcm.length / 2);
    // Input frames are delivered at the end of their capture, output frames
    // queue for playback. Preserve a monotonic cursor on both channels.
    let frame = Math.max(publishedFrames, next[channel] ?? 0, channel === 0 ? time - frames : time);
    for (let sample = 0; sample < frames; sample++, frame++) {
      const part = Math.floor(frame / partFrames);
      let data = parts.get(part);
      if (!data) {
        data = Buffer.alloc(partFrames * frameBytes);
        parts.set(part, data);
      }
      data.writeInt16LE(
        pcm.readInt16LE(sample * 2),
        (frame % partFrames) * frameBytes + channel * 2,
      );
    }
    next[channel] = frame;
    flushThrough(Math.max(0, time - sampleRate));
  };
  return {
    input: (pcm) => add(0, pcm),
    output: (pcm) => add(1, pcm),
    clear() {
      const from = elapsed();
      const to = next[1] ?? from;
      for (let frame = Math.max(from, publishedFrames); frame < to; frame++) {
        const part = parts.get(Math.floor(frame / partFrames));
        part?.writeInt16LE(0, (frame % partFrames) * frameBytes + 2);
      }
      next[1] = from;
    },
    async seal() {
      if (sealed) return;
      sealed = true;
      const end = elapsed();
      if (end <= 0) return;
      flushThrough(end, true);
      send(0, waveHeader(end));
      await flush;
      if (!failure)
        await complete(
          uploaded.sort((a, b) => a.index - b.index),
          Math.round((end * 1000) / sampleRate),
        );
    },
  };
}

export function uploadCallRecording(api: CustomerRuntimeApi, id: string, token: string) {
  return stereoRecording(
    async (index, pcm) => {
      const part = {
        index,
        bytes: pcm.length,
        sha256: createHash('sha256').update(pcm).digest('hex'),
      };
      const transfer = await api.recordingPart(id, token, part);
      const response = await fetch(transfer.url, {
        method: 'PUT',
        headers: transfer.headers,
        body: Uint8Array.from(pcm),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error('Call audio upload failed');
      return part;
    },
    (parts, durationMs) => api.recordingSeal(id, token, parts, durationMs),
  );
}
