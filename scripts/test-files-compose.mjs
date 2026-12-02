#!/usr/bin/env node
// Disposable Compose/real-Postgres/real-volume proof. Never prints credentials or edits other projects.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { RetainerClient } from '../packages/sdk/dist/index.js';

const exec = promisify(execFile),
  root = process.cwd(),
  project = `retainer-files-${randomUUID().slice(0, 8)}`,
  temporary = mkdtempSync(resolve(tmpdir(), 'retainer-files-compose-'));
const freePort = async () => {
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  assert(a && typeof a !== 'string');
  await new Promise((r) => server.close(r));
  return a.port;
};
const port = await freePort(),
  filePort = await freePort(),
  pgPort = await freePort(),
  origin = `http://127.0.0.1:${port}`;
const environment = {
  ...process.env,
  RETAINER_PUBLIC_ORIGIN: origin,
  RETAINER_FILE_PUBLIC_ORIGIN: `http://127.0.0.1:${filePort}`,
  RETAINER_FILE_SIGNING_KEY: randomBytes(32).toString('base64'),
};
const override = resolve(temporary, 'ports.yml');
writeFileSync(
  override,
  `services:\n  postgres:\n    ports: !override ["127.0.0.1:${pgPort}:5432"]\n  retainer:\n    image: retainer:files-review\n    ports: !override ["127.0.0.1:${port}:8787"]\n  file-bytes:\n    ports: !override ["127.0.0.1:${filePort}:8790"]\n`,
  { mode: 0o600 },
);
const base = [
  'compose',
  '-p',
  project,
  '-f',
  resolve(root, 'docker/compose.yml'),
  '-f',
  resolve(root, 'docker/compose.files.yml'),
  '-f',
  override,
];
const compose = async (...args) =>
  (
    await exec('docker', [...base, ...args], {
      cwd: root,
      env: environment,
      maxBuffer: 4 * 1024 * 1024,
    })
  ).stdout;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  await compose('up', '-d', '--no-build', '--wait', '--wait-timeout', '120');
  const credential = JSON.parse(
    await compose(
      'exec',
      '-T',
      'retainer',
      'retainer-ops',
      'key',
      'create',
      '--workspace',
      'default',
      '--name',
      'File fixture',
      '--actor',
      'user:file-fixture',
      '--scopes',
      'admin',
      '--json',
    ),
  );
  const sdk = new RetainerClient({ baseUrl: origin, apiKey: credential.key });
  const starter = await sdk.applyTemplate('starter');
  const applied =
    starter.status === 'proposed'
      ? await sdk.decideSchemaChange(starter.change.id, 'approve')
      : starter;
  assert.equal(applied.status, 'applied');
  // API startup has no healthcheck in the base file; retry reads while migrations/bootstrap finish.
  for (let n = 0; n < 100; n++) {
    try {
      await sdk.me();
      break;
    } catch {
      if (n === 99) throw new Error('API did not start');
      await delay(100);
    }
  }
  const bytes = Buffer.from('Compose private transcript fixture'),
    metadata = {
      name: 'transcript.txt',
      mediaType: 'text/plain',
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  const upload = async (receipt) => {
    const intent = await sdk.createFileIntent(metadata, receipt);
    assert.equal(
      (
        await fetch(intent.upload.url, {
          method: 'PUT',
          headers: intent.upload.headers,
          body: bytes,
        })
      ).status,
      201,
    );
    await sdk.finalizeFile(intent.id);
    return intent;
  };
  const psql = async (query) =>
    (
      await compose(
        'exec',
        '-T',
        'postgres',
        'psql',
        '-U',
        'retainer',
        '-d',
        'retainer',
        '-tAc',
        query,
      )
    ).trim();
  // A referenced file is authorized for download.
  const kept = await upload('compose-file-upload');
  await sdk.logEvent({
    type: 'conversation',
    channel: 'fixture',
    externalId: 'compose-files',
    title: 'File fixture',
    occurredAt: '2026-11-11T10:00:00Z',
    fields: { transcript: [kept.id] },
  });
  const transfer = await sdk.downloadFile(kept.id);
  assert.equal(await (await fetch(transfer.url)).text(), bytes.toString());
  // An upload nothing references expires, and the file worker deletes its bytes durably.
  const orphan = await upload('compose-file-orphan');
  assert.match(orphan.id, /^[0-9a-f-]{36}$/);
  await psql(`update files set expires_at = now() - interval '1 hour' where id = '${orphan.id}'`);
  let state = '';
  for (let n = 0; n < 120; n++) {
    state = await psql(
      `select f.state || ':' || coalesce(d.status, 'none') from files f
        left join file_deletions d on d.object_key = f.object_key and d.storage_id = f.storage_id
        where f.id = '${orphan.id}'`,
    );
    if (state === 'erased:succeeded') break;
    await delay(500);
  }
  assert.equal(state, 'erased:succeeded', 'the independent storage worker must confirm deletion');
  assert.equal(
    (
      await fetch(orphan.upload.url, {
        method: 'PUT',
        headers: orphan.upload.headers,
        body: bytes,
      })
    ).status,
    409,
    'a late signed upload must not recreate deleted bytes',
  );
  // The referenced file is untouched.
  assert.equal(await (await fetch((await sdk.downloadFile(kept.id)).url)).text(), bytes.toString());
  // Recording (recording spec §5): parts straight to the byte service, the
  // join by the storage worker, the event, and playback with byte ranges.
  await sdk.updateRecordingSettings({ enabled: true, eventType: 'conversation' });
  const started = await sdk.startRecording({
    clientRecordingId: randomUUID(),
    source: 'web',
    mediaType: 'audio/webm',
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    title: 'Compose recording',
  });
  const audio = [randomBytes(1000), randomBytes(700)];
  const parts = [];
  for (const [index, chunk] of audio.entries()) {
    const part = {
      index,
      bytes: chunk.length,
      sha256: createHash('sha256').update(chunk).digest('hex'),
    };
    const address = await sdk.recordingPart(started.recording.id, part);
    assert.equal(
      (await fetch(address.url, { method: 'PUT', headers: address.headers, body: chunk })).status,
      201,
    );
    parts.push(part);
  }
  await sdk.sealRecording(started.recording.id, { parts, durationMs: 2000 });
  let recording;
  for (let n = 0; n < 120; n++) {
    recording = await sdk.recording(started.recording.id);
    if (recording.status === 'done' || recording.status === 'failed') break;
    await delay(500);
  }
  assert.equal(recording?.status, 'done', 'the storage worker must join and log the recording');
  const playback = await sdk.recordingPlayback(started.recording.id);
  const ranged = await fetch(playback.url, { headers: { range: 'bytes=1000-1699' } });
  assert.equal(ranged.status, 206);
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), audio[1]);
  console.log(
    JSON.stringify({
      status: 'passed',
      database: 'real-postgres',
      storage: 'dedicated-service-and-volume',
      uploadFinalize: true,
      assertionReference: true,
      authorizedDownload: true,
      expiredUploadDeleted: true,
      lateUploadBlocked: true,
      recordingJoinedAndPlayed: true,
    }),
  );
} finally {
  await compose('down', '--volumes', '--remove-orphans', '--timeout', '30').catch(() => {});
  rmSync(temporary, { recursive: true, force: true });
}
