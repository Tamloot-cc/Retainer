import type {
  RecordingPartInput,
  RecordingPartTransfer,
  RecordingView,
  SealRecordingInput,
} from '@retainer/shared';
import { CHUNK_MS, fileSlices, groupChunks, sha256Hex } from './parts.js';

/**
 * Parts wait in the browser until they are sent (recording spec §12), so a
 * closed tab loses nothing that was recorded. A live recording saves each
 * second of audio as a chunk at once; chunks are grouped into parts, and
 * parts are sent one at a time. An uploaded file is kept whole and sliced
 * when sent. The session remembers which parts were sent, for the seal.
 */

export type Session = {
  /** The recording's ID on the server. */
  id: string;
  workspace: string;
  /** Who recorded it (`<actor type>:<actor id>`): another member on this browser never sees it. */
  owner: string;
  source: 'web' | 'upload';
  mediaType: string;
  startedAt: string;
  durationMs: number;
  /** `recording` while this tab's recorder runs; `stopped` once the audio is all saved. */
  state: 'recording' | 'stopped';
  /** The next part's index. */
  nextIndex: number;
  sent: RecordingPartInput[];
  /** The file an upload slices. */
  file?: Blob;
  title?: string;
  /** Seconds of audio in each part of a live recording, by index. */
  seconds?: Record<number, number>;
  /** Discard was asked for and the server has not confirmed it: nothing more is sent. */
  discard?: true;
  /** The server took no more of this live recording (§5.1 limits, §13 quota): why. */
  limited?: string;
};

/**
 * Two writers change a session: the recorder saving each second, and the
 * queue between network calls, each from its own copy. Merging keeps
 * either from undoing the other: the length only grows, a stopped or
 * discarded recording stays so, and part records are combined.
 */
export function mergeSession(stored: Session | undefined, next: Session): Session {
  if (!stored) return next;
  const sent = new Map(stored.sent.map((p) => [p.index, p]));
  for (const p of next.sent) sent.set(p.index, p);
  return {
    ...stored,
    ...next,
    durationMs: Math.max(stored.durationMs, next.durationMs),
    state: stored.state === 'stopped' ? 'stopped' : next.state,
    nextIndex: Math.max(stored.nextIndex, next.nextIndex),
    sent: [...sent.values()],
    seconds: { ...stored.seconds, ...next.seconds },
    ...(stored.discard || next.discard ? { discard: true as const } : {}),
    ...(stored.limited || next.limited ? { limited: stored.limited ?? next.limited } : {}),
  };
}

/** A per-recording limit or the workspace quota: more audio will never be taken (§5.1, §13). */
export function isLimitError(
  error: unknown,
): error is Error & { status: number; code: 'recording_too_large' | 'storage_quota_exceeded' } {
  const e = error as { status?: unknown; code?: unknown };
  return (
    (e?.status === 413 && e.code === 'recording_too_large') ||
    (e?.status === 429 && e.code === 'storage_quota_exceeded')
  );
}

/** The parts sent without a gap from index 0: what a stopped live recording can seal (§5.3). */
export function sentPrefix(session: Pick<Session, 'sent' | 'seconds'>) {
  const byIndex = new Map(session.sent.map((p) => [p.index, p]));
  const parts = [];
  for (let i = 0; byIndex.has(i); i++) parts.push(byIndex.get(i) as RecordingPartInput);
  const seconds = parts.reduce((sum, p) => sum + (session.seconds?.[p.index] ?? 0), 0);
  return { parts, durationMs: seconds * CHUNK_MS };
}
export type Chunk = { recordingId: string; seq: number; data: ArrayBuffer; size: number };
export type Part = { recordingId: string; index: number; data: ArrayBuffer } & RecordingPartInput;

/** Where sessions, chunks and parts wait. IndexedDB in the browser; memory in tests. */
export interface PartStore {
  /** Stores a session, merged with the stored one (`mergeSession`), in one step. */
  saveSession(session: Session): Promise<void>;
  session(id: string): Promise<Session | undefined>;
  /** One member's sessions in one workspace. */
  sessions(workspace: string, owner: string): Promise<Session[]>;
  /** Removes a session with its chunks and parts. */
  removeSession(id: string): Promise<void>;
  addChunk(chunk: Chunk): Promise<void>;
  chunks(recordingId: string): Promise<Chunk[]>;
  /** Stores a part and drops the chunks it was made of, in one step. */
  commitPart(part: Part, chunks: number[], session: Session): Promise<void>;
  parts(recordingId: string): Promise<Part[]>;
  /** Drops a sent part and records it on the session, in one step. */
  markSent(recordingId: string, index: number, session: Session): Promise<void>;
}

/** The calls the queue makes to Retainer. */
export type RecordingClient = {
  recordingPart(id: string, part: RecordingPartInput): Promise<RecordingPartTransfer>;
  sealRecording(id: string, input: SealRecordingInput): Promise<RecordingView>;
};

export class RecordingQueue {
  private readonly running = new Map<string, Promise<unknown>>();
  constructor(
    private readonly store: PartStore,
    private readonly client: RecordingClient,
    private readonly partBytes: number,
    private readonly transfer: typeof fetch = (...args) => fetch(...args),
    /** The longest recording the server takes (§5.1): a seal never claims more. */
    private readonly maxDurationMs = Number.POSITIVE_INFINITY,
  ) {}

  /** Runs one recording's steps one after another, so two never send the same part. */
  private serial<T>(id: string, step: () => Promise<T>): Promise<T> {
    const previous = this.running.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(step);
    this.running.set(id, next);
    return next;
  }

  /** Changes a session in turn with the other steps, so none overwrites another's change. */
  update(id: string, patch: Partial<Pick<Session, 'durationMs' | 'state'>>) {
    return this.serial(id, async () => {
      const session = await this.store.session(id);
      if (session) await this.store.saveSession({ ...session, ...patch });
    });
  }

  /** Groups saved chunks into parts; with `final`, the last short group too. */
  pack(id: string, final = false) {
    return this.serial(id, async () => {
      const session = await this.store.session(id);
      if (session?.source !== 'web') return;
      const chunks = (await this.store.chunks(id)).sort((a, b) => a.seq - b.seq);
      for (const group of groupChunks(chunks, this.partBytes, final)) {
        const data = await new Blob(group.map((c) => c.data)).arrayBuffer();
        const part: Part = {
          recordingId: id,
          index: session.nextIndex,
          data,
          bytes: data.byteLength,
          sha256: await sha256Hex(data),
        };
        session.seconds = { ...session.seconds, [part.index]: group.length };
        session.nextIndex++;
        await this.store.commitPart(
          part,
          group.map((c) => c.seq),
          session,
        );
      }
    });
  }

  /** Sends every waiting part; stops at the first failure, to try again later. */
  upload(id: string) {
    return this.serial(id, async () => {
      const session = await this.store.session(id);
      if (!session || session.discard || session.limited) return;
      if (session.source === 'upload') {
        if (!session.file) throw new Error('the file to upload is no longer available');
        const sent = new Set(session.sent.map((p) => p.index));
        for (const slice of fileSlices(session.file.size, this.partBytes)) {
          if (sent.has(slice.index)) continue;
          const data = await session.file.slice(slice.start, slice.end).arrayBuffer();
          const part = {
            index: slice.index,
            bytes: data.byteLength,
            sha256: await sha256Hex(data),
          };
          await this.send(id, part, data);
          session.sent.push(part);
          await this.store.saveSession(session);
        }
        return;
      }
      const parts = (await this.store.parts(id)).sort((a, b) => a.index - b.index);
      for (const part of parts) {
        const input = { index: part.index, bytes: part.bytes, sha256: part.sha256 };
        try {
          await this.send(id, input, part.data);
        } catch (e) {
          // No more of this recording will be taken: keep what was sent (§5.1).
          if (isLimitError(e)) await this.store.saveSession({ ...session, limited: e.code });
          throw e;
        }
        session.sent = [...session.sent.filter((p) => p.index !== part.index), input];
        await this.store.markSent(id, part.index, session);
      }
    });
  }

  private async send(id: string, part: RecordingPartInput, data: ArrayBuffer) {
    const address = await this.client.recordingPart(id, part);
    const response = await this.transfer(address.url, {
      method: 'PUT',
      headers: address.headers,
      body: data,
    });
    // An address never overwrites: a part already stored answers a conflict.
    if (!response.ok && response.status !== 409 && response.status !== 412)
      throw new Error(`the audio could not be sent (${response.status})`);
  }

  /**
   * Sends what is left and seals with every part (§5.1); the session is then
   * removed. A live recording the server took no more of seals the parts it
   * took, with their length.
   */
  async finish(id: string) {
    await this.pack(id, true);
    try {
      await this.upload(id);
    } catch (e) {
      if (!isLimitError(e) || (await this.store.session(id))?.source !== 'web') throw e;
    }
    return this.serial(id, async () => {
      const session = await this.store.session(id);
      if (!session) throw new Error('this recording is no longer on this device');
      if (session.discard) throw new Error('this recording is being discarded');
      let parts: RecordingPartInput[];
      let durationMs = session.durationMs;
      if (session.limited && session.source === 'web') {
        const prefix = sentPrefix(session);
        parts = prefix.parts;
        durationMs = Math.min(durationMs, prefix.durationMs || durationMs);
      } else {
        if ((await this.store.parts(id)).length || (await this.store.chunks(id)).length)
          throw new Error('some audio has not been sent yet');
        parts = [...session.sent].sort((a, b) => a.index - b.index);
      }
      if (!parts.length) throw new Error('nothing was recorded');
      const sealed = await this.client.sealRecording(id, {
        parts,
        durationMs: Math.round(Math.min(durationMs, this.maxDurationMs)),
      });
      await this.store.removeSession(id);
      return sealed;
    });
  }
}

/** The store for tests, and for a browser without IndexedDB. */
export class MemoryStore implements PartStore {
  private readonly sessionsById = new Map<string, Session>();
  private readonly chunkList: Chunk[] = [];
  private readonly partList: Part[] = [];
  /** A copy, as IndexedDB would give back; the file is shared, like a stored Blob. */
  private copy(session: Session): Session {
    return { ...session, sent: session.sent.map((p) => ({ ...p })) };
  }
  async saveSession(session: Session) {
    this.sessionsById.set(
      session.id,
      this.copy(mergeSession(this.sessionsById.get(session.id), session)),
    );
  }
  async session(id: string) {
    const found = this.sessionsById.get(id);
    return found ? this.copy(found) : undefined;
  }
  async sessions(workspace: string, owner: string) {
    return [...this.sessionsById.values()]
      .filter((s) => s.workspace === workspace && s.owner === owner)
      .map((s) => this.copy(s));
  }
  async removeSession(id: string) {
    this.sessionsById.delete(id);
    this.remove(this.chunkList, (c) => c.recordingId === id);
    this.remove(this.partList, (p) => p.recordingId === id);
  }
  async addChunk(chunk: Chunk) {
    this.chunkList.push(chunk);
  }
  async chunks(id: string) {
    return this.chunkList.filter((c) => c.recordingId === id);
  }
  async commitPart(part: Part, seqs: number[], session: Session) {
    this.partList.push(part);
    this.remove(this.chunkList, (c) => c.recordingId === part.recordingId && seqs.includes(c.seq));
    await this.saveSession(session);
  }
  async parts(id: string) {
    return this.partList.filter((p) => p.recordingId === id);
  }
  async markSent(id: string, index: number, session: Session) {
    this.remove(this.partList, (p) => p.recordingId === id && p.index === index);
    await this.saveSession(session);
  }
  private remove<T>(list: T[], match: (item: T) => boolean) {
    for (let i = list.length - 1; i >= 0; i--) if (match(list[i] as T)) list.splice(i, 1);
  }
}

const DB = 'retainer-recordings';
function request<T>(req: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function done(tx: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Sessions, chunks and parts in IndexedDB, which outlives the tab. */
export class IndexedDbStore implements PartStore {
  private db: Promise<IDBDatabase> | undefined;
  private open() {
    this.db ??= new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('sessions', { keyPath: 'id' }).createIndex('workspace', 'workspace');
        db.createObjectStore('chunks', { keyPath: ['recordingId', 'seq'] });
        db.createObjectStore('parts', { keyPath: ['recordingId', 'index'] });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this.db;
  }
  private async tx(stores: string[], mode: IDBTransactionMode) {
    return (await this.open()).transaction(stores, mode);
  }
  private range(id: string) {
    return IDBKeyRange.bound([id, -Infinity], [id, Infinity]);
  }
  /** Reads the stored session and writes the merge, in the caller's transaction. */
  private putMerged(tx: IDBTransaction, session: Session) {
    const store = tx.objectStore('sessions');
    const read = store.get(session.id);
    read.onsuccess = () => store.put(mergeSession(read.result as Session | undefined, session));
  }
  async saveSession(session: Session) {
    const tx = await this.tx(['sessions'], 'readwrite');
    this.putMerged(tx, session);
    await done(tx);
  }
  async session(id: string) {
    const tx = await this.tx(['sessions'], 'readonly');
    return request<Session | undefined>(tx.objectStore('sessions').get(id));
  }
  async sessions(workspace: string, owner: string) {
    const tx = await this.tx(['sessions'], 'readonly');
    const all = await request<Session[]>(
      tx.objectStore('sessions').index('workspace').getAll(workspace),
    );
    return all.filter((s) => s.owner === owner);
  }
  async removeSession(id: string) {
    const tx = await this.tx(['sessions', 'chunks', 'parts'], 'readwrite');
    tx.objectStore('sessions').delete(id);
    tx.objectStore('chunks').delete(this.range(id));
    tx.objectStore('parts').delete(this.range(id));
    await done(tx);
  }
  async addChunk(chunk: Chunk) {
    const tx = await this.tx(['chunks'], 'readwrite');
    tx.objectStore('chunks').put(chunk);
    await done(tx);
  }
  async chunks(id: string) {
    const tx = await this.tx(['chunks'], 'readonly');
    return request<Chunk[]>(tx.objectStore('chunks').getAll(this.range(id)));
  }
  async commitPart(part: Part, seqs: number[], session: Session) {
    const tx = await this.tx(['sessions', 'chunks', 'parts'], 'readwrite');
    tx.objectStore('parts').put(part);
    for (const seq of seqs) tx.objectStore('chunks').delete([part.recordingId, seq]);
    this.putMerged(tx, session);
    await done(tx);
  }
  async parts(id: string) {
    const tx = await this.tx(['parts'], 'readonly');
    return request<Part[]>(tx.objectStore('parts').getAll(this.range(id)));
  }
  async markSent(id: string, index: number, session: Session) {
    const tx = await this.tx(['sessions', 'parts'], 'readwrite');
    tx.objectStore('parts').delete([id, index]);
    this.putMerged(tx, session);
    await done(tx);
  }
}

export const browserStore = (): PartStore =>
  typeof indexedDB === 'undefined' ? new MemoryStore() : new IndexedDbStore();
