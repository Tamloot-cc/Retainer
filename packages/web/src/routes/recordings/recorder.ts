import type { RecordingElsewhere, RecordingView } from '@retainer/shared';
import { api } from '../../api/client.js';
import { baseMediaType, CHUNK_MS, liveMediaType } from './parts.js';
import { browserStore, type PartStore, RecordingQueue, type Session } from './queue.js';

/**
 * The microphone recorder and the upload queue for one workspace (recording
 * spec §12). It lives outside React, so closing the Record panel never stops
 * a recording. Every second of audio is saved to IndexedDB before anything
 * is sent; parts go out in the background and are tried again every few
 * seconds while they wait.
 */

export type LiveState =
  | { phase: 'idle' }
  | { phase: 'starting' }
  | { phase: 'recording'; id: string; startedAt: number; alsoRecording: RecordingElsewhere[] }
  | { phase: 'stopping'; id: string };

const RETRY_MS = 5000;

export class Recorder {
  private state: LiveState = { phase: 'idle' };
  private listeners = new Set<() => void>();
  private recorder: MediaRecorder | undefined;
  private stream: MediaStream | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  /** Parts sent or waiting for each session on this device, for the panel. */
  private waiting: Session[] = [];
  readonly store: PartStore;
  readonly queue: RecordingQueue;
  /** The last error a background send met; cleared when one succeeds. */
  error: string | null = null;

  constructor(
    readonly workspace: string,
    partBytes: number,
    store: PartStore = browserStore(),
  ) {
    this.store = store;
    // `api` changes when a workspace opens: read it at each call.
    this.queue = new RecordingQueue(
      store,
      {
        recordingPart: (id, part) => api.recordingPart(id, part),
        sealRecording: (id, input) => api.sealRecording(id, input),
      },
      partBytes,
    );
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  snapshot = () => this.state;
  sessions = () => this.waiting;
  private set(state: LiveState) {
    this.state = state;
    this.emit();
  }
  private emit() {
    for (const listener of this.listeners) listener();
  }

  /** Sessions saved on this device; one not being recorded here was interrupted. */
  async refresh() {
    const all = await this.store.sessions(this.workspace);
    const live =
      this.state.phase === 'recording' || this.state.phase === 'stopping' ? this.state.id : null;
    this.waiting = all.filter((s) => s.id !== live);
    this.emit();
  }

  /** Sends what waits, in the background; failures wait for the next pass. */
  private async sendWaiting() {
    const sessions = await this.store.sessions(this.workspace);
    for (const session of sessions) {
      try {
        if (session.source === 'web') await this.queue.pack(session.id);
        if (session.source === 'web' || session.state === 'stopped')
          await this.queue.upload(session.id);
        this.error = null;
      } catch (e) {
        this.error = (e as Error).message;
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
    try {
      const type = liveMediaType((t) => MediaRecorder.isTypeSupported(t));
      if (!type) throw new Error('This browser cannot record audio.');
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
      await this.store.saveSession({
        id,
        workspace: this.workspace,
        source: 'web',
        mediaType: baseMediaType(type),
        startedAt: new Date(startedAt).toISOString(),
        durationMs: 0,
        state: 'recording',
        nextIndex: 0,
        sent: [],
        ...(input.title ? { title: input.title } : {}),
      });
      const recorder = new MediaRecorder(this.stream, {
        mimeType: type,
        audioBitsPerSecond: 64_000,
      });
      let seq = 0;
      // Saved in order: each chunk waits for the one before it.
      let saving = Promise.resolve();
      recorder.ondataavailable = (event) => {
        if (!event.data.size) return;
        const at = Date.now();
        const mine = seq++;
        saving = saving.then(async () => {
          const data = await event.data.arrayBuffer();
          await this.store.addChunk({ recordingId: id, seq: mine, data, size: data.byteLength });
          await this.queue.update(id, { durationMs: at - startedAt });
        });
      };
      recorder.onstop = () => {
        void saving.then(() => this.finishLive(id, Date.now() - startedAt));
      };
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
    this.recorder.stop();
  }

  private async finishLive(id: string, durationMs: number) {
    this.release();
    await this.queue.update(id, { durationMs, state: 'stopped' });
    this.set({ phase: 'idle' });
    try {
      await this.queue.finish(id);
    } catch (e) {
      // It waits on this device; the panel offers Finish again.
      this.error = (e as Error).message;
    }
    await this.refresh();
  }

  private release() {
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = undefined;
    this.recorder = undefined;
  }

  /** Uploads an audio file through the same parts (§5.1). */
  async upload(file: File, mediaType: string) {
    const durationMs = await fileDuration(file);
    const started = await api.startRecording({
      clientRecordingId: crypto.randomUUID(),
      source: 'upload',
      mediaType,
      startedAt: new Date(file.lastModified || Date.now()).toISOString(),
      title: file.name.replace(/\.[^.]+$/, '') || file.name,
    });
    const id = started.recording.id;
    await this.store.saveSession({
      id,
      workspace: this.workspace,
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
      await this.queue.finish(id);
    } finally {
      await this.refresh();
    }
  }

  /** Finish for a recording interrupted on this device: send the rest, then seal. */
  async finishWaiting(id: string) {
    await this.queue.update(id, { state: 'stopped' });
    try {
      return await this.queue.finish(id);
    } finally {
      await this.refresh();
    }
  }

  /** Forgets a recording on this device and discards it on the server. */
  async discardWaiting(id: string): Promise<RecordingView | null> {
    const discarded = await api.discardRecording(id).catch(() => null);
    await this.store.removeSession(id);
    await this.refresh();
    return discarded;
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
/** One recorder a workspace, for the life of the page. */
export function recorderFor(workspace: string, partBytes: number) {
  let recorder = recorders.get(workspace);
  if (!recorder) {
    recorder = new Recorder(workspace, partBytes);
    recorders.set(workspace, recorder);
  }
  return recorder;
}
