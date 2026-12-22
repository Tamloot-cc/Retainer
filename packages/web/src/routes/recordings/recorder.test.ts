import { afterEach, describe, expect, it, vi } from 'vitest';

const sealed: string[] = [];
vi.mock('../../api/client.js', () => ({
  api: {
    startRecording: async () => ({ recording: { id: 'live1' }, alsoRecording: [] }),
    recordingPart: async () => ({}),
    sealRecording: async (id: string) => {
      sealed.push(id);
      return {};
    },
  },
}));

import { captureLock, FakeLocks, holdLock } from './locks.js';
import { MemoryStore, type Session } from './queue.js';
import { captureLimit, Recorder } from './recorder.js';

const limits = {
  partBytes: 8 * 1024 * 1024,
  parts: 2000,
  bytes: 300 * 1024 * 1024,
  durationMs: 8 * 3600_000,
};
const session = (over: Partial<Session> = {}): Session => ({
  id: 'r1',
  workspace: 'w1',
  owner: 'user:u1',
  source: 'web',
  mediaType: 'audio/webm',
  startedAt: new Date().toISOString(),
  durationMs: 5000,
  state: 'stopped',
  nextIndex: 0,
  sent: [],
  ...over,
});
function recorder(discard: (id: string) => Promise<never>, locks = new FakeLocks()) {
  const store = new MemoryStore();
  const r = new Recorder('w1', 'user:u1', limits, store, locks, {
    discardRecording: discard as never,
  });
  return { r, store, locks };
}

describe('the recorder (§12)', () => {
  it('keeps a recording whose discard the server has not confirmed, and retries it', async () => {
    let answer: () => Promise<never> = async () => {
      throw Object.assign(new Error('offline'), { status: 0 });
    };
    const { r, store } = recorder(() => answer());
    await store.saveSession(session());
    await expect(r.discardWaiting('r1')).rejects.toThrow('could not be discarded yet');
    expect(await store.session('r1')).toMatchObject({ discard: true });
    expect(r.sessions().map((s) => s.id)).toEqual(['r1']);
    answer = async () => ({ id: 'r1', status: 'discarded' }) as never;
    await r.discardWaiting('r1');
    expect(await store.session('r1')).toBeUndefined();
  });

  it('forgets a recording the server no longer has', async () => {
    const { r, store } = recorder(async () => {
      throw Object.assign(new Error('not found'), { status: 404 });
    });
    await store.saveSession(session());
    expect(await r.discardWaiting('r1')).toBeNull();
    expect(await store.session('r1')).toBeUndefined();
  });

  it('offers for recovery only recordings no other tab is still capturing', async () => {
    const { r, store, locks } = recorder(async () => ({}) as never);
    await store.saveSession(session({ id: 'r1' }));
    await store.saveSession(session({ id: 'r2', state: 'recording' }));
    await store.saveSession(session({ id: 'r3', owner: 'user:u2' }));
    const release = await holdLock(locks, captureLock('r2'));
    await r.refresh();
    expect(r.sessions().map((s) => s.id)).toEqual(['r1']);
    await expect(r.finishWaiting('r2')).rejects.toThrow('still going in another tab');
    release();
    await r.refresh();
    expect(
      r
        .sessions()
        .map((s) => s.id)
        .sort(),
    ).toEqual(['r1', 'r2']);
  });

  it('stops capture before the limits the server enforces (§5.1)', () => {
    expect(captureLimit({ elapsedMs: 1000, bytes: 10, chunks: 1 }, limits)).toBeNull();
    expect(captureLimit({ elapsedMs: limits.durationMs, bytes: 10, chunks: 1 }, limits)).toBe(
      'duration',
    );
    expect(captureLimit({ elapsedMs: 1000, bytes: limits.bytes, chunks: 1 }, limits)).toBe('size');
    expect(captureLimit({ elapsedMs: 1000, bytes: 1, chunks: 20 * 1999 }, limits)).toBe('parts');
  });

  describe('a save that fails after Stop', () => {
    class FakeMediaRecorder {
      static isTypeSupported = () => true;
      state = 'inactive';
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;
      start() {
        this.state = 'recording';
      }
      stop() {
        this.state = 'inactive';
        // The last second arrives after Stop, then the recorder stops.
        this.ondataavailable?.({ data: new Blob(['last']) });
        this.onstop?.();
      }
    }
    afterEach(() => vi.unstubAllGlobals());

    it('keeps the recording on this device, unsealed, and says so', async () => {
      vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
      vi.stubGlobal('navigator', {
        mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) },
      });
      const store = new MemoryStore();
      store.addChunk = async () => {
        throw new Error('quota exceeded');
      };
      const r = new Recorder('w1', 'user:u1', limits, store, new FakeLocks());
      await r.start({});
      r.stop();
      await vi.waitFor(() => expect(r.snapshot().phase).toBe('idle'));
      await vi.waitFor(() => expect(r.sessions().map((s) => s.id)).toEqual(['live1']));
      expect(sealed).toEqual([]);
      expect(r.notice).toEqual({ kind: 'local_save_failed', savedMs: 0 });
    });

    it('says it is finishing from Stop until the server has the recording', async () => {
      vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
      vi.stubGlobal('navigator', {
        mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) },
      });
      sealed.length = 0;
      const r = new Recorder('w1', 'user:u1', limits, new MemoryStore(), new FakeLocks());
      vi.spyOn(r.queue, 'finish').mockImplementation(async (id) => {
        sealed.push(id);
        return {} as never;
      });
      await r.start({});
      const seen: string[] = [];
      r.subscribe(() => {
        if (r.snapshot().phase === 'idle')
          seen.push(`${r.finishing() ? 'finishing' : 'finished'}, sealed ${sealed.length}`);
      });
      r.stop();
      await vi.waitFor(() => expect(seen.at(-1)).toBe('finished, sealed 1'));
      expect(seen[0]).toBe('finishing, sealed 0');
    });
  });
});
