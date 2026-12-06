import { randomBytes, randomUUID } from 'node:crypto';
import type { Actor, RecordingStatus } from '@retainer/shared';
import { describe, expect, it, vi } from 'vitest';
import { inWorkspace } from '../../src/db/tx.js';
import { canMove, MOVES, move } from '../../src/recordings/moves.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();
const admin: Actor = { type: 'user', id: 'admin', name: 'Dana' };
const STATUSES: RecordingStatus[] = ['open', 'sealed', 'joined', 'failed', 'done', 'discarded'];
const key = () => randomBytes(32).toString('hex');

async function setup() {
  const app = startTestApp(db);
  const { workspace, keys } = await app.setupWorkspace(
    { name: `Recordings ${randomUUID()}` },
    { admin: { actor: admin, scopes: ['admin'] } },
  );
  const insert = async (values: Record<string, unknown> = {}) => {
    const [row] = await db.owner<{ id: string }[]>`insert into recordings ${db.owner({
      workspace_id: workspace.id,
      owner: 'key:admin',
      actor: db.owner.json(admin),
      client_recording_id: randomUUID(),
      source: 'web',
      media_type: 'audio/webm',
      storage_id: 'local-v1',
      started_at: new Date(),
      ...values,
    } as unknown as Record<string, never>)} returning id`;
    return row?.id as string;
  };
  return { app, workspace, keys, insert };
}

describe('status moves (§4.1)', () => {
  it('allows exactly the moves the spec lists', () => {
    const allowed = new Set([
      'open>sealed',
      'open>failed',
      'open>discarded',
      'sealed>joined',
      'sealed>failed',
      'sealed>discarded',
      'joined>done',
      'joined>failed',
      'joined>discarded',
      'failed>sealed',
      'failed>joined',
      'failed>done',
      'failed>discarded',
    ]);
    for (const from of STATUSES)
      for (const to of STATUSES)
        expect(canMove(from, to), `${from}>${to}`).toBe(allowed.has(`${from}>${to}`));
    expect(MOVES.done).toEqual([]);
    expect(MOVES.discarded).toEqual([]);
  });

  it('applies a move only from the status it names, and refuses moves the spec does not list', async () => {
    const h = await setup();
    const id = await h.insert();
    await inWorkspace(h.app.sql, h.workspace.id, async (tx) => {
      await expect(move(tx, id, 'open', 'done')).rejects.toThrow('cannot move from open to done');
      expect(await move(tx, id, 'sealed', 'joined')).toBeNull();
      const sealed = await move(tx, id, 'open', 'sealed', { partial: true });
      expect(sealed).toMatchObject({ status: 'sealed', partial: true, error: null });
      await expect(move(tx, id, 'sealed', 'failed')).rejects.toThrow('needs an error');
      const failed = await move(tx, id, 'sealed', 'failed', { error: 'missing_parts' });
      expect(failed).toMatchObject({ status: 'failed', error: 'missing_parts' });
      // Try again clears the error.
      expect(await move(tx, id, 'failed', 'sealed')).toMatchObject({
        status: 'sealed',
        error: null,
      });
    });
  });

  it('logs each move to failed, for hosted alarms to count (§13)', async () => {
    const h = await setup();
    const id = await h.insert({ status: 'sealed' });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await inWorkspace(h.app.sql, h.workspace.id, async (tx) => {
        // A move another one beat is not a failure.
        expect(await move(tx, id, 'joined', 'failed', { error: 'join_failed' })).toBeNull();
        await move(tx, id, 'sealed', 'failed', { error: 'join_failed' });
        await move(tx, id, 'failed', 'sealed');
      });
      const logged = () => spy.mock.calls.map((c) => c[0]).filter((m) => String(m).includes(id));
      expect(logged()).toEqual([`Recording failed: ${id} (join_failed)`]);
      // A failure that rolls back never happened, so it logs nothing.
      await expect(
        inWorkspace(h.app.sql, h.workspace.id, async (tx) => {
          await move(tx, id, 'sealed', 'failed', { error: 'missing_parts' });
          expect(logged()).toHaveLength(1);
          throw new Error('rolled back');
        }),
      ).rejects.toThrow('rolled back');
      expect(logged()).toHaveLength(1);
      const [row] = await db.owner`select status from recordings where id=${id}`;
      expect(row?.status).toBe('sealed');
    } finally {
      spy.mockRestore();
    }
  });

  it('lets one of two competing moves apply, never both', async () => {
    const h = await setup();
    for (let round = 0; round < 5; round++) {
      const id = await h.insert({ status: 'sealed' });
      const results = await Promise.all([
        inWorkspace(h.app.sql, h.workspace.id, (tx) => move(tx, id, 'sealed', 'joined')),
        inWorkspace(h.app.sql, h.workspace.id, (tx) => move(tx, id, 'sealed', 'discarded')),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
    }
  });

  it('keeps status, error and event consistent in the table itself', async () => {
    const h = await setup();
    await expect(h.insert({ status: 'failed' })).rejects.toThrow(/recordings_error/);
    await expect(h.insert({ status: 'open', error: 'join_failed' })).rejects.toThrow(
      /recordings_error/,
    );
    await expect(h.insert({ status: 'done' })).rejects.toThrow(/recordings_done/);
  });
});

describe('recording notes storage (recording notes spec §8.4, §9.1)', () => {
  it('defaults recordings and workspace settings to notes off', async () => {
    const h = await setup();
    const id = await h.insert();
    const [recording] =
      await db.owner`select notes_status, notes_error, notes_attempts, notes_answer,
      notes_run, notes_field_id, recorded_by, title_fallback from recordings where id=${id}`;
    expect(recording).toEqual({
      notes_status: 'off',
      notes_error: null,
      notes_attempts: 0,
      notes_answer: null,
      notes_run: null,
      notes_field_id: null,
      recorded_by: null,
      title_fallback: false,
    });
    const put = await h.app.request('/v1/recordings/settings', {
      key: h.keys.admin,
      method: 'PUT',
      body: { enabled: true, eventType: 'conversation' },
    });
    expect(put.status).toBe(200);
    const [settings] = await db.owner`select notes_enabled, notes_fields, person_type_id,
      person_fields, notes_instructions from recording_settings where workspace_id=${h.workspace.id}`;
    expect(settings).toEqual({
      notes_enabled: false,
      notes_fields: {},
      person_type_id: null,
      person_fields: {},
      notes_instructions: null,
    });
  });

  it('allows notes states only for logged recordings and requires an error exactly on failure', async () => {
    const h = await setup();
    await expect(h.insert({ notes_status: 'pending' })).rejects.toThrow(/recordings_notes/);
    const event = await h.app.request('/v1/events', {
      key: h.keys.admin,
      body: {
        type: 'conversation',
        channel: 'recording',
        title: 'Review',
        occurredAt: '2026-11-01T10:00:00Z',
      },
    });
    expect(event.status).toBe(201);
    const logged = { status: 'done', event_id: event.body.id };
    await expect(h.insert({ ...logged, notes_status: 'failed' })).rejects.toThrow(
      /recordings_notes_error/,
    );
    await expect(
      h.insert({ ...logged, notes_status: 'pending', notes_error: 'model' }),
    ).rejects.toThrow(/recordings_notes_error/);
    await expect(
      h.insert({ ...logged, notes_status: 'failed', notes_error: 'model' }),
    ).resolves.toEqual(expect.any(String));
  });
});

describe('erasure (§11)', () => {
  it('queues every part and the audio when the workspace is deleted', async () => {
    const h = await setup();
    const audio = key(),
      part = key();
    const id = await h.insert({ status: 'joined', audio_key: audio, audio_bytes: 10 });
    await db.owner`insert into recording_parts(workspace_id,recording_id,index,bytes,sha256,storage_id,object_key)
      values(${h.workspace.id},${id},0,10,${'a'.repeat(64)},'local-v1',${part})`;
    await db.owner`delete from workspaces where id=${h.workspace.id}`;
    const queued = await db.owner<{ object_key: string }[]>`
      select object_key from file_deletions where workspace_id=${h.workspace.id} order by object_key`;
    expect(queued.map((r) => r.object_key).sort()).toEqual([audio, part].sort());
  });

  it('erases the audio of an event that is deleted, keeping the row and its transcript', async () => {
    const h = await setup();
    const logged = await h.app.request('/v1/events', {
      key: h.keys.admin,
      body: {
        type: 'conversation',
        channel: 'recording',
        externalId: randomUUID(),
        occurredAt: '2026-11-01T10:00:00Z',
        title: 'Recorded call',
      },
    });
    expect(logged.status).toBe(201);
    const audio = key();
    const id = await h.insert({
      status: 'done',
      event_id: logged.body.id,
      audio_key: audio,
      audio_bytes: 10,
      transcript: 'ready',
      turns: db.owner.json([{ speaker: 'speaker_0', startMs: 0, text: 'Hello' }]),
    });
    const deleted = await h.app.request(`/v1/events/${logged.body.id}`, {
      key: h.keys.admin,
      method: 'DELETE',
    });
    expect(deleted.status).toBe(200);
    const [row] =
      await db.owner`select audio_key,audio_erased_at,turns from recordings where id=${id}`;
    expect(row?.audio_key).toBeNull();
    expect(row?.audio_erased_at).not.toBeNull();
    expect(row?.turns).toHaveLength(1);
    const [queued] = await db.owner`select 1 from file_deletions where object_key=${audio}`;
    expect(queued).toBeDefined();
  });
});

describe('functions (§4.2)', () => {
  it('finds due recordings by workspace only, skipping held and future ones', async () => {
    const h = await setup();
    const executor = db.connect({ role: 'retainer_executor' });
    const due = () =>
      executor<{ workspace_id: string }[]>`select * from retainer_recordings_due(1000)`.then(
        (rows) => rows.map((r) => r.workspace_id),
      );
    const id = await h.insert({ status: 'sealed', due_at: new Date(Date.now() + 60_000) });
    expect(await due()).not.toContain(h.workspace.id);
    await db.owner`update recordings set due_at=now(),lease_until=now()+interval '1 minute' where id=${id}`;
    expect(await due()).not.toContain(h.workspace.id);
    await db.owner`update recordings set lease_until=null where id=${id}`;
    expect(await due()).toContain(h.workspace.id);
    await expect(executor`select * from recordings`).rejects.toThrow(/permission denied/);
  });

  it('says how long the oldest due job has waited, and nothing about it (§13)', async () => {
    const h = await setup();
    const executor = db.connect({ role: 'retainer_executor' });
    const overdue = () =>
      executor<{ s: number }[]>`select retainer_recordings_overdue() as s`.then(([r]) => r?.s);
    const hours = 3 * 3600;
    // Every other recording in this file was due minutes ago at most.
    const id = await h.insert({ status: 'sealed' });
    // The overdue function uses Postgres's clock, which can differ from the host's.
    await db.owner`update recordings set due_at=now()-${hours}*interval '1 second',
      lease_until=now()+interval '1 minute' where id=${id}`;
    // A job a worker holds is not waiting.
    expect(await overdue()).toBeLessThan(hours - 60);
    await db.owner`update recordings set lease_until=now()-interval '1 second' where id=${id}`;
    expect(await overdue()).toBeGreaterThanOrEqual(hours);
    await db.owner`update workspaces set deletion_scheduled_at=now() where id=${h.workspace.id}`;
    expect(await overdue()).toBeLessThan(hours - 60);
  });

  it('resolves a delivery’s attempt to its recording without a workspace', async () => {
    const h = await setup();
    const id = await h.insert({ status: 'joined' });
    const [attempt] = await db.owner<
      { id: string }[]
    >`insert into transcription_attempts(workspace_id,recording_id,provider,audio_seconds)
      values(${h.workspace.id},${id},'elevenlabs',10) returning id`;
    const [found] = await h.app
      .sql`select * from retainer_transcription_attempt(${attempt?.id as string})`;
    expect(found).toEqual({ workspace_id: h.workspace.id, recording_id: id });
    expect(await h.app.sql`select * from retainer_transcription_attempt(${randomUUID()})`).toEqual(
      [],
    );
    // Without the function, row-level security hides every attempt.
    expect(await h.app.sql`select * from transcription_attempts`).toEqual([]);
  });

  it('says whether a key-mode owner can still write', async () => {
    const h = await setup();
    const writer = (who: string) =>
      inWorkspace(
        h.app.sql,
        h.workspace.id,
        (tx) =>
          tx<{ ok: boolean }[]>`select retainer_recording_writer(${h.workspace.id},${who}) as ok`,
      ).then(([r]) => r?.ok);
    expect(await writer('key:admin')).toBe(true);
    expect(await writer('key:nobody')).toBe(false);
    await db.owner`update api_keys set revoked_at=now() where workspace_id=${h.workspace.id}`;
    expect(await writer('key:admin')).toBe(false);
  });
});
