#!/usr/bin/env node
// Disposable Compose/real-Postgres/real-volume proof. Never prints credentials or edits other projects.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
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
  speechPort = await freePort(),
  origin = `http://127.0.0.1:${port}`;
const keypair = generateKeyPairSync('ed25519'),
  webhookSecret = randomBytes(24).toString('hex'),
  speechKey = `xi_${randomBytes(16).toString('hex')}`,
  modelKey = `fake_${randomBytes(16).toString('hex')}`;
const environment = {
  ...process.env,
  RETAINER_PUBLIC_ORIGIN: origin,
  RETAINER_FILE_PUBLIC_ORIGIN: `http://127.0.0.1:${filePort}`,
  RETAINER_FILE_SIGNING_KEY: randomBytes(32).toString('base64'),
  RETAINER_RECORDING_MAX_BYTES: String(1024 ** 3),
  // Transcription (recording spec §6) against a fake provider on this host.
  RETAINER_SPEECH_API_KEY: speechKey,
  RETAINER_MODEL_API_KEY: modelKey,
  RETAINER_MODEL_UPSTREAM_ORIGIN: `http://host.docker.internal:${speechPort}/`,
  RETAINER_SPEECH_WEBHOOK_SECRET: webhookSecret,
  RETAINER_SPEECH_WEBHOOK_ID: 'wh_compose',
  RETAINER_SPEECH_UPSTREAM_ORIGIN: `http://host.docker.internal:${speechPort}/`,
  RETAINER_EXTENSION_RUN_PUBLIC_KEY: JSON.stringify(keypair.publicKey.export({ format: 'jwk' })),
  RETAINER_EXTENSION_RUN_PRIVATE_KEY: JSON.stringify(keypair.privateKey.export({ format: 'jwk' })),
};

/**
 * A fake ElevenLabs: it takes a start, fetches the audio from the address it
 * was given (as the real one does), answers with an ID, sends the signed
 * delivery to Retainer's hook, serves the result and takes the delete.
 */
const speech = { started: [], fetched: [], deleted: [], deliveries: [] };
let notesCalls = 0;
const fakeSpeech = createHttpServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://fake');
    if (req.method === 'POST' && url.pathname === '/v1/messages') {
      assert.equal(req.headers['x-api-key'], modelKey);
      const message = await new Request('http://fake', {
        method: 'POST',
        body: req,
        duplex: 'half',
      }).json();
      const setup = message.max_tokens === 2048;
      const context = JSON.parse(message.messages[0].content);
      const answer = setup
        ? {
            notes: [
              {
                typeId: context.fields[0].typeId,
                field: 'create',
                reason: 'The event type has no notes field.',
              },
            ],
            person: {
              typeId: 'create',
              email: '',
              name: '',
              company: '',
              reason: 'Create a person type for guests.',
            },
          }
        : {
            notes: '## Recording check\nThe Compose recording was transcribed.',
            title: null,
            summary: 'The Compose recording was transcribed.',
            speakers: [],
            people: [],
            facts: [],
          };
      if (!setup) {
        notesCalls++;
        assert.match(context.transcript, /Hello Compose\./);
      }
      const events = [
        { type: 'message_start', message: { model: message.model, usage: { input_tokens: 20 } } },
        {
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: JSON.stringify(answer) },
        },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } },
        { type: 'message_stop' },
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
      return;
    }
    if (req.headers['xi-api-key'] !== speechKey) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/speech-to-text') {
      const form = await new Request('http://fake', {
        method: 'POST',
        headers: { 'content-type': req.headers['content-type'] ?? '' },
        body: req,
        duplex: 'half',
      }).formData();
      // Only the test's own file service, never a redirect, and a bounded read.
      const source = new URL(String(form.get('source_url')));
      assert.equal(source.origin, environment.RETAINER_FILE_PUBLIC_ORIGIN);
      assert.match(source.pathname, /^\/objects\/[a-f0-9]{64}$/);
      const audio = await fetch(source, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
      assert.equal(audio.status, 200, 'the provider must be able to fetch the audio address');
      const length = Number(audio.headers.get('content-length'));
      assert.ok(length > 0 && length < 1024 * 1024, 'the audio is the small test file');
      speech.fetched.push((await audio.arrayBuffer()).byteLength);
      const id = `tr_${randomUUID()}`;
      speech.started.push(id);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ transcription_id: id, request_id: `req_${id}` }));
      const body = JSON.stringify({
        data: { request_id: `req_${id}`, webhook_metadata: form.get('webhook_metadata') },
      });
      const at = Math.floor(Date.now() / 1000);
      const signature = createHmac('sha256', webhookSecret).update(`${at}.${body}`).digest('hex');
      setTimeout(() => {
        fetch(`${origin}/hooks/speech`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'elevenlabs-signature': `t=${at},v0=${signature}`,
          },
          body,
        }).then(
          (r) => speech.deliveries.push(r.status),
          () => speech.deliveries.push('failed'),
        );
      }, 300);
      return;
    }
    const match = url.pathname.match(/^\/v1\/speech-to-text\/transcripts\/(.+)$/);
    if (match && req.method === 'DELETE') {
      speech.deleted.push(decodeURIComponent(match[1]));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    if (match) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          words: [
            { text: 'Hello', start: 0.2, type: 'word', speaker_id: 'speaker_0' },
            { text: ' ', start: 0.6, type: 'spacing', speaker_id: 'speaker_0' },
            { text: 'Compose.', start: 0.7, type: 'word', speaker_id: 'speaker_0' },
          ],
          language_code: 'en',
          audio_duration_secs: 3,
        }),
      );
      return;
    }
    res.writeHead(404).end();
  } catch (error) {
    res.writeHead(500).end(String(error));
  }
});
// Reached from the containers through host.docker.internal.
await new Promise((r) => fakeSpeech.listen(speechPort, '0.0.0.0', r));
const override = resolve(temporary, 'ports.yml');
writeFileSync(
  override,
  `services:\n  postgres:\n    ports: !override ["127.0.0.1:${pgPort}:5432"]\n  retainer:\n    image: retainer:files-review\n    ports: !override ["127.0.0.1:${port}:8787"]\n    extra_hosts: ["host.docker.internal:host-gateway"]\n  file-bytes:\n    ports: !override ["127.0.0.1:${filePort}:8790"]\n`,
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
  const scratchBytes = Number(
    await compose(
      'exec',
      '-T',
      'file-maintenance',
      'node',
      '-e',
      "const { bsize, blocks } = require('node:fs').statfsSync('/tmp'); console.log(bsize * blocks)",
    ),
  );
  assert.ok(
    scratchBytes > Number(environment.RETAINER_RECORDING_MAX_BYTES),
    'recording scratch capacity must exceed the largest supported recording',
  );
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
  const plan = await sdk.recordingNotesPlan();
  assert.equal(plan.fields[0]?.reason, 'The event type has no notes field.');
  await sdk.updateRecordingSettings({
    enabled: true,
    notes: {
      enabled: true,
      fields: { [plan.fields[0].typeId]: plan.fields[0].field },
      person: null,
    },
  });
  const started = await sdk.startRecording({
    clientRecordingId: randomUUID(),
    source: 'web',
    mediaType: 'audio/webm',
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    title: 'Compose recording',
  });
  // A browser-style WebM (no length in its header), in two parts.
  const webm = readFileSync(resolve(root, 'packages/server/test/fixtures/audio/live.webm'));
  const half = Math.ceil(webm.length / 2);
  const audio = [webm.subarray(0, half), webm.subarray(half)];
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
  // Sealed as 20 s: the join measures the 3 s the audio holds.
  await sdk.sealRecording(started.recording.id, { parts, durationMs: 20_000 });
  let recording;
  for (let n = 0; n < 240; n++) {
    recording = await sdk.recording(started.recording.id);
    if (
      recording.status === 'failed' ||
      (recording.status === 'done' && recording.transcript !== 'pending')
    )
      break;
    await delay(500);
  }
  assert.equal(recording?.status, 'done', 'the storage worker must join and log the recording');
  assert.ok(
    recording.durationMs > 2900 && recording.durationMs < 3100,
    `the join must measure the audio, not keep the sealed length (${recording.durationMs})`,
  );
  // Transcribed through the API's speech route by the storage worker.
  assert.equal(recording.transcript, 'ready', 'the recording must be transcribed');
  assert.deepEqual(speech.deliveries, [200], 'the signed delivery must be accepted');
  assert.deepEqual(speech.fetched, [webm.length], 'the provider fetched the whole audio once');
  const transcript = await sdk.recordingTranscript(started.recording.id);
  assert.equal(transcript.turns[0]?.text, 'Hello Compose.');
  for (let n = 0; n < 60 && !speech.deleted.includes(speech.started[0]); n++) await delay(500);
  assert.ok(speech.deleted.includes(speech.started[0]), "the provider's copy must be deleted");
  let notes;
  for (let n = 0; n < 60; n++) {
    notes = await sdk.recordingNotes(started.recording.id);
    if (notes.status === 'ready' || notes.status === 'failed') break;
    await delay(500);
  }
  assert.equal(notes?.status, 'ready');
  assert.match(notes.text, /The Compose recording was transcribed/);
  assert.equal(notesCalls, 1, 'the recording is sent to the model once');
  const playback = await sdk.recordingPlayback(started.recording.id);
  const ranged = await fetch(playback.url, {
    headers: { range: `bytes=${half}-${webm.length - 1}` },
  });
  assert.equal(ranged.status, 206);
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), Buffer.from(audio[1]));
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
      recordingMeasured: true,
      recordingTranscribed: true,
      recordingNotes: true,
    }),
  );
} finally {
  fakeSpeech.close();
  await compose('down', '--volumes', '--remove-orphans', '--timeout', '30').catch(() => {});
  rmSync(temporary, { recursive: true, force: true });
}
