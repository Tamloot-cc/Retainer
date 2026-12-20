import { createHash } from 'node:crypto';
import { RetainerApiError } from '@retainer/sdk';
import type { RecordingPartInput } from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import { createUiI18n } from '../../locales/i18n.js';
import {
  clock,
  fileSlices,
  groupChunks,
  liveMediaType,
  outstandingRecordings,
  RecordingLocalError,
  recordingActionMessage,
  recordingsMark,
  speakerLabel,
  statusWords,
  uploadMediaType,
} from './parts.js';
import {
  isLimitError,
  MemoryStore,
  mergeSession,
  RecordingQueue,
  type Session,
  sentPrefix,
} from './queue.js';

const hex = (data: Uint8Array) => createHash('sha256').update(Buffer.from(data)).digest('hex');
const bytes = (...values: number[]) => new Uint8Array(values).buffer;

/** A fake Retainer and byte service: addresses per part, stored bytes by index. */
function fakeServer(failPut?: (index: number) => boolean) {
  const stored = new Map<number, Buffer>();
  const sealed: { parts: RecordingPartInput[]; durationMs: number }[] = [];
  const client = {
    recordingPart: async (_id: string, part: RecordingPartInput) => ({
      index: part.index,
      url: `https://bytes.test/${part.index}`,
      headers: { 'x-sha256': part.sha256 },
      expiresAt: new Date().toISOString(),
    }),
    sealRecording: async (
      _id: string,
      input: { parts: RecordingPartInput[]; durationMs: number },
    ) => {
      sealed.push(input);
      return { id: 'r1' } as never;
    },
  };
  const transfer = (async (url: string, init: RequestInit) => {
    const index = Number(url.split('/').pop());
    if (failPut?.(index)) return new Response('', { status: 503 });
    if (stored.has(index)) return new Response('', { status: 409 });
    stored.set(index, Buffer.from(init.body as ArrayBuffer));
    return new Response('', { status: 201 });
  }) as typeof fetch;
  return { client, transfer, stored, sealed };
}

const session = (over: Partial<Session> = {}): Session => ({
  id: 'r1',
  workspace: 'w1',
  owner: 'user:u1',
  source: 'web',
  mediaType: 'audio/webm',
  startedAt: new Date().toISOString(),
  durationMs: 0,
  state: 'recording',
  nextIndex: 0,
  sent: [],
  ...over,
});

describe('the parts queue (§5.1, §12)', () => {
  it('groups saved seconds into parts, sends them and seals with every part', async () => {
    const store = new MemoryStore();
    const server = fakeServer();
    const queue = new RecordingQueue(store, server.client, 1024, server.transfer);
    await store.saveSession(session());
    for (let seq = 0; seq < 45; seq++)
      await store.addChunk({ recordingId: 'r1', seq, data: bytes(seq), size: 1 });
    await queue.pack('r1');
    // Two full parts of 20 seconds; the last 5 seconds wait for more.
    expect((await store.parts('r1')).map((p) => p.bytes)).toEqual([20, 20]);
    expect(await store.chunks('r1')).toHaveLength(5);
    await queue.upload('r1');
    expect([...server.stored.keys()]).toEqual([0, 1]);
    await queue.update('r1', { durationMs: 45_000, state: 'stopped' });
    await queue.finish('r1');
    expect(server.sealed).toEqual([
      {
        durationMs: 45_000,
        parts: [0, 1, 2].map((index) => {
          const data = Buffer.concat(
            [...server.stored.entries()].filter(([i]) => i === index).map(([, b]) => b),
          );
          return { index, bytes: data.length, sha256: hex(data) };
        }),
      },
    ]);
    // The joined audio is every second, in order.
    expect(Buffer.concat([0, 1, 2].map((i) => server.stored.get(i) as Buffer))).toEqual(
      Buffer.from(Array.from({ length: 45 }, (_, i) => i)),
    );
    expect(await store.session('r1')).toBeUndefined();
  });

  it('keeps a part that failed to send, and sends it again after a reload', async () => {
    const store = new MemoryStore();
    let down = true;
    const server = fakeServer(() => down);
    await store.saveSession(session({ state: 'stopped', durationMs: 3000 }));
    for (let seq = 0; seq < 3; seq++)
      await store.addChunk({ recordingId: 'r1', seq, data: bytes(seq), size: 1 });
    const first = new RecordingQueue(store, server.client, 1024, server.transfer);
    await expect(first.finish('r1')).rejects.toThrow('could not be sent');
    expect(await store.parts('r1')).toHaveLength(1);
    // A new tab: a new queue over the same store.
    down = false;
    const second = new RecordingQueue(store, server.client, 1024, server.transfer);
    await second.finish('r1');
    expect(server.sealed[0]?.parts.map((p) => p.index)).toEqual([0]);
  });

  it('treats a part already stored as sent', async () => {
    const store = new MemoryStore();
    const server = fakeServer();
    server.stored.set(0, Buffer.from([0]));
    const queue = new RecordingQueue(store, server.client, 1024, server.transfer);
    await store.saveSession(session({ durationMs: 1000 }));
    await store.addChunk({ recordingId: 'r1', seq: 0, data: bytes(0), size: 1 });
    await queue.finish('r1');
    expect(server.sealed[0]?.parts).toHaveLength(1);
  });

  it('slices an uploaded file byte by byte', async () => {
    const store = new MemoryStore();
    const server = fakeServer();
    const queue = new RecordingQueue(store, server.client, 4, server.transfer);
    const file = new Blob([new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])]);
    await store.saveSession(session({ source: 'upload', state: 'stopped', file, durationMs: 10 }));
    await queue.finish('r1');
    expect(server.sealed[0]?.parts.map((p) => p.bytes)).toEqual([4, 4, 2]);
    expect(Buffer.concat([0, 1, 2].map((i) => server.stored.get(i) as Buffer))).toEqual(
      Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
    );
  });
});

describe('the parts queue on a shared browser, and at its limits (§5.1, §12)', () => {
  it("keeps each member's saved recordings apart in one workspace", async () => {
    const store = new MemoryStore();
    await store.saveSession(session({ id: 'a' }));
    await store.saveSession(session({ id: 'b', owner: 'user:u2' }));
    await store.saveSession(session({ id: 'c', workspace: 'w2' }));
    expect((await store.sessions('w1', 'user:u1')).map((s) => s.id)).toEqual(['a']);
    expect((await store.sessions('w1', 'user:u2')).map((s) => s.id)).toEqual(['b']);
  });

  it('never lets one writer undo another: length grows, stopped and discarding stay', () => {
    const stored = session({ durationMs: 9000, state: 'stopped', discard: true });
    const merged = mergeSession(stored, session({ durationMs: 4000, state: 'recording' }));
    expect(merged).toMatchObject({ durationMs: 9000, state: 'stopped', discard: true });
    expect(
      mergeSession(session({ durationMs: 1000 }), session({ durationMs: 2000 })).durationMs,
    ).toBe(2000);
  });

  it('sends nothing of a recording being discarded', async () => {
    const store = new MemoryStore();
    const server = fakeServer();
    const queue = new RecordingQueue(store, server.client, 1000, server.transfer);
    await store.saveSession(session({ state: 'stopped', discard: true }));
    for (let seq = 0; seq < 20; seq++)
      await store.addChunk({ recordingId: 'r1', seq, data: bytes(seq), size: 1 });
    await queue.pack('r1', true);
    await queue.upload('r1');
    expect(server.stored.size).toBe(0);
    await expect(queue.finish('r1')).rejects.toThrow('being discarded');
  });

  it('seals the parts the server took once it takes no more of a live recording', async () => {
    const store = new MemoryStore();
    const server = fakeServer();
    const tooLarge = Object.assign(new Error('the recording is too large'), {
      status: 413,
      code: 'recording_too_large',
    });
    const client = {
      ...server.client,
      recordingPart: async (id: string, part: RecordingPartInput) => {
        if (part.index === 2) throw tooLarge;
        return server.client.recordingPart(id, part);
      },
    };
    const queue = new RecordingQueue(store, client, 1000, server.transfer, 3_600_000);
    await store.saveSession(session({ durationMs: 60_000, state: 'stopped' }));
    for (let seq = 0; seq < 60; seq++)
      await store.addChunk({ recordingId: 'r1', seq, data: bytes(seq % 256), size: 1 });
    await queue.finish('r1');
    expect(server.sealed).toEqual([
      {
        parts: [expect.objectContaining({ index: 0 }), expect.objectContaining({ index: 1 })],
        durationMs: 40_000,
      },
    ]);
    expect(await store.session('r1')).toBeUndefined();
  });

  it('does not cut an uploaded file at a limit: a part of a file does not play (§5.3)', async () => {
    const store = new MemoryStore();
    const server = fakeServer();
    const client = {
      ...server.client,
      recordingPart: async () => {
        throw Object.assign(new Error('over quota'), {
          status: 429,
          code: 'storage_quota_exceeded',
        });
      },
    };
    const queue = new RecordingQueue(store, client, 4, server.transfer);
    await store.saveSession(
      session({ source: 'upload', state: 'stopped', file: new Blob([new Uint8Array(10)]) }),
    );
    await expect(queue.finish('r1')).rejects.toThrow('over quota');
    expect(server.sealed).toEqual([]);
  });

  it('knows the limit errors and the unbroken run of sent parts', () => {
    expect(isLimitError({ status: 413, code: 'recording_too_large' })).toBe(true);
    expect(isLimitError({ status: 429, code: 'rate_limited' })).toBe(false);
    const part = (index: number) => ({ index, bytes: 1, sha256: 'x' });
    expect(
      sentPrefix({ sent: [part(0), part(1), part(3)], seconds: { 0: 20, 1: 20, 3: 20 } }),
    ).toEqual({ parts: [part(0), part(1)], durationMs: 40_000 });
  });
});

describe('recording words and pieces', () => {
  it('picks MP4 before WebM', () => {
    expect(liveMediaType((t) => t === 'audio/webm;codecs=opus' || t === 'audio/mp4')).toBe(
      'audio/mp4',
    );
    expect(liveMediaType((t) => t.startsWith('audio/webm'))).toBe('audio/webm;codecs=opus');
    expect(liveMediaType(() => false)).toBeNull();
  });
  it('closes a part before it passes the size limit', () => {
    const chunks = [5, 5, 5].map((size) => ({ size }));
    expect(groupChunks(chunks, 10, true).map((g) => g.length)).toEqual([2, 1]);
    expect(groupChunks(chunks, 10, false).map((g) => g.length)).toEqual([2]);
  });
  it('slices files and guesses types from names', () => {
    expect(fileSlices(10, 4)).toEqual([
      { index: 0, start: 0, end: 4 },
      { index: 1, start: 4, end: 8 },
      { index: 2, start: 8, end: 10 },
    ]);
    expect(uploadMediaType({ type: '', name: 'Call.M4A' }, ['audio/x-m4a'])).toBe('audio/x-m4a');
    expect(uploadMediaType({ type: 'text/plain', name: 'notes.txt' }, ['audio/x-m4a'])).toBeNull();
  });
  it('says what a recording is doing in plain words', () => {
    const english = createUiI18n('en');
    const hebrew = createUiI18n('he');
    expect(english._(statusWords({ status: 'joined', transcript: 'pending', error: null }))).toBe(
      'Writing out the text',
    );
    expect(english._(statusWords({ status: 'sealed', transcript: 'pending', error: null }))).toBe(
      'Uploading',
    );
    expect(english._(statusWords({ status: 'done', transcript: 'ready', error: null }))).toBe(
      'Done',
    );
    expect(hebrew._(statusWords({ status: 'done', transcript: 'ready', error: null }))).toBe(
      'הושלמה',
    );
    expect(recordingsMark([{ status: 'done', transcript: 'ready', mine: true }])).toBeNull();
    expect(recordingsMark([{ status: 'joined', transcript: 'pending', mine: true }])).toBe('busy');
    expect(recordingsMark([{ status: 'failed', transcript: 'pending', mine: false }])).toBeNull();
    expect(clock(3_725_000)).toBe('1:02:05');
    expect(clock(65_000)).toBe('1:05');
    expect(speakerLabel('speaker_0')).toBe('Speaker 1');
  });

  it('explains known action failures and uncertain writes using the UI language', () => {
    const english = createUiI18n('en');
    const hebrew = createUiI18n('he');
    const changed = recordingActionMessage(
      new RetainerApiError(409, 'recording_not_open', 'raw detail'),
    );
    expect(english._(changed)).toBe(
      'The recording’s status changed. Check the available actions below.',
    );
    expect(hebrew._(changed)).toBe('מצב ההקלטה השתנה. אפשר לבדוק את הפעולות הזמינות שלהלן.');
    expect(hebrew._(recordingActionMessage(new Error('secret raw detail')))).toBe(
      'לא ניתן לאשר שההקלטה עודכנה. כדאי לבדוק את מצבה לפני ניסיון נוסף.',
    );
    for (const [name, englishText, hebrewText] of [
      [
        'UnsupportedRecordingBrowser',
        'This browser cannot record audio.',
        'הדפדפן הזה אינו תומך בהקלטת שמע.',
      ],
      [
        'RecordingInAnotherTab',
        'This recording is still going in another tab. Switch to that tab to finish it.',
        'ההקלטה עדיין מתבצעת בכרטיסייה אחרת. יש לעבור אליה כדי לסיים את ההקלטה.',
      ],
      [
        'DiscardStillPending',
        'The recording could not be discarded yet. Retainer keeps trying, and sends nothing more of it.',
        'ההקלטה טרם נמחקה. Retainer ממשיכה לנסות למחוק אותה, ולא שולחת חלקים נוספים ממנה.',
      ],
      [
        'AlreadyFinishedOnServer',
        'The recording was already finished on the server, so it was not discarded.',
        'ההקלטה כבר הסתיימה בשרת ולכן לא נמחקה.',
      ],
    ]) {
      const descriptor = recordingActionMessage(
        new RecordingLocalError(name as string, 'raw diagnostic'),
      );
      expect(english._(descriptor)).toBe(englishText);
      expect(hebrew._(descriptor)).toBe(hebrewText);
    }
  });

  it('reads outstanding pages until a failure, however old', async () => {
    const pages: Record<string, { recordings: { status: string }[]; nextBefore: string | null }> = {
      first: { recordings: [{ status: 'joined' }], nextBefore: 'b' },
      b: { recordings: [{ status: 'sealed' }, { status: 'failed' }], nextBefore: 'c' },
      c: { recordings: [{ status: 'joined' }], nextBefore: null },
    };
    const asked: (string | undefined)[] = [];
    const { recordings } = await outstandingRecordings(async (before) => {
      asked.push(before);
      return pages[before ?? 'first'] as (typeof pages)[string];
    });
    expect(asked).toEqual([undefined, 'b']);
    expect(recordings.map((r) => r.status)).toEqual(['joined', 'sealed', 'failed']);
  });
});
