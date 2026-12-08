import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { logRecording } from '../../src/recordings/log.js';
import { useTestDatabase } from '../helpers/db.js';
import { recordingApp, sha256, startByteService } from '../helpers/recordings.js';

const db = useTestDatabase();
let bytes: Awaited<ReturnType<typeof startByteService>>;
let t: Awaited<ReturnType<typeof recordingApp>>;
beforeAll(async () => {
  bytes = await startByteService();
  t = await recordingApp(db, bytes.storage, { maxBytes: 64, quotaBytes: 1024 });
});
afterAll(() => bytes.close());

const chunk = (text: string) => Buffer.from(text);

describe('settings and config (§6.3, §9)', () => {
  it('enables recording by default for new workspaces once destinations are bound', async () => {
    const { keys } = await t.workspace(null);
    const config = () => t.request('/v1/recordings/config', { key: keys.editor });
    expect((await config()).body).toMatchObject({ available: true, enabled: false });
    expect((await t.start(keys.editor)).body.error.code).toBe('workspace_setup_required');

    const proposed = await t.request('/v1/templates/starter/apply', {
      key: keys.admin,
      method: 'POST',
    });
    expect(proposed.body.status).toBe('proposed');
    const approved = await t.request(`/v1/schema/changes/${proposed.body.change.id}/approve`, {
      key: keys.admin,
      method: 'POST',
    });
    expect(approved.body.status).toBe('applied');

    expect((await config()).body).toMatchObject({ available: true, enabled: true });
    const settings = await t.request('/v1/recordings/settings', { key: keys.admin });
    expect(settings.body).toMatchObject({ enabled: true, eventType: { name: 'conversation' } });
    expect((await t.start(keys.editor)).status).toBe(201);
  });

  it('keeps a legacy recording and its saved setting while new captures wait for bindings', async () => {
    const { workspace, keys } = await t.workspace();
    const settings = await t.request('/v1/recordings/settings', { key: keys.admin });
    const eventType = settings.body.eventType.id as string;
    const { id } = await t.record(keys.editor, [chunk('already captured')]);
    const [recording] = await db.owner<{ fence: string }[]>`update recordings set status='joined'
      where id=${id} returning fence::text`;
    if (!recording) throw new Error('recording not joined');
    await db.owner`update workspaces set workspace_bindings=null where id=${workspace.id}`;
    await db.owner`update recording_settings set event_type_id=${eventType}
      where workspace_id=${workspace.id}`;

    const blocked = await t.start(keys.editor);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('workspace_setup_required');
    expect((await t.request('/v1/recordings/config', { key: keys.editor })).body.enabled).toBe(
      false,
    );
    const retained = await t.request('/v1/recordings/settings', {
      key: keys.admin,
      method: 'PUT',
      body: { enabled: true, keepAudioDays: 30 },
    });
    expect(retained.body).toMatchObject({ eventType: null, enabled: true, keepAudioDays: 30 });

    expect(await logRecording(t.sql, workspace.id, id, recording.fence)).toBe('logged');
    const [logged] = await db.owner`select e.object_type_id from recordings r
      join records e on e.id=r.event_id where r.id=${id}`;
    expect(logged?.object_type_id).toBe(eventType);
  });

  it('keeps older workspaces without settings off until an admin enables recording', async () => {
    const { workspace, keys } = await t.workspace();
    await db.owner`delete from recording_settings where workspace_id=${workspace.id}`;
    expect((await t.start(keys.editor)).body.error.code).toBe('recording_off');
    const editor = await t.request('/v1/recordings/settings', {
      key: keys.editor,
      method: 'PUT',
      body: { enabled: true },
    });
    expect(editor.status).toBe(403);
    const entity = await t.request('/v1/recordings/settings', {
      key: keys.admin,
      method: 'PUT',
      body: { enabled: true, eventType: 'person' },
    });
    expect(entity.status).toBe(400);
    const on = await t.request('/v1/recordings/settings', {
      key: keys.admin,
      method: 'PUT',
      body: { enabled: true, keepAudioDays: 30 },
    });
    expect(on.body).toMatchObject({
      enabled: true,
      eventType: { name: 'conversation' },
      eventTypeProblem: null,
      keepAudioDays: 30,
      transcription: false,
      provider: null,
    });
    const config = await t.request('/v1/recordings/config', { key: keys.viewer });
    expect(config.body).toMatchObject({
      available: true,
      enabled: true,
      transcription: false,
      intakes: ['parts'],
      liveText: false,
      limits: { bytes: 64, partBytes: 8 * 1024 * 1024, parts: 2000 },
    });
  });

  it('answers 503 recording_unavailable without file storage', async () => {
    const plain = await recordingApp(db, undefined);
    const { keys } = await plain.workspace();
    const started = await plain.start(keys.editor);
    expect(started.status).toBe(503);
    expect(started.body.error.code).toBe('recording_unavailable');
    expect(
      (await plain.request('/v1/recordings/config', { key: keys.editor })).body.available,
    ).toBe(false);
  });
});

describe('starting (§5.1, §10.1)', () => {
  it('lets people with write record; viewers and agents cannot', async () => {
    const { keys } = await t.workspace();
    expect((await t.start(keys.viewer)).status).toBe(403);
    expect((await t.start(keys.agent)).status).toBe(403);
    const started = await t.start(keys.editor, { title: 'Pilot review' });
    expect(started.status).toBe(201);
    expect(started.body).toMatchObject({
      created: true,
      alsoRecording: [],
      recording: {
        status: 'open',
        source: 'web',
        mediaType: 'audio/webm',
        title: 'Pilot review',
        owner: { id: 'key:eli', name: 'Eli' },
        mine: true,
        actions: { finishNow: true, discard: true, retry: false },
      },
    });
  });

  it('refuses a live recording that is not MP4 or WebM, and participants log_event cannot match', async () => {
    const { keys } = await t.workspace();
    const mp3 = await t.start(keys.editor, { mediaType: 'audio/mpeg' });
    expect(mp3.body.error.code).toBe('unsupported_media_type');
    expect((await t.start(keys.editor, { mediaType: 'audio/mpeg', source: 'upload' })).status).toBe(
      201,
    );
    const bad = await t.start(keys.editor, { participants: [{ handle: 'Dana from Acme' }] });
    expect(bad.body.error.code).toBe('invalid_participants');
    expect((await t.start(keys.editor, { intake: 'recall' })).body.error.code).toBe(
      'recall_unavailable',
    );
  });

  it('returns the same recording for the same client ID, also when two starts race', async () => {
    const { keys } = await t.workspace();
    const clientRecordingId = randomUUID();
    const [a, b] = await Promise.all([
      t.start(keys.editor, { clientRecordingId }),
      t.start(keys.editor, { clientRecordingId }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.recording.id).toBe(b.body.recording.id);
  });

  it('returns the recording to a retried start after Recording is turned off', async () => {
    const { keys } = await t.workspace();
    const clientRecordingId = randomUUID();
    const first = await t.start(keys.editor, { clientRecordingId });
    await t.request('/v1/recordings/settings', {
      key: keys.admin,
      method: 'PUT',
      body: { enabled: false },
    });
    const again = await t.start(keys.editor, { clientRecordingId });
    expect(again.status).toBe(200);
    expect(again.body.recording.id).toBe(first.body.recording.id);
    expect((await t.start(keys.editor, { clientRecordingId: randomUUID() })).body.error.code).toBe(
      'recording_off',
    );
  });

  it('says who is already recording the same meeting, and records anyway (§5.4)', async () => {
    const { keys } = await t.workspace();
    const meeting = { url: 'https://meet.example.com/abc-defg-hij', platform: 'meet' };
    const [first, second] = await Promise.all([
      t.start(keys.editor, { meeting }),
      t.start(keys.admin, { meeting }),
    ]);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const third = await t.start(keys.editor, {
      meeting,
      source: 'extension',
      mediaType: 'audio/mp4',
    });
    expect(third.body.alsoRecording).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          owner: { id: 'key:eli', name: 'Eli' },
          mine: true,
          source: 'web',
        }),
        expect.objectContaining({ owner: { id: 'key:dana', name: 'Dana' }, mine: false }),
      ]),
    );
    // Every member can see that a meeting is being recorded, before starting.
    const active = await t.request(
      `/v1/recordings/active?meetingUrl=${encodeURIComponent(meeting.url)}`,
      { key: keys.viewer },
    );
    expect(active.body.recordings).toHaveLength(3);
  });
});

describe('parts and sealing (§5.1)', () => {
  it('issues one address per part; the same hash again is a retry, a different one a conflict', async () => {
    const { keys } = await t.workspace();
    const { body } = await t.start(keys.editor);
    const id = body.recording.id;
    const part = { index: 0, bytes: 5, sha256: sha256(chunk('hello')) };
    const [a, b] = await Promise.all([
      t.request(`/v1/recordings/${id}/parts`, { key: keys.editor, body: part }),
      t.request(`/v1/recordings/${id}/parts`, { key: keys.editor, body: part }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(new URL(a.body.url).pathname).toBe(new URL(b.body.url).pathname);
    const conflict = await t.request(`/v1/recordings/${id}/parts`, {
      key: keys.editor,
      body: { ...part, sha256: sha256(chunk('other')) },
    });
    expect(conflict.body.error.code).toBe('part_conflict');
    // Only the owner uploads; an admin cannot.
    expect(
      (await t.request(`/v1/recordings/${id}/parts`, { key: keys.admin, body: part })).status,
    ).toBe(404);
  });

  it('refuses a part past the recording’s limit, and starts past the quota', async () => {
    const { keys } = await t.workspace();
    const { body } = await t.start(keys.editor);
    const big = { index: 0, bytes: 65, sha256: sha256(Buffer.alloc(65)) };
    const tooLarge = await t.request(`/v1/recordings/${body.recording.id}/parts`, {
      key: keys.editor,
      body: big,
    });
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.error.code).toBe('recording_too_large');
  });

  it('holds the quota under parallel starts and parts', async () => {
    const quota = await recordingApp(db, bytes.storage, { maxBytes: 64, quotaBytes: 100 });
    const { keys } = await quota.workspace();
    const ids = await Promise.all(
      Array.from({ length: 4 }, () =>
        quota.start(keys.editor).then((r) => r.body.recording.id as string),
      ),
    );
    const results = await Promise.all(
      ids.map((id) =>
        quota.request(`/v1/recordings/${id}/parts`, {
          key: keys.editor,
          body: { index: 0, bytes: 40, sha256: sha256(Buffer.alloc(40)) },
        }),
      ),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(2);
    expect(results.filter((r) => r.status === 429).map((r) => r.body.error.code)).toEqual([
      'storage_quota_exceeded',
      'storage_quota_exceeded',
    ]);
    expect((await quota.start(keys.editor)).status).toBe(201);
    await quota.request(`/v1/recordings/${ids[0]}/parts`, {
      key: keys.editor,
      body: { index: 1, bytes: 20, sha256: sha256(Buffer.alloc(20)) },
    });
    const full = await quota.start(keys.editor);
    expect(full.status).toBe(429);
  });

  it('checks the sealed list against the parts issued, and seals once', async () => {
    const { keys } = await t.workspace();
    const { body } = await t.start(keys.editor);
    const id = body.recording.id;
    const p0 = await t.sendPart(keys.editor, id, 0, chunk('one'));
    const p1 = await t.sendPart(keys.editor, id, 1, chunk('two'), false);
    const wrong = await t.request(`/v1/recordings/${id}/seal`, {
      key: keys.editor,
      body: { parts: [p0, { ...p1, sha256: sha256(chunk('xyz')) }], durationMs: 1000 },
    });
    expect(wrong.body.error.code).toBe('invalid_parts');
    const gap = await t.request(`/v1/recordings/${id}/seal`, {
      key: keys.editor,
      body: { parts: [p1], durationMs: 1000 },
    });
    expect(gap.body.error.code).toBe('invalid_parts');
    const seal = { parts: [p0, p1], durationMs: 1000, title: 'Renamed' };
    const [a, b] = await Promise.all([
      t.request(`/v1/recordings/${id}/seal`, { key: keys.editor, body: seal }),
      t.request(`/v1/recordings/${id}/seal`, { key: keys.editor, body: seal }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body).toMatchObject({ status: 'sealed', title: 'Renamed', durationMs: 1000 });
    const different = await t.request(`/v1/recordings/${id}/seal`, {
      key: keys.editor,
      body: { parts: [p0], durationMs: 1000 },
    });
    expect(different.body.error.code).toBe('already_sealed');
    expect(
      (await t.request(`/v1/recordings/${id}/parts`, { key: keys.editor, body: p0 })).body.error
        .code,
    ).toBe('recording_not_open');
  });

  it('lets a seal race Finish now: one wins, the other is told', async () => {
    const { keys } = await t.workspace();
    const { body } = await t.start(keys.editor);
    const id = body.recording.id;
    const p0 = await t.sendPart(keys.editor, id, 0, chunk('one'));
    const [seal, finish] = await Promise.all([
      t.request(`/v1/recordings/${id}/seal`, {
        key: keys.editor,
        body: { parts: [p0], durationMs: 10 },
      }),
      t.request(`/v1/recordings/${id}/finish`, { key: keys.admin, method: 'POST' }),
    ]);
    const statuses = [seal.status, finish.status].sort();
    expect(statuses).toEqual([200, 409]);
    const final = await t.request(`/v1/recordings/${id}`, { key: keys.editor });
    expect(final.body.status).toBe('sealed');
    expect(final.body.partial).toBe(finish.status === 200);
  });
});

describe('finishing, discarding and reading (§4.1, §5.3, §10.1)', () => {
  it('never finishes an uploaded file without its client', async () => {
    const { keys } = await t.workspace();
    const { body } = await t.start(keys.editor, { source: 'upload', mediaType: 'audio/x-m4a' });
    expect(body.recording.actions.finishNow).toBe(false);
    const finish = await t.request(`/v1/recordings/${body.recording.id}/finish`, {
      key: keys.editor,
      method: 'POST',
    });
    expect(finish.body.error.code).toBe('finish_unavailable');
  });

  it('discards, erasing every part issued; the owner and admins manage, others do not see', async () => {
    const { keys } = await t.workspace();
    const { body } = await t.start(keys.editor);
    const id = body.recording.id;
    await t.sendPart(keys.editor, id, 0, chunk('one'));
    await t.sendPart(keys.editor, id, 1, chunk('two'), false);
    const notes = await t.request(`/v1/recordings/${id}`, {
      key: keys.editor,
      method: 'PATCH',
      body: { notes: 'Private notes from the canceled recording' },
    });
    expect(notes.body.notes).toBe('Private notes from the canceled recording');
    expect((await t.request(`/v1/recordings/${id}`, { key: keys.viewer })).status).toBe(404);
    expect(
      (await t.request(`/v1/recordings/${id}`, { key: keys.admin })).body.actions.discard,
    ).toBe(true);
    const discarded = await t.request(`/v1/recordings/${id}`, {
      key: keys.admin,
      method: 'DELETE',
    });
    expect(discarded.body.status).toBe('discarded');
    expect((await t.request(`/v1/recordings/${id}`, { key: keys.editor })).body.notes).toBe('');
    const queued = await db.owner`select count(*)::int as n from file_deletions d
      where d.object_key not in (select object_key from recording_parts)
        and d.workspace_id=(select workspace_id from recordings where id=${id})`;
    expect(queued[0]?.n).toBe(2);
    expect(
      (await t.request(`/v1/recordings/${id}`, { key: keys.editor, method: 'DELETE' })).body.status,
    ).toBe('discarded');
  });

  it('lists the caller’s own recordings, and everyone’s for an admin', async () => {
    const { keys } = await t.workspace();
    await t.start(keys.editor);
    await t.start(keys.admin);
    const own = await t.request('/v1/recordings', { key: keys.editor });
    expect(own.body.recordings).toHaveLength(1);
    const everyone = await t.request('/v1/recordings?all=true', { key: keys.admin });
    expect(everyone.body.recordings).toHaveLength(2);
    const notAdmin = await t.request('/v1/recordings?all=true', { key: keys.editor });
    expect(notAdmin.body.recordings).toHaveLength(1);
  });
});
