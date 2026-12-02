import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Actor } from '@retainer/shared';
import { expect } from 'vitest';
import type { AppDeps } from '../../src/api/app.js';
import { createFileServer, LocalFileStorage } from '../../src/file-storage/local.js';
import type { RecordingOptions } from '../../src/recordings/service.js';
import { startTestApp } from './app.js';
import type { TestDatabase } from './db.js';

export const sha256 = (value: Buffer) => createHash('sha256').update(value).digest('hex');

/** A real local byte service on a temporary directory, closed by `close`. */
export async function startByteService() {
  const directory = await mkdtemp(join(tmpdir(), 'retainer-recordings-'));
  const key = randomBytes(32);
  const server = createFileServer({ directory, key });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('byte service has no address');
  const storage = new LocalFileStorage(`http://127.0.0.1:${address.port}`, key);
  return {
    storage,
    directory,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export const people = {
  admin: { actor: { type: 'user', id: 'dana', name: 'Dana' } as Actor, scopes: ['admin'] as const },
  editor: {
    actor: { type: 'user', id: 'eli', name: 'Eli' } as Actor,
    scopes: ['read', 'write'] as const,
  },
  viewer: { actor: { type: 'user', id: 'vera', name: 'Vera' } as Actor, scopes: ['read'] as const },
  agent: {
    actor: { type: 'agent', id: 'bot', name: 'Bot' } as Actor,
    scopes: ['read', 'write'] as const,
  },
};

export async function recordingApp(
  db: TestDatabase,
  storage: LocalFileStorage | undefined,
  options: Partial<RecordingOptions> = {},
  deps: Omit<AppDeps, 'sql'> = {},
) {
  const t = startTestApp(db, {
    ...(storage ? { fileStorage: storage } : {}),
    recordings: {
      maxBytes: 300 * 1024 * 1024,
      quotaBytes: 10 * 1024 * 1024 * 1024,
      transcription: false,
      provider: 'ElevenLabs',
      ...options,
    },
    ...deps,
  });
  async function workspace(enable = true) {
    const { workspace, keys } = await t.setupWorkspace(
      { name: `Recording ${randomUUID()}` },
      {
        admin: { actor: people.admin.actor, scopes: [...people.admin.scopes] },
        editor: { actor: people.editor.actor, scopes: [...people.editor.scopes] },
        viewer: { actor: people.viewer.actor, scopes: [...people.viewer.scopes] },
        agent: { actor: people.agent.actor, scopes: [...people.agent.scopes] },
      },
    );
    if (enable) {
      const on = await t.request('/v1/recordings/settings', {
        key: keys.admin,
        method: 'PUT',
        body: { enabled: true, eventType: 'conversation' },
      });
      expect(on.status, JSON.stringify(on.body)).toBe(200);
    }
    return { workspace, keys };
  }
  async function start(key: string, body: Record<string, unknown> = {}) {
    const response = await t.request('/v1/recordings', {
      key,
      body: {
        clientRecordingId: randomUUID(),
        source: 'web',
        mediaType: 'audio/webm;codecs=opus',
        startedAt: new Date(Date.now() - 60_000).toISOString(),
        ...body,
      },
    });
    return response;
  }
  /** Issues an address for one part and PUTs its bytes to storage. */
  async function sendPart(key: string, id: string, index: number, bytes: Buffer, upload = true) {
    const part = { index, bytes: bytes.length, sha256: sha256(bytes) };
    const issued = await t.request(`/v1/recordings/${id}/parts`, { key, body: part });
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    if (upload) {
      const put = await fetch(issued.body.url, {
        method: 'PUT',
        headers: issued.body.headers,
        body: bytes,
      });
      expect(put.status).toBe(201);
    }
    return part;
  }
  /** Starts a recording, sends its parts and seals it. */
  async function record(key: string, chunks: Buffer[], body: Record<string, unknown> = {}) {
    const started = await start(key, body);
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const id = started.body.recording.id as string;
    const parts = [];
    for (const [index, chunk] of chunks.entries())
      parts.push(await sendPart(key, id, index, chunk));
    const sealed = await t.request(`/v1/recordings/${id}/seal`, {
      key,
      body: { parts, durationMs: 16_000 },
    });
    expect(sealed.status, JSON.stringify(sealed.body)).toBe(200);
    return { id, parts, sealed: sealed.body };
  }
  return { ...t, workspace, start, sendPart, record };
}
