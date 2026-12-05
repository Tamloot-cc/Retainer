import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FileStorage } from '../../src/file-storage/contract.js';
import { transcriptBody } from '../../src/recordings/log.js';
import { OVERDUE_WARNING_SECONDS, RecordingMaintenance } from '../../src/worker/recordings.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { startAccountsApp } from '../helpers/accounts.js';
import { useTestDatabase } from '../helpers/db.js';
import { recordingApp, startByteService } from '../helpers/recordings.js';

const db = useTestDatabase();
let bytes: Awaited<ReturnType<typeof startByteService>>;
let t: Awaited<ReturnType<typeof recordingApp>>;
let worker: RecordingMaintenance;
beforeAll(async () => {
  bytes = await startByteService();
  t = await recordingApp(db, bytes.storage);
  worker = new RecordingMaintenance(
    t.sql,
    db.connect({ role: 'retainer_executor' }),
    bytes.storage,
  );
});
afterAll(() => bytes.close());

const chunks = () => [randomBytes(40), randomBytes(30), randomBytes(20)];
const read = async (key: string, id: string) =>
  (await t.request(`/v1/recordings/${id}`, { key })).body;
/** Runs passes until the recording stops moving. */
async function settle(times = 4) {
  for (let i = 0; i < times; i++) await worker.tick();
}

describe('join and log (§5.2, §7)', () => {
  it('joins the parts, erases them, and logs one event that plays', async () => {
    const { keys } = await t.workspace();
    const audio = chunks();
    const { id } = await t.record(keys.editor, audio, { title: 'Pilot review' });
    // One pass joins, finds no speech key, and logs.
    await worker.tick();
    const recording = await read(keys.editor, id);
    expect(recording).toMatchObject({
      status: 'done',
      transcript: 'off',
      audio: { bytes: 90, erased: false },
    });
    const [parts] =
      await db.owner`select count(*)::int as n from recording_parts where recording_id=${id}`;
    expect(parts?.n).toBe(0);
    const event = await t.request(`/v1/events/${recording.eventId}`, { key: keys.viewer });
    expect(event.status).toBe(200);
    expect(event.body.event).toMatchObject({
      channel: 'recording',
      externalId: id,
      title: 'Pilot review',
      recording: { id, durationMs: 16000, transcript: 'off', partial: false, audio: true },
    });
    const [row] = await db.owner`select title_fallback, recorded_by from recordings where id=${id}`;
    expect(row).toEqual({ title_fallback: false, recorded_by: null });
    expect(event.body.event.content).toBeUndefined();
    // After the event, whoever sees it can play the audio (§10.1).
    const playback = await t.request(`/v1/recordings/${id}/playback`, {
      key: keys.viewer,
      method: 'POST',
    });
    expect(playback.body).toMatchObject({ mediaType: 'audio/webm', durationMs: 16000 });
    const played = Buffer.from(await (await fetch(playback.body.url)).arrayBuffer());
    expect(played).toEqual(Buffer.concat(audio));
  });

  it('waits for a listed part that has not arrived, then fails with missing_parts; Try again recovers', async () => {
    const { keys } = await t.workspace();
    const started = await t.start(keys.editor);
    const id = started.body.recording.id;
    const audio = chunks();
    const p0 = await t.sendPart(keys.editor, id, 0, audio[0] as Buffer);
    const issued = await t.request(`/v1/recordings/${id}/parts`, {
      key: keys.editor,
      body: {
        index: 1,
        bytes: 30,
        sha256: (await import('../helpers/recordings.js')).sha256(audio[1] as Buffer),
      },
    });
    const p1 = {
      index: 1,
      bytes: 30,
      sha256: (await import('../helpers/recordings.js')).sha256(audio[1] as Buffer),
    };
    await t.request(`/v1/recordings/${id}/seal`, {
      key: keys.editor,
      body: { parts: [p0, p1], durationMs: 5 },
    });
    await worker.tick();
    expect((await read(keys.editor, id)).status).toBe('sealed');
    await db.owner`update recordings set sealed_at=now()-interval '11 minutes',due_at=now() where id=${id}`;
    await worker.tick();
    expect(await read(keys.editor, id)).toMatchObject({
      status: 'failed',
      error: 'missing_parts',
      actions: { retry: true, addWithoutText: false, discard: true },
    });
    // The client still sends it; Try again joins.
    await fetch(issued.body.url, { method: 'PUT', headers: issued.body.headers, body: audio[1] });
    const retried = await t.request(`/v1/recordings/${id}/retry`, {
      key: keys.editor,
      method: 'POST',
    });
    expect(retried.body.status).toBe('sealed');
    await settle();
    expect((await read(keys.editor, id)).status).toBe('done');
  });

  it('seals a silent live recording with the unbroken run of stored parts (§5.3)', async () => {
    const { keys } = await t.workspace();
    const started = await t.start(keys.editor);
    const id = started.body.recording.id;
    const audio = [randomBytes(10), randomBytes(11), randomBytes(12), randomBytes(13)];
    await t.sendPart(keys.editor, id, 0, audio[0] as Buffer);
    await t.sendPart(keys.editor, id, 1, audio[1] as Buffer);
    await t.sendPart(keys.editor, id, 2, audio[2] as Buffer, false);
    await t.sendPart(keys.editor, id, 3, audio[3] as Buffer);
    await worker.tick();
    expect((await read(keys.editor, id)).status).toBe('open');
    await db.owner`update recordings set activity_at=now()-interval '25 hours',due_at=now() where id=${id}`;
    await settle();
    const recording = await read(keys.editor, id);
    expect(recording).toMatchObject({ status: 'done', partial: true, audio: { bytes: 21 } });
  });

  it('discards a silent upload, and a server seal with nothing stored', async () => {
    const { keys } = await t.workspace();
    const upload = await t.start(keys.editor, { source: 'upload', mediaType: 'audio/x-m4a' });
    await t.sendPart(keys.editor, upload.body.recording.id, 0, randomBytes(10));
    const empty = await t.start(keys.editor);
    await t.sendPart(keys.editor, empty.body.recording.id, 0, randomBytes(10), false);
    await db.owner`update recordings set activity_at=now()-interval '25 hours',due_at=now()
      where id in (${upload.body.recording.id},${empty.body.recording.id})`;
    await settle();
    expect((await read(keys.editor, upload.body.recording.id)).status).toBe('discarded');
    expect((await read(keys.editor, empty.body.recording.id)).status).toBe('discarded');
  });

  it('erases the joined audio when a discard wins the race against the join', async () => {
    const { keys } = await t.workspace();
    const { id } = await t.record(keys.editor, chunks());
    let target = '';
    const slow: FileStorage = Object.assign(Object.create(bytes.storage), {
      join: async (...args: Parameters<FileStorage['join']>) => {
        target = args[1];
        const result = await bytes.storage.join(...args);
        const discarded = await t.request(`/v1/recordings/${id}`, {
          key: keys.editor,
          method: 'DELETE',
        });
        expect(discarded.body.status).toBe('discarded');
        return result;
      },
    });
    const racing = new RecordingMaintenance(t.sql, db.connect({ role: 'retainer_executor' }), slow);
    await racing.tick();
    expect((await read(keys.editor, id)).status).toBe('discarded');
    const [queued] = await db.owner`select 1 from file_deletions where object_key=${target}`;
    expect(queued).toBeDefined();
  });

  it('logs one event when two workers finish the same recording at once', async () => {
    const { keys } = await t.workspace();
    const { id } = await t.record(keys.editor, chunks());
    await worker.tick();
    await db.owner`update recordings set transcript='off',due_at=now(),lease_until=null where id=${id}`;
    const second = new RecordingMaintenance(
      t.sql,
      db.connect({ role: 'retainer_executor' }),
      bytes.storage,
    );
    await Promise.all([worker.tick(), second.tick(), worker.tick(), second.tick()]);
    const events =
      await db.owner`select count(*)::int as n from event_records where channel='recording' and external_id=${id}`;
    expect(events[0]?.n).toBe(1);
    // A lease that ran out and a stale worker logging again still find the same event.
    await db.owner`update recordings set status='joined',event_id=null,due_at=now() where id=${id}`;
    await settle();
    const again =
      await db.owner`select count(*)::int as n from event_records where channel='recording' and external_id=${id}`;
    expect(again[0]?.n).toBe(1);
    expect((await read(keys.editor, id)).status).toBe('done');
  });
});

describe('when logging fails (§7)', () => {
  it('keeps the original member when an admin takes over the recording', async () => {
    const accounts = startAccountsApp(db, { fileStorage: bytes.storage });
    const recorderEmail = 'recorder@example.test';
    const adminEmail = 'recording-admin@example.test';
    const recorder = await accounts.signIn({ email: recorderEmail });
    const admin = await accounts.signIn({ email: adminEmail });
    const organization = await createOrganization(db.owner, { name: 'Recorded meetings' });
    await setOrganizationMember(db.owner, {
      organization: organization.id,
      email: adminEmail,
      role: 'owner',
    });
    await setOrganizationMember(db.owner, {
      organization: organization.id,
      email: recorderEmail,
      role: 'member',
    });
    const workspace = await createWorkspace(db.owner, {
      name: 'Recorded meetings',
      organization: organization.id,
      template: 'starter',
    });
    await setWorkspaceMember(db.owner, {
      workspace: workspace.id,
      email: recorderEmail,
      role: 'editor',
    });
    const settings = await accounts.v1('/v1/recordings/settings', {
      cookie: admin.cookie,
      workspace: workspace.id,
      method: 'PUT',
      body: { enabled: true, eventType: 'conversation' },
    });
    expect(settings.status).toBe(200);
    const started = await accounts.v1('/v1/recordings', {
      cookie: recorder.cookie,
      workspace: workspace.id,
      method: 'POST',
      body: {
        clientRecordingId: randomUUID(),
        source: 'web',
        mediaType: 'audio/webm',
        startedAt: new Date().toISOString(),
      },
    });
    expect(started.status).toBe(201);
    const {
      recording: { id },
    } = (await started.json()) as { recording: { id: string } };
    const ownership = () => db.owner`select owner, recorded_by from recordings where id=${id}`;
    expect(await ownership()).toEqual([{ owner: recorder.userId, recorded_by: recorder.userId }]);

    await db.owner`delete from workspace_members where workspace_id=${workspace.id} and user_id=${recorder.userId}`;
    await db.owner`update recordings set status='joined', transcript='off', due_at=now() where id=${id}`;
    await settle();
    expect(await db.owner`select status, error from recordings where id=${id}`).toEqual([
      { status: 'failed', error: 'owner_left' },
    ]);
    const retry = await accounts.v1(`/v1/recordings/${id}/retry`, {
      cookie: admin.cookie,
      workspace: workspace.id,
      method: 'POST',
    });
    expect(retry.status).toBe(200);
    await settle();
    expect(await ownership()).toEqual([{ owner: admin.userId, recorded_by: recorder.userId }]);
    expect(await db.owner`select status from recordings where id=${id}`).toEqual([
      { status: 'done' },
    ]);
  });

  it('fails with owner_left when the owner can no longer write; an admin logs it as themselves', async () => {
    const { workspace, keys } = await t.workspace();
    const { id } = await t.record(keys.editor, chunks());
    await db.owner`update api_keys set revoked_at=now() where workspace_id=${workspace.id} and actor->>'id'='eli'`;
    await settle();
    expect(await read(keys.admin, id)).toMatchObject({ status: 'failed', error: 'owner_left' });
    const retried = await t.request(`/v1/recordings/${id}/retry`, {
      key: keys.admin,
      method: 'POST',
    });
    expect(retried.body).toMatchObject({ status: 'joined', owner: { id: 'key:dana' } });
    await settle();
    const done = await read(keys.admin, id);
    expect(done.status).toBe('done');
    const [assertion] =
      await db.owner`select actor from field_assertions where record_id=${done.eventId} limit 1`;
    expect(assertion?.actor).toMatchObject({ type: 'user', id: 'dana' });
  });

  it('fails with cannot_log when the chosen type gains a required field; Try again logs once fixed', async () => {
    const { keys } = await t.workspace();
    const { id } = await t.record(keys.editor, chunks());
    const required = await t.request('/v1/schema/changes', {
      key: keys.admin,
      body: {
        operations: [
          {
            op: 'create_field',
            object: 'conversation',
            field: { name: 'outcome', label: 'Outcome', type: 'text', isNullable: false },
          },
        ],
      },
    });
    expect(required.status, JSON.stringify(required.body)).toBe(200);
    expect(
      (await t.request('/v1/recordings/settings', { key: keys.admin })).body.eventTypeProblem,
    ).toBe('required_fields');
    await settle();
    expect(await read(keys.editor, id)).toMatchObject({ status: 'failed', error: 'cannot_log' });
    await t.request('/v1/schema/changes', {
      key: keys.admin,
      body: {
        operations: [
          { op: 'update_field', object: 'conversation', field: 'outcome', isNullable: true },
        ],
      },
    });
    await t.request(`/v1/recordings/${id}/retry`, { key: keys.editor, method: 'POST' });
    await settle();
    expect((await read(keys.editor, id)).status).toBe('done');
  });
});

describe('the calendar entry (§7.1)', () => {
  it('marks the generated recording title as a fallback and preserves that on retry', async () => {
    const { keys } = await t.workspace();
    const { id } = await t.record(keys.editor, chunks(), { startedAt: '2026-11-01T10:00:00Z' });
    await settle();
    const recording = await read(keys.editor, id);
    const event = await t.request(`/v1/events/${recording.eventId}`, { key: keys.editor });
    expect(event.body.event.title).toBe('Recording 2026-11-01 10:00 UTC');
    const state = () =>
      db.owner`select title_fallback, event_id, notes_status from recordings where id=${id}`;
    const logged = [{ title_fallback: true, event_id: recording.eventId, notes_status: 'off' }];
    expect(await state()).toEqual(logged);

    await db.owner`update recordings set status='joined',event_id=null,due_at=now() where id=${id}`;
    await settle();
    expect(await state()).toEqual(logged);
  });

  it('takes the title from the entry the recording names, and links back', async () => {
    const { keys } = await t.workspace();
    const entry = await t.request('/v1/objects/calendarEntry/upsert', {
      key: keys.admin,
      body: {
        values: {
          title: 'Acme pilot sync',
          startsAt: new Date(Date.now() - 600_000).toISOString(),
          endsAt: new Date(Date.now() + 600_000).toISOString(),
        },
      },
    });
    expect(entry.status, JSON.stringify(entry.body)).toBe(201);
    const { id } = await t.record(keys.editor, chunks(), { calendarEntry: entry.body.id });
    await settle();
    const recording = await read(keys.editor, id);
    const event = await t.request(`/v1/events/${recording.eventId}`, { key: keys.editor });
    expect(event.body.event).toMatchObject({
      title: 'Acme pilot sync',
      recording: { calendarEntry: entry.body.id },
    });
    const [row] = await db.owner`select title_fallback from recordings where id=${id}`;
    expect(row?.title_fallback).toBe(false);
    const bad = await t.start(keys.editor, { calendarEntry: recording.eventId });
    expect(bad.body.error.code).toBe('invalid_calendar_entry');
  });
});

describe('deleting and keeping audio (§11)', () => {
  it('erases the audio when the event is deleted, and after the Keep audio days', async () => {
    const { keys } = await t.workspace();
    const first = await t.record(keys.editor, chunks());
    const second = await t.record(keys.editor, chunks());
    await settle();
    const one = await read(keys.editor, first.id);
    await t.request(`/v1/events/${one.eventId}`, { key: keys.admin, method: 'DELETE' });
    // The deleted event hides the recording, and its audio is gone.
    expect((await t.request(`/v1/recordings/${first.id}`, { key: keys.editor })).status).toBe(404);
    const [gone] =
      await db.owner`select audio_key,audio_erased_at from recordings where id=${first.id}`;
    expect(gone?.audio_key).toBeNull();
    expect(gone?.audio_erased_at).not.toBeNull();
    await t.request('/v1/recordings/settings', {
      key: keys.admin,
      method: 'PUT',
      body: { enabled: true, keepAudioDays: 30 },
    });
    await db.owner`update recordings set started_at=now()-interval '31 days' where id=${second.id}`;
    await settle(1);
    expect((await read(keys.editor, second.id)).audio).toMatchObject({ erased: true });
    const erase = await t.request(`/v1/recordings/${second.id}/audio`, {
      key: keys.editor,
      method: 'DELETE',
    });
    expect(erase.status).toBe(200);
  });

  it('erases the audio of every recording when its event type is deleted', async () => {
    const { keys } = await t.workspace();
    const made = await t.request('/v1/schema/changes', {
      key: keys.admin,
      body: {
        operations: [
          {
            op: 'create_object',
            object: {
              nameSingular: 'call',
              namePlural: 'calls',
              labelSingular: 'Call',
              labelPlural: 'Calls',
              class: 'event',
            },
          },
        ],
      },
    });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    await t.request('/v1/recordings/settings', {
      key: keys.admin,
      method: 'PUT',
      body: { enabled: true, eventType: 'call' },
    });
    const { id } = await t.record(keys.editor, chunks());
    await settle();
    expect((await read(keys.editor, id)).status).toBe('done');
    const removed = await t.request('/v1/schema/changes', {
      key: keys.admin,
      body: { operations: [{ op: 'delete_object', object: 'call' }] },
    });
    expect([200, 202]).toContain(removed.status);
    if (removed.body.status === 'proposed')
      await t.request(`/v1/schema/changes/${removed.body.change.id}/decision`, {
        key: keys.admin,
        body: { decision: 'approve' },
      });
    const [row] = await db.owner`select audio_key from recordings where id=${id}`;
    expect(row?.audio_key).toBeNull();
    // Settings says the chosen type is gone, so nothing tries to log into it.
    const settings = await t.request('/v1/recordings/settings', { key: keys.admin });
    expect(settings.body.eventTypeProblem).toBe('missing');
  });
});

describe('listing (§12)', () => {
  it('lists only outstanding recordings when asked, however old', async () => {
    const { keys } = await t.workspace();
    const done = await t.record(keys.editor, chunks());
    const pending = await t.record(keys.editor, chunks());
    await worker.tick();
    await db.owner`update recordings set transcript='pending' where id=${pending.id}`;
    const open = await t.start(keys.editor);
    const sealed = await t.record(keys.editor, chunks());
    const failed = await t.record(keys.editor, chunks());
    await db.owner`update recordings set status='failed',error='missing_parts' where id=${failed.id}`;
    const all = await t.request('/v1/recordings', { key: keys.editor });
    expect(all.body.recordings).toHaveLength(5);
    const outstanding = await t.request('/v1/recordings?outstanding=true', { key: keys.editor });
    const ids = outstanding.body.recordings.map((r: { id: string }) => r.id).sort();
    expect(ids).toEqual([pending.id, sealed.id, failed.id].sort());
    expect(ids).not.toContain(done.id);
    expect(ids).not.toContain(open.body.recording.id);
  });
});

describe('storage (§5.2)', () => {
  it('measures the joined audio and keeps that length, not the one sent', async () => {
    const { keys } = await t.workspace();
    const audio = readFileSync(new URL('../fixtures/audio/live.webm', import.meta.url));
    const third = Math.ceil(audio.length / 3);
    const parts = [0, 1, 2].map((i) => audio.subarray(i * third, (i + 1) * third));
    // Sealed as 16 s; the browser-style WebM holds 3 s.
    const { id } = await t.record(keys.editor, parts);
    await worker.tick();
    const [row] = await db.owner<{ status: string; duration_ms: number }[]>`
      select status,duration_ms from recordings where id=${id}`;
    expect(row?.status).toBe('done');
    expect(row?.duration_ms).toBeGreaterThan(2900);
    expect(row?.duration_ms).toBeLessThan(3100);
  });

  it('keeps the length sent when the audio cannot be measured', async () => {
    const { keys } = await t.workspace();
    const { id } = await t.record(keys.editor, chunks());
    await worker.tick();
    const [row] = await db.owner<{ duration_ms: number }[]>`
      select duration_ms from recordings where id=${id}`;
    expect(row?.duration_ms).toBe(16_000);
  });

  it('erases a join whose answer was lost, and joins again', async () => {
    const { keys } = await t.workspace();
    const audio = chunks();
    const { id } = await t.record(keys.editor, audio);
    let lost = '';
    const losing: FileStorage = Object.assign(Object.create(bytes.storage), {
      join: async (...args: Parameters<FileStorage['join']>) => {
        await bytes.storage.join(...args);
        lost = args[1];
        throw new Error('connection reset');
      },
    });
    const crashing = new RecordingMaintenance(
      t.sql,
      db.connect({ role: 'retainer_executor' }),
      losing,
    );
    await crashing.tick();
    const [during] = await db.owner`select status,audio_key from recordings where id=${id}`;
    expect(during).toMatchObject({ status: 'sealed', audio_key: lost });
    await db.owner`update recordings set due_at=now(),lease_until=null where id=${id}`;
    await worker.tick();
    const [after] = await db.owner`select status,audio_key from recordings where id=${id}`;
    expect(after?.status).toBe('done');
    expect(after?.audio_key).not.toBe(lost);
    const [queued] = await db.owner`select 1 from file_deletions where object_key=${lost}`;
    expect(queued).toBeDefined();
  });

  it('erases the target of a join that gave up, and plays nothing', async () => {
    const { keys } = await t.workspace();
    const { id } = await t.record(keys.editor, chunks());
    let target = '';
    const broken: FileStorage = Object.assign(Object.create(bytes.storage), {
      join: async (...args: Parameters<FileStorage['join']>) => {
        target = args[1];
        throw new Error('storage is down');
      },
    });
    const failing = new RecordingMaintenance(
      t.sql,
      db.connect({ role: 'retainer_executor' }),
      broken,
    );
    await db.owner`update recordings set sealed_at=now()-interval '2 hours' where id=${id}`;
    await failing.tick();
    const [row] = await db.owner`select status,error,audio_key from recordings where id=${id}`;
    expect(row).toMatchObject({ status: 'failed', error: 'join_failed', audio_key: null });
    const [queued] = await db.owner`select 1 from file_deletions where object_key=${target}`;
    expect(queued).toBeDefined();
    expect((await read(keys.editor, id)).audio).toBeNull();
    const play = await t.request(`/v1/recordings/${id}/playback`, {
      key: keys.editor,
      method: 'POST',
    });
    expect(play.status).toBe(404);
  });

  it('leaves recordings on other storage to the worker that has it', async () => {
    const { keys } = await t.workspace();
    const { id } = await t.record(keys.editor, chunks());
    const elsewhere = Object.assign(Object.create(bytes.storage), { id: 'other-bucket' });
    const other = new RecordingMaintenance(
      t.sql,
      db.connect({ role: 'retainer_executor' }),
      elsewhere,
    );
    await other.tick();
    expect((await read(keys.editor, id)).status).toBe('sealed');
  });

  it('warns when a job has been due for more than 15 minutes, whoever was to run it (§13)', async () => {
    const { keys } = await t.workspace();
    const { id } = await t.record(keys.editor, chunks());
    const warnings: string[] = [];
    const log = { error: () => {}, warn: (...args: unknown[]) => warnings.push(String(args[0])) };
    // A worker on other storage cannot run the job, but still sees it waiting.
    const elsewhere = Object.assign(Object.create(bytes.storage), { id: 'other-bucket' });
    const other = new RecordingMaintenance(
      t.sql,
      db.connect({ role: 'retainer_executor' }),
      elsewhere,
      { log },
    );
    expect((await other.tick()).overdueSeconds).toBeLessThan(OVERDUE_WARNING_SECONDS);
    expect(warnings).toEqual([]);
    await db.owner`update recordings set due_at=now()-interval '20 minutes' where id=${id}`;
    expect((await other.tick()).overdueSeconds).toBeGreaterThanOrEqual(20 * 60);
    expect(warnings).toEqual([
      expect.stringMatching(/^Recording jobs overdue: the oldest has been due for \d+ s$/),
    ]);
    await worker.tick();
    expect((await read(keys.editor, id)).status).toBe('done');
  });
});

describe('the full text (§7)', () => {
  it('writes one line per turn, and cuts a long transcript at the end of a turn', () => {
    expect(
      transcriptBody(
        [
          { speaker: 'speaker_0', startMs: 0, text: 'Hello.' },
          { speaker: 'speaker_1', startMs: 3_725_000, text: 'Hi.' },
        ],
        'r1',
      ),
    ).toBe('[00:00:00] Speaker 1: Hello.\n[01:02:05] Speaker 2: Hi.');
    const long = Array.from({ length: 3000 }, (_, i) => ({
      speaker: 'speaker_0',
      startMs: i * 1000,
      text: 'x'.repeat(100),
    }));
    const body = transcriptBody(long, 'r1');
    expect(body.length).toBeLessThanOrEqual(256_000);
    expect(body.split('\n').at(-1)).toMatch(/^\[The transcript continues: \d+ more turns\./);
    expect(body.split('\n').at(-2)).toMatch(/^\[\d\d:\d\d:\d\d\] Speaker 1: x+$/);
  });
});
