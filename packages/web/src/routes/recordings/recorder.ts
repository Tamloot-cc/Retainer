import type { RecordingConfig, RecordingElsewhere, RecordingView } from '@retainer/shared';
import { api } from '../../api/client.js';
import {
  browserLocks,
  captureLock,
  heldLocks,
  holdLock,
  type Locks,
  sendLock,
  withLock,
} from './locks.js';
import {
  baseMediaType,
  CHUNK_MS,
  liveMediaType,
  PART_SECONDS,
  RecordingLocalError,
} from './parts.js';
import {
  browserStore,
  isLimitError,
  type PartStore,
  RecordingQueue,
  type Session,
} from './queue.js';

/**
 * The microphone recorder and the upload queue for one member in one
 * workspace (recording spec §12). It lives outside React, so closing the
 * Record panel never stops a recording. Every second of audio is saved to
 * IndexedDB on its own, before and apart from anything sent; parts go out in
 * the background and are tried again every few seconds while they wait.
 * Web Locks keep two tabs from capturing, sending or finishing one recording.
 */

export type LiveState =
  | { phase: 'idle' }
  | { phase: 'starting' }
  | { phase: 'recording'; id: string; startedAt: number; alsoRecording: RecordingElsewhere[] }
  | { phase: 'stopping'; id: string };

export type RecorderLimits = RecordingConfig['limits'];

const RETRY_MS = 5000;

export type CaptureLimit = 'duration' | 'size' | 'parts';
export type RecorderNotice =
  | { kind: 'capture_limit'; limit: CaptureLimit; durationMs: number }
  | { kind: 'remote_limit'; code: 'recording_too_large' | 'storage_quota_exceeded' }
  | { kind: 'local_save_failed'; savedMs: number };
export type RecorderError = 'send_waiting' | 'save_local';

/** Why capture must stop now (§5.1), or null: checked after each saved second. */
export function captureLimit(
  progress: { elapsedMs: number; bytes: number; chunks: number },
  limits: RecorderLimits,
): CaptureLimit | null {
  if (progress.elapsedMs >= limits.durationMs - CHUNK_MS) return 'duration';
  if (progress.bytes >= limits.bytes - limits.partBytes) return 'size';
  if (Math.ceil(progress.chunks / PART_SECONDS) >= limits.parts - 1) return 'parts';
  return null;
}

/** Whether a discard the server answered with this error is settled (§4.1). */
function discardSettled(error: unknown): 'gone' | 'moved_on' | null {
  const status = (error as { status?: number })?.status;
  if (status === 404) return 'gone';
  if (status === 409) return 'moved_on';
  return null;
}

/** Whether the microphone is on, or is just being turned off. */
export type Capture = Extract<LiveState, { phase: 'recording' | 'stopping' }>;
export const isCapturing = (state: LiveState): state is Capture =>
  state.phase === 'recording' || state.phase === 'stopping';

export class Recorder {
  private state: LiveState = { phase: 'idle' };
  private listeners = new Set<() => void>();
  private recorder: MediaRecorder | undefined;
  private stream: MediaStream | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private releaseCapture: (() => void) | undefined;
  /** Sessions saved on this device that this tab may recover, for the panel. */
  private waiting: Session[] = [];
  /** A capture that ended is being sent and sealed. */
  private sealing = false;
  readonly store: PartStore;
  readonly queue: RecordingQueue;
  /** The last error a background step met; cleared when one succeeds. */
  error: RecorderError | null = null;
  /** Why the last recording stopped on its own, for the member. */
  notice: RecorderNotice | null = null;

  constructor(
    readonly workspace: string,
    /** `<actor type>:<actor id>`: whose recordings these are on a shared browser. */
    readonly owner: string,
    readonly limits: RecorderLimits,
    store: PartStore = browserStore(),
    private readonly locks: Locks | undefined = browserLocks(),
    private readonly client: Pick<typeof api, 'discardRecording'> = {
      discardRecording: (id) => api.discardRecording(id),
    },
  ) {
    this.store = store;
    // `api` changes when a workspace opens: read it at each call.
    this.queue = new RecordingQueue(
      store,
      {
        recordingPart: (id, part) => api.recordingPart(id, part),
        sealRecording: (id, input) => api.sealRecording(id, input),
      },
      limits.partBytes,
      undefined,
      limits.durationMs,
    );
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  snapshot = () => this.state;
  sessions = () => this.waiting;
  /** Between Stop and the server's answer: the recording is no longer live, nor listed yet. */
  finishing = () => this.sealing;
  /** The microphone while recording, for showing its level. */
  input = () => this.stream;
  /** Whether this tab is capturing now. */
  live = () => isCapturing(this.state);
  private liveId() {
    return isCapturing(this.state) ? this.state.id : null;
  }
  private set(state: LiveState) {
    this.state = state;
    this.emit();
  }
  private emit() {
    for (const listener of this.listeners) listener();
  }

  /**
   * Sessions saved on this device for this member. One captured here, or in
   * another tab that still holds its capture lock, is not offered.
   */
  async refresh() {
    const all = await this.store.sessions(this.workspace, this.owner);
    const held = await heldLocks(this.locks);
    const live = this.liveId();
    const waiting = all.filter((s) => s.id !== live && !held.has(captureLock(s.id)));
    // Still nothing: keep the same list, so an idle page does not render at each pass.
    if (waiting.length || this.waiting.length) this.waiting = waiting;
    this.emit();
  }

  /** Sends what waits, in the background; failures wait for the next pass. */
  private async sendWaiting() {
    const sessions = await this.store.sessions(this.workspace, this.owner);
    const held = await heldLocks(this.locks);
    const live = this.liveId();
    for (const session of sessions) {
      // Another tab is capturing it: that tab sends it.
      if (session.id !== live && held.has(captureLock(session.id))) continue;
      try {
        if (session.discard) {
          await this.settleDiscard(session.id).catch(() => {});
          continue;
        }
        await withLock(
          this.locks,
          sendLock(session.id),
          async () => {
            if (session.source === 'web') await this.queue.pack(session.id);
            if (session.source === 'web' || session.state === 'stopped')
              await this.queue.upload(session.id);
          },
          { ifAvailable: true },
        );
        this.error = null;
      } catch (e) {
        if (isLimitError(e) && session.id === live) {
          this.notice = { kind: 'remote_limit', code: e.code };
          this.stop();
          continue;
        }
        this.error = 'send_waiting';
      }
    }
    await this.refresh();
  }
  /** Starts the background sends; returns how to stop them. */
  run() {
    void this.sendWaiting();
    this.timer = setInterval(() => void this.sendWaiting(), RETRY_MS);
    return () => clearInterval(this.timer);
  }

  async start(input: { title?: string; calendarEntry?: string }) {
    if (this.state.phase !== 'idle') return;
    this.set({ phase: 'starting' });
    this.notice = null;
    try {
      const type =
        typeof MediaRecorder === 'undefined'
          ? null
          : liveMediaType((t) => MediaRecorder.isTypeSupported(t));
      if (!type || !navigator.mediaDevices?.getUserMedia)
        throw new RecordingLocalError(
          'UnsupportedRecordingBrowser',
          'This browser cannot record audio.',
        );
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const startedAt = Date.now();
      const started = await api.startRecording({
        clientRecordingId: crypto.randomUUID(),
        source: 'web',
        mediaType: baseMediaType(type),
        startedAt: new Date(startedAt).toISOString(),
        ...(input.title ? { title: input.title } : {}),
        ...(input.calendarEntry ? { calendarEntry: input.calendarEntry } : {}),
      });
      const id = started.recording.id;
      this.releaseCapture = await holdLock(this.locks, captureLock(id));
      const base: Session = {
        id,
        workspace: this.workspace,
        owner: this.owner,
        source: 'web',
        mediaType: baseMediaType(type),
        startedAt: new Date(startedAt).toISOString(),
        durationMs: 0,
        state: 'recording',
        nextIndex: 0,
        sent: [],
        ...(input.title ? { title: input.title } : {}),
      };
      await this.store.saveSession(base);
      const recorder = new MediaRecorder(this.stream, {
        mimeType: type,
        audioBitsPerSecond: 64_000,
      });
      let seq = 0;
      let bytes = 0;
      let savedMs = 0;
      // Each second is saved in its own short step, never behind a send.
      const pending = new Set<Promise<void>>();
      // A save that fails, even after Stop, keeps the recording on this
      // device unsealed: the member is told, and chooses Finish or Discard.
      let saveFailed = false;
      const fail = () => {
        if (saveFailed) return;
        saveFailed = true;
        this.notice = { kind: 'local_save_failed', savedMs };
        this.stop();
      };
      recorder.ondataavailable = (event) => {
        if (!event.data.size) return;
        const elapsedMs = Date.now() - startedAt;
        const mine = seq++;
        const step = (async () => {
          const data = await event.data.arrayBuffer();
          await this.store.addChunk({ recordingId: id, seq: mine, data, size: data.byteLength });
          bytes += data.byteLength;
          savedMs = Math.max(savedMs, elapsedMs);
          await this.store.saveSession({ ...base, durationMs: elapsedMs });
          const limit = captureLimit({ elapsedMs, bytes, chunks: seq }, this.limits);
          if (limit && this.state.phase === 'recording') {
            this.notice = { kind: 'capture_limit', limit, durationMs: this.limits.durationMs };
            this.stop();
          }
        })().catch(fail);
        pending.add(step);
        void step.finally(() => pending.delete(step));
      };
      recorder.onstop = () => {
        const durationMs = Math.min(Date.now() - startedAt, this.limits.durationMs);
        void Promise.allSettled([...pending]).then(() =>
          this.finishLive(id, durationMs, { seal: !saveFailed }),
        );
      };
      recorder.onerror = fail;
      this.recorder = recorder;
      recorder.start(CHUNK_MS);
      this.set({ phase: 'recording', id, startedAt, alsoRecording: started.alsoRecording });
    } catch (e) {
      this.release();
      this.set({ phase: 'idle' });
      throw e;
    }
  }

  stop() {
    if (this.state.phase !== 'recording' || !this.recorder) return;
    this.set({ phase: 'stopping', id: this.state.id });
    if (this.recorder.state === 'inactive') {
      // Already stopped by the browser: its stop handler has run or will run.
      this.release();
      return;
    }
    this.recorder.stop();
  }

  /** Runs once capture ends, however it ends: frees the microphone, then seals. */
  private async finishLive(id: string, durationMs: number, { seal }: { seal: boolean }) {
    this.release();
    try {
      await this.queue.update(id, { durationMs, state: 'stopped' });
    } catch {
      this.error = 'save_local';
    } finally {
      this.releaseCapture?.();
      this.releaseCapture = undefined;
      this.sealing = seal;
      this.set({ phase: 'idle' });
    }
    if (!seal) return this.refresh();
    try {
      await withLock(this.locks, sendLock(id), () => this.queue.finish(id));
    } catch {
      // It waits on this device; the page offers Finish again.
      this.error = 'send_waiting';
    } finally {
      this.sealing = false;
    }
    await this.refresh();
  }

  private release() {
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = undefined;
    this.recorder = undefined;
  }

  /** Uploads an audio file through the same parts (§5.1). */
  async upload(file: File, mediaType: string, input: { calendarEntry?: string } = {}) {
    const durationMs = await fileDuration(file);
    const started = await api.startRecording({
      clientRecordingId: crypto.randomUUID(),
      source: 'upload',
      mediaType,
      startedAt: new Date(file.lastModified || Date.now()).toISOString(),
      title: file.name.replace(/\.[^.]+$/, '') || file.name,
      ...(input.calendarEntry ? { calendarEntry: input.calendarEntry } : {}),
    });
    const id = started.recording.id;
    await this.store.saveSession({
      id,
      workspace: this.workspace,
      owner: this.owner,
      source: 'upload',
      mediaType,
      startedAt: new Date().toISOString(),
      durationMs,
      state: 'stopped',
      nextIndex: 0,
      sent: [],
      file,
    });
    await this.refresh();
    try {
      await withLock(this.locks, sendLock(id), () => this.queue.finish(id));
    } finally {
      await this.refresh();
    }
  }

  /** Finish for a recording interrupted on this device: send the rest, then seal. */
  async finishWaiting(id: string) {
    try {
      const done = await withLock(
        this.locks,
        captureLock(id),
        () =>
          withLock(this.locks, sendLock(id), async () => {
            await this.queue.update(id, { state: 'stopped' });
            return this.queue.finish(id);
          }),
        { ifAvailable: true },
      );
      if (!done.held)
        throw new RecordingLocalError(
          'RecordingInAnotherTab',
          'This recording is still going in another tab.',
        );
      return done.value.held ? done.value.value : undefined;
    } finally {
      await this.refresh();
    }
  }

  /**
   * Discards a recording on the server, then forgets it here. The local copy
   * is kept, and nothing more sent, until the server confirms (§4.1): a
   * recording left open on the server would be sealed and shared later.
   */
  async discardWaiting(id: string): Promise<RecordingView | null> {
    const session = await this.store.session(id);
    if (session) await this.store.saveSession({ ...session, discard: true });
    try {
      return await this.settleDiscard(id);
    } finally {
      await this.refresh();
    }
  }

  private async settleDiscard(id: string): Promise<RecordingView | null> {
    try {
      const discarded = await this.client.discardRecording(id);
      await this.store.removeSession(id);
      return discarded;
    } catch (e) {
      const settled = discardSettled(e);
      if (!settled)
        throw new RecordingLocalError(
          'DiscardStillPending',
          `It could not be discarded yet (${(e as Error).message}). Retainer keeps trying, and sends nothing more of it.`,
        );
      await this.store.removeSession(id);
      if (settled === 'moved_on')
        throw new RecordingLocalError(
          'AlreadyFinishedOnServer',
          'It was already finished on the server, so it was not discarded.',
        );
      return null;
    }
  }
}

/** The length of an audio file, read by the browser; 0 when it cannot tell. */
function fileDuration(file: Blob): Promise<number> {
  return new Promise((resolve) => {
    const audio = document.createElement('audio');
    const url = URL.createObjectURL(file);
    const done = (ms: number) => {
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(ms) ? Math.round(ms) : 0);
    };
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => done(audio.duration * 1000);
    audio.onerror = () => done(0);
    setTimeout(() => done(0), 5000);
    audio.src = url;
  });
}

const recorders = new Map<string, Recorder>();
const recorderKey = (workspace: string, owner: string) => `${workspace}\n${owner}`;
/** One recorder per member and workspace, for the life of the page. */
export function recorderFor(workspace: string, owner: string, limits: RecorderLimits) {
  const key = recorderKey(workspace, owner);
  let recorder = recorders.get(key);
  if (!recorder) {
    recorder = new Recorder(workspace, owner, limits);
    recorders.set(key, recorder);
  }
  return recorder;
}
/** The recorder already made for this member and workspace, if any. */
export const existingRecorder = (workspace: string, owner: string) =>
  recorders.get(recorderKey(workspace, owner));
