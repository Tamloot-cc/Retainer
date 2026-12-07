import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Actor } from '@retainer/shared';
import { GOOGLE_CALENDAR_REGISTRATION_ID } from '@retainer/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { inWorkspace } from '../../src/db/tx.js';
import { createModelProxy } from '../../src/model/proxy.js';
import { recordTrace } from '../../src/model/trace.js';
import { recordUsage } from '../../src/model/usage.js';
import { logRecording, storeLateTranscript } from '../../src/recordings/log.js';
import type { RecordingRow } from '../../src/recordings/types.js';
import { NotesFailure } from '../../src/worker/notes-answer.js';
import { httpNotesModel, type NotesModel } from '../../src/worker/notes-model.js';
import { type NotesJob, RecordingNotesWorker } from '../../src/worker/recording-notes.js';
import { RecordingMaintenance } from '../../src/worker/recordings.js';
import { createOrganization, setOrganizationMember } from '../../src/workspaces/organizations.js';
import { startAccountsApp } from '../helpers/accounts.js';
import { useTestDatabase } from '../helpers/db.js';
import { testRunTokens } from '../helpers/model.js';
import { recordingApp, startByteService } from '../helpers/recordings.js';

const db = useTestDatabase();
let bytes: Awaited<ReturnType<typeof startByteService>>;
let app: Awaited<ReturnType<typeof recordingApp>>;
beforeAll(async () => {
  bytes = await startByteService();
  app = await recordingApp(db, bytes.storage, { notes: true });
});
afterAll(() => bytes.close());

const answer = {
  notes: '## Decision\nLaunch in June.',
  summary: 'Launch in June.',
  title: 'Launch decision',
  speakers: [{ label: 'speaker_0', person: 'g1', sure: true }],
  people: [{ guest: 'g1', tookPart: true, name: 'Riley Smith', company: null }],
  facts: [
    { about: 'g1', text: 'Riley owns launch planning.', quote: null, replaces: null },
    { about: 'workspace', text: 'Launch is in June.', quote: 'Launch in June.', replaces: null },
  ],
};
const usage = { input: 20, output: 10 };
const options = { model: 'claude-sonnet-5-5', perDay: 500, perMonth: 5000 };

async function fixture(settings: { createGuests?: boolean; enabled?: boolean } = {}) {
  const { workspace, keys } = await app.workspace();
  const plan = await app.request('/v1/recordings/settings/notes-plan', {
    key: keys.admin,
    body: {},
  });
  expect(plan.status, JSON.stringify(plan.body)).toBe(200);
  const typeId = plan.body.fields[0].typeId;
  const saved = await app.request('/v1/recordings/settings', {
    key: keys.admin,
    method: 'PUT',
    body: {
      enabled: true,
      notes: {
        enabled: settings.enabled ?? true,
        createGuests: settings.createGuests ?? true,
      },
    },
  });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  expect(saved.body.notes.fields[typeId]).toEqual(expect.any(String));
  const jobs: NotesJob[] = [];
  const maintenance = new RecordingMaintenance(
    app.sql,
    db.connect({ role: 'retainer_executor' }),
    bytes.storage,
    {
      notes: {
        available: () => true,
        dispatch: async (job) => {
          jobs.push(job);
        },
      },
    },
  );
  const log = async (
    participants: string | string[] = `${randomUUID()}@example.test`,
    actor?: Actor,
    options?: { calendarEntry?: string; startedAt?: string },
  ) => {
    const started = await app.start(keys.editor, {
      participants: [participants].flat().map((handle) => ({ handle })),
      ...options,
    });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const id = started.body.recording.id as string;
    await db.owner`update recordings set status='joined',transcript='ready',due_at=now(),
      turns='[{"speaker":"speaker_0","startMs":0,"text":"I am Riley Smith. Launch in June."}]' where id=${id}`;
    if (actor) await db.owner`update recordings set actor=${db.owner.json(actor)} where id=${id}`;
    expect((await maintenance.tick()).errors).toBe(0);
    const recording = await app.request(`/v1/recordings/${id}`, { key: keys.editor });
    expect(recording.body.status).toBe('done');
    return {
      id,
      event: recording.body.eventId as string,
      job: jobs.findLast((job) => job.id === id),
    };
  };
  return { workspace, keys, log, jobs, maintenance, typeId };
}

describe('recording notes', () => {
  it('backfills the explicit notes destination for audio that can be transcribed after upgrade', async () => {
    const h = await fixture({ createGuests: false });
    const { id } = await h.log([]);
    const [configured] = await db.owner<{ notes_field_id: string }[]>`
      select notes_field_id from recordings where id=${id}`;
    if (!configured?.notes_field_id) throw new Error('notes destination missing');
    // Model a recording logged with playable audio and no text before migration 0226.
    await db.owner`update recordings set notes_status='off', transcript='failed', turns=null,
      notes_field_id=null, audio_key='retained-audio' where id=${id}`;
    await db.owner`update recording_settings set notes_fields=${db.owner.json({
      [h.typeId]: configured.notes_field_id,
    })} where workspace_id=${h.workspace.id}`;
    await db.owner.unsafe(
      await readFile(
        new URL('../../drizzle/0226_capture_existing_recording_notes.sql', import.meta.url),
        'utf8',
      ),
    );
    const [migrated] = await db.owner`select notes_field_id, notes_status from recordings
      where id=${id}`;
    expect(migrated).toEqual({ ...configured, notes_status: 'off' });
    await inWorkspace(app.sql, h.workspace.id, async (tx) => {
      const [row] = await tx<RecordingRow[]>`update recordings set transcript='ready',
        turns='[{"speaker":"speaker_0","startMs":0,"text":"Launch in June."}]'
        where id=${id} returning *`;
      if (!row) throw new Error('recording missing after migration');
      await storeLateTranscript(tx, h.workspace.id, row, true);
    });
    const [transcribed] = await db.owner`select notes_status from recordings where id=${id}`;
    expect(transcribed?.notes_status).toBe('pending');
  });

  it('logs first and applies notes, title, facts, a new person and speaker once across duplicate deliveries', async () => {
    const h = await fixture();
    const { id, event, job } = await h.log();
    expect(job).toBeDefined();
    const before = await app.request(`/v1/events/${event}`, { key: h.keys.viewer });
    expect(before.body.event.recording).toMatchObject({
      notesStatus: 'pending',
      calendarEntry: null,
      durationMs: null,
    });
    const { tokens } = await testRunTokens();
    const model = vi.fn(async (_input: unknown, _init?: RequestInit) => {
      const events = [
        {
          type: 'message_start',
          message: { model: options.model, usage: { input_tokens: 20, output_tokens: 1 } },
        },
        {
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: JSON.stringify(answer) },
        },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } },
        { type: 'message_stop' },
      ];
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    const proxy = createModelProxy({
      tokens,
      apiKey: 'fake-key',
      upstream: 'http://model.example.test',
      fetch: model,
      trace: (_token, claims, report) => recordTrace(app.sql, claims, report),
      record: (_token, claims, report) => recordUsage(app.sql, claims, report),
    });
    const http = httpNotesModel(
      'http://retainer.example.test',
      tokens,
      options.model,
      undefined,
      (input, init) => proxy(new Request(input, init), '/v1/messages'),
    );
    const worker = new RecordingNotesWorker(app.sql, http, options);
    if (!job) throw new Error('notes not dispatched');
    await Promise.all([worker.run(job), worker.run(job)]);
    expect(model).toHaveBeenCalledTimes(1);
    const system = JSON.parse(String(model.mock.calls[0]?.[1]?.body)).system[0].text;
    expect(system).toMatch(/exact label from the transcript/);
    expect(system).toMatch(/exact supplied person key/);
    expect(system).toMatch(/identify it as prior context/);
    const owner = await app.request(`/v1/recordings/${id}`, { key: h.keys.editor });
    expect(owner.body.aiNotes).toMatchObject({
      status: 'ready',
      text: answer.notes,
      people: [expect.any(String)],
    });
    expect(owner.body.speakers.speaker_0.recordId).toBe(owner.body.aiNotes.people[0]);
    const list = await app.request('/v1/recordings', { key: h.keys.editor });
    expect(
      list.body.recordings.find((recording: { id: string }) => recording.id === id).aiNotes,
    ).toEqual({ status: 'ready' });
    const viewer = await app.request(`/v1/recordings/${id}`, { key: h.keys.viewer });
    expect(viewer.body.aiNotes).toEqual({ status: 'ready' });
    const after = await app.request(`/v1/events/${event}`, { key: h.keys.viewer });
    expect(after.body.event).toMatchObject({ title: answer.title, summary: answer.summary });
    expect(after.body.event.participants.matched).toHaveLength(1);
    const cited = await app.request(`/v1/events/${event}/claims`, { key: h.keys.viewer });
    expect(cited.body.facts.map((fact: { content: string }) => fact.content).sort()).toEqual(
      answer.facts.map((fact) => fact.text).sort(),
    );
  });

  it('creates only the participating calendar guest and supplies the first notes to the next meeting', async () => {
    const h = await fixture();
    const guest = 'riley@example.test';
    const absent = 'absent@example.test';
    const room = 'room@example.test';
    const entry = await app.request('/v1/objects/calendarEntry/upsert', {
      key: h.keys.admin,
      body: {
        values: {
          title: 'Pilot planning',
          startsAt: '2026-11-25T10:00:00Z',
          endsAt: '2026-11-25T11:00:00Z',
        },
      },
    });
    expect(entry.status).toBe(201);
    const installation = randomUUID();
    const calendar = randomUUID();
    const invitations = [
      { email: guest, name: 'Riley Smith', role: 'guest', response: 'accepted' },
      { email: absent, name: 'Invited Guest', role: 'guest', response: 'accepted' },
      { email: room, name: 'Conference Room', role: 'guest', resource: true },
    ];
    const actor = db.owner.json({ type: 'user', id: 'dana' });
    await db.owner`insert into extension_installations
      (id,workspace_id,registration_id,version,release_digest,granted_actor,granted_scopes,created_by,state)
      values (${installation},${h.workspace.id},${GOOGLE_CALENDAR_REGISTRATION_ID},
        '1.0.0',${'a'.repeat(64)},'integration','["read"]',${actor},'active')`;
    await db.owner`insert into calendars (id,workspace_id,kind,name,installation_id,resource_key,state)
      values (${calendar},${h.workspace.id},'resource','Test calendar',${installation},'test','active')`;
    await db.owner`insert into calendar_meetings (workspace_id,key,record_id)
      values (${h.workspace.id},'pilot-planning',${entry.body.id})`;
    await db.owner`insert into calendar_copies
      (workspace_id,calendar_id,source_item_id,meeting_key,observation,seen_at,state,details)
      values (${h.workspace.id},${calendar},'pilot-planning-copy','pilot-planning',1,now(),'live',
        ${db.owner.json({ entry: { participants: invitations } })})`;
    await db.owner`insert into event_links ${db.owner(
      invitations.map(({ email }, position) => ({
        workspace_id: h.workspace.id,
        event_id: entry.body.id,
        position,
        handle: email,
        role: 'participant',
        unmatched_reason: 'no_match',
        link: 'participant',
      })),
    )}`;
    const first = await h.log([], undefined, {
      calendarEntry: entry.body.id,
      startedAt: '2026-11-25T10:00:00Z',
    });
    const model = vi.fn<NotesModel>(async ({ context }) => {
      expect(context).toMatchObject({
        meeting: {
          calendar: { title: 'Pilot planning', guests: invitations },
          guests: [
            { key: 'g1', email: guest, name: 'Riley Smith' },
            { key: 'g2', email: absent, name: 'Invited Guest' },
          ],
        },
      });
      return {
        output: {
          ...answer,
          people: [
            ...answer.people,
            { guest: 'g2', tookPart: false, name: 'Invited Guest', company: null },
          ],
        },
        usage,
      };
    });
    const worker = new RecordingNotesWorker(app.sql, model, options);
    if (!first.job) throw new Error('notes not dispatched for first meeting');
    await worker.run(first.job);
    const initial = await app.request(`/v1/events/${first.event}`, { key: h.keys.viewer });
    expect(initial.body.event).toMatchObject({
      title: 'Pilot planning',
      participants: {
        matched: [expect.any(Object)],
        unmatched: [{ handle: absent }, { handle: room }],
      },
    });
    const firstRecording = await app.request(`/v1/recordings/${first.id}`, { key: h.keys.editor });
    const newPerson = firstRecording.body.aiNotes.people[0];
    expect(firstRecording.body.speakers.speaker_0.recordId).toBe(newPerson);
    const firstClaims = await app.request(`/v1/events/${first.event}/claims`, {
      key: h.keys.viewer,
    });
    expect(firstClaims.body.facts).toContainEqual(
      expect.objectContaining({
        content: answer.facts[0]?.text,
        record: newPerson,
        sources: [expect.objectContaining({ event: first.event })],
      }),
    );

    const followup = await h.log(guest, undefined, { startedAt: '2026-11-26T10:00:00Z' });
    model.mockImplementationOnce(async ({ context }) => {
      expect(context).toMatchObject({
        meeting: { guests: [] },
        records: [{ key: 'p1', facts: [{ text: answer.facts[0]?.text }] }],
        earlierMeetings: [{ title: 'Pilot planning', notes: answer.notes }],
      });
      return {
        output: {
          ...answer,
          notes: 'Prior meeting: launch was planned for June. No change today.',
          people: [],
          facts: [{ ...answer.facts[0], about: 'p1' }],
        },
        usage,
      };
    });
    if (!followup.job) throw new Error('notes not dispatched for follow-up');
    await worker.run(followup.job);
    const second = await app.request(`/v1/recordings/${followup.id}`, { key: h.keys.editor });
    expect(second.body.aiNotes).toMatchObject({
      status: 'ready',
      text: 'Prior meeting: launch was planned for June. No change today.',
    });
    expect(second.body.aiNotes.people).toBeUndefined();
    const secondClaims = await app.request(`/v1/events/${followup.event}/claims`, {
      key: h.keys.viewer,
    });
    expect(secondClaims.body.facts).toEqual([]);
  });

  it('honors the day cap without counting it as an attempt and stops immediately on refusal', async () => {
    const h = await fixture({ createGuests: false });
    const first = await h.log();
    const second = await h.log();
    if (!first.job || !second.job) throw new Error('notes not dispatched');
    const model = vi.fn(async () => {
      throw new NotesFailure('refused');
    });
    const worker = new RecordingNotesWorker(app.sql, model, { ...options, perDay: 1 });
    await Promise.all([worker.run(first.job), worker.run(second.job)]);
    expect(model).toHaveBeenCalledTimes(1);
    const rows = await db.owner`select notes_status,notes_error,notes_attempts from recordings
      where id in (${first.id},${second.id}) order by notes_status`;
    expect(rows).toEqual([
      { notes_status: 'failed', notes_error: 'refused', notes_attempts: 1 },
      { notes_status: 'pending', notes_error: null, notes_attempts: 0 },
    ]);
  });

  it('derives the notes plan from workspace schema without spending model quota', async () => {
    const { workspace, keys } = await app.workspace();
    const plan = await app.request('/v1/recordings/settings/notes-plan', {
      key: keys.admin,
      body: {},
    });
    expect(plan.status).toBe(200);
    expect(plan.body).toMatchObject({
      fields: [{ label: 'Conversation', fieldLabel: 'Notes', workspaceBinding: true, options: [] }],
      contact: { label: 'Person' },
    });
    expect(
      await db.owner`select count from recording_notes_days where workspace_id=${workspace.id}`,
    ).toEqual([]);
  });

  it('retries timed-out calls twice and leaves the event intact when the third fails', async () => {
    const h = await fixture();
    const { id, event, job } = await h.log();
    if (!job) throw new Error('notes not dispatched');
    const original = await app.request(`/v1/events/${event}`, { key: h.keys.viewer });
    const transport = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) return reject(new Error('expected a call deadline'));
          if (signal.aborted) return reject(signal.reason);
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    const { tokens } = await testRunTokens();
    const model = httpNotesModel(
      'http://retainer.example.test',
      tokens,
      options.model,
      undefined,
      transport,
    );
    const worker = new RecordingNotesWorker(app.sql, model, { ...options, timeoutMs: 50 });

    let delivery = job;
    for (const delay of [60, 600]) {
      await worker.run(delivery);
      const [row] = await db.owner`select notes_status, lease_until,
        extract(epoch from due_at-clock_timestamp())::int as delay from recordings where id=${id}`;
      expect(row).toMatchObject({ notes_status: 'pending', lease_until: null });
      expect(row?.delay).toBeGreaterThan(delay - 5);
      expect(row?.delay).toBeLessThanOrEqual(delay);
      await db.owner`update recordings set due_at=clock_timestamp() where id=${id}`;
      await h.maintenance.tick();
      const retry = h.jobs.findLast((next) => next.id === id);
      if (!retry || retry.fence === delivery.fence) throw new Error('notes not reclaimed');
      delivery = retry;
    }

    await worker.run(delivery);
    expect(transport).toHaveBeenCalledTimes(3);
    const [row] = await db.owner`select notes_status,notes_error,notes_attempts,notes_answer
      from recordings where id=${id}`;
    expect(row).toEqual({
      notes_status: 'failed',
      notes_error: 'model',
      notes_attempts: 3,
      notes_answer: null,
    });
    const after = await app.request(`/v1/events/${event}`, { key: h.keys.viewer });
    expect(after.body.event).toEqual({
      ...original.body.event,
      recording: { ...original.body.event.recording, notesStatus: 'failed' },
    });
  });

  it('uses the logging-time field when a transcript arrives after a rebind', async () => {
    const h = await fixture({ createGuests: false });
    const started = await app.start(h.keys.editor);
    const id = started.body.recording.id as string;
    const [joined] = await db.owner<{ fence: string }[]>`update recordings set
      status='joined',transcript='pending',due_at=now() where id=${id} returning fence::text`;
    if (!joined) throw new Error('recording not joined');
    const schema = () => app.request('/v1/schema', { key: h.keys.admin });
    const oldField = (await schema()).body.workspaceBindings.current.conversation.notes
      .id as string;
    expect(await logRecording(app.sql, h.workspace.id, id, joined.fence, true)).toBe('logged');
    const racing = await app.start(h.keys.editor);
    const racingId = racing.body.recording.id as string;
    const [racingRow] = await db.owner<{ fence: string }[]>`update recordings set
      status='joined',transcript='off',due_at=now() where id=${racingId} returning fence::text`;
    if (!racingRow) throw new Error('racing recording not joined');
    const rebind = () =>
      app.request('/v1/schema/changes', {
        key: h.keys.admin,
        body: {
          workspaceBindings: {
            contact: { object: 'person', emails: 'emails', phones: 'phones' },
            conversation: { object: 'consultation', notes: 'laterNotes' },
          },
          operations: [
            {
              op: 'create_object',
              object: {
                class: 'event',
                nameSingular: 'consultation',
                namePlural: 'consultations',
                labelSingular: 'Consultation',
                labelPlural: 'Consultations',
                fields: [{ name: 'laterNotes', label: 'Later notes', type: 'text' }],
              },
            },
          ],
        },
      });
    const [changed, retried, raced] = await Promise.all([
      rebind(),
      logRecording(app.sql, h.workspace.id, id, joined.fence, true),
      logRecording(app.sql, h.workspace.id, racingId, racingRow.fence, true),
    ]);
    expect(changed.body.status, JSON.stringify(changed.body)).toBe('applied');
    expect(retried).toBe('moved');
    expect(raced).toBe('logged');
    const newField = (await schema()).body.workspaceBindings.current.conversation.notes.id;
    const [raceResult] = await db.owner`select o.name_singular, r.notes_field_id
      from recordings r join records e on e.id=r.event_id join object_types o on o.id=e.object_type_id
      where r.id=${racingId}`;
    expect([
      { name_singular: 'conversation', notes_field_id: oldField },
      { name_singular: 'consultation', notes_field_id: newField },
    ]).toContainEqual(raceResult);
    await inWorkspace(app.sql, h.workspace.id, async (tx) => {
      const [row] = await tx<RecordingRow[]>`update recordings set transcript='ready',
        turns='[{"speaker":"speaker_0","startMs":0,"text":"Launch in June."}]'
        where id=${id} returning *`;
      if (!row) throw new Error('missing recording');
      await storeLateTranscript(tx, h.workspace.id, row, true);
    });
    await h.maintenance.tick();
    const job = h.jobs.find((candidate) => candidate.id === id);
    if (!job) throw new Error('notes not enqueued');
    await new RecordingNotesWorker(
      app.sql,
      async () => ({
        output: { notes: answer.notes },
        usage,
      }),
      options,
    ).run(job);
    const [recording] = await db.owner`select event_id, notes_field_id, notes_status
      from recordings where id=${id}`;
    expect(recording).toMatchObject({
      event_id: expect.any(String),
      notes_field_id: oldField,
      notes_status: 'ready',
    });
    const event = await app.request(`/v1/events/${recording?.event_id}`, { key: h.keys.admin });
    expect(event.body.fields.notes).toBe(answer.notes);
    expect(event.body.fields.laterNotes ?? null).toBeNull();
    const next = await h.log([]);
    const [nextRecording] =
      await db.owner`select notes_field_id from recordings where id=${next.id}`;
    expect(nextRecording?.notes_field_id).toBe(newField);
    expect(next.event).not.toBe(recording?.event_id);
  });

  it('reuses a checked answer after publication rolls back and the lease is reclaimed', async () => {
    const h = await fixture();
    const { id, job } = await h.log();
    if (!job) throw new Error('notes not dispatched');
    const model = vi.fn(async () => ({ output: answer, usage }));
    const worker = new RecordingNotesWorker(app.sql, model, options);
    await db.owner.unsafe(`
      create function fail_notes_write() returns trigger language plpgsql as $$
      begin raise exception 'simulated rollback' using errcode='40001'; end $$;
      create trigger fail_notes_write before update on recordings for each row
      when (new.notes_status='ready') execute function fail_notes_write();
    `);
    try {
      await expect(worker.run(job)).rejects.toThrow('simulated rollback');
      const [row] = await db.owner`select notes_status,notes_answer from recordings where id=${id}`;
      expect(row).toMatchObject({
        notes_status: 'pending',
        notes_answer: { answer: { notes: answer.notes } },
      });
      const people =
        await db.owner`select record_id from record_identifiers where workspace_id=${h.workspace.id} and kind='email'`;
      expect(people).toEqual([]);
    } finally {
      await db.owner.unsafe(
        'drop trigger fail_notes_write on recordings; drop function fail_notes_write()',
      );
    }
    await db.owner`update recordings set due_at=now() where id=${id}`;
    await h.maintenance.tick();
    const retry = h.jobs.findLast((next) => next.id === id);
    if (!retry || retry.fence === job.fence) throw new Error('notes not reclaimed');
    await worker.run(retry);
    expect(model).toHaveBeenCalledTimes(1);
    expect(
      (await app.request(`/v1/recordings/${id}`, { key: h.keys.editor })).body.aiNotes.status,
    ).toBe('ready');
  });

  it('rejects uniqueness on the bound contact label', async () => {
    const h = await fixture();
    const changed = await app.request('/v1/schema/changes', {
      key: h.keys.admin,
      body: {
        operations: [{ op: 'update_field', object: 'person', field: 'name', isUnique: true }],
      },
    });
    expect(changed.status).toBe(422);
    expect(changed.body.error.details.issues).toContainEqual(
      expect.objectContaining({
        path: 'person.name',
      }),
    );
  });

  it('drops an in-flight answer after the event is deleted', async () => {
    const h = await fixture();
    const { id, event, job } = await h.log();
    if (!job) throw new Error('notes not dispatched');

    let markStarted!: () => void;
    let respond!: (value: { output: unknown; usage: typeof usage }) => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const response = new Promise<{ output: unknown; usage: typeof usage }>((resolve) => {
      respond = resolve;
    });
    const worker = new RecordingNotesWorker(
      app.sql,
      async () => {
        markStarted();
        return response;
      },
      options,
    );
    const run = worker.run(job);
    await started;
    try {
      const deleted = await app.request(`/v1/events/${event}`, {
        key: h.keys.admin,
        method: 'DELETE',
      });
      expect(deleted.status).toBe(200);
    } finally {
      respond({ output: answer, usage });
      await run;
    }
    const [row] =
      await db.owner`select notes_status,notes_answer,notes_run from recordings where id=${id}`;
    expect(row).toEqual({ notes_status: 'off', notes_answer: null, notes_run: null });
  });

  it('drops an in-flight answer when an admin disables notes', async () => {
    const h = await fixture();
    const { id, job } = await h.log();
    if (!job) throw new Error('notes not dispatched');
    const worker = new RecordingNotesWorker(
      app.sql,
      async () => {
        const disabled = await app.request('/v1/recordings/settings', {
          key: h.keys.admin,
          method: 'PUT',
          body: { enabled: true, notes: { enabled: false } },
        });
        expect(disabled.status, JSON.stringify(disabled.body)).toBe(200);
        return { output: answer, usage };
      },
      options,
    );
    await worker.run(job);
    const [row] = await db.owner`select notes_status,notes_answer,notes_run,lease_until
      from recordings where id=${id}`;
    expect(row).toEqual({
      notes_status: 'off',
      notes_answer: null,
      notes_run: null,
      lease_until: null,
    });
  });

  it('releases an interrupted call for retry without counting it as a model failure', async () => {
    const h = await fixture();
    const { id, job } = await h.log();
    if (!job) throw new Error('notes not dispatched');
    const controller = new AbortController();
    const model = vi.fn(async (_input, signal: AbortSignal) => {
      controller.abort();
      signal.throwIfAborted();
      return { output: answer, usage };
    });
    const worker = new RecordingNotesWorker(app.sql, model, options);
    await worker.run(job, controller.signal);
    expect(model).toHaveBeenCalledOnce();
    const [row] = await db.owner`select notes_status,notes_attempts,lease_until from recordings
      where id=${id}`;
    expect(row).toEqual({ notes_status: 'pending', notes_attempts: 0, lease_until: null });
    const [quota] =
      await db.owner`select count from recording_notes_days where workspace_id=${h.workspace.id}`;
    expect(quota?.count).toBe(1);
    await h.maintenance.tick();
    const retry = h.jobs.findLast((next) => next.id === id);
    if (!retry || retry.fence === job.fence) throw new Error('notes not reclaimed');
    await worker.run(retry);
    const after = await app.request(`/v1/recordings/${id}`, { key: h.keys.editor });
    expect(after.body.aiNotes).toMatchObject({ status: 'ready', text: answer.notes });
  });

  it('stops pending notes when a restarted worker has no model', async () => {
    const h = await fixture();
    const { id, job } = await h.log();
    if (!job) throw new Error('notes not dispatched');
    await db.owner`update recordings set lease_until=clock_timestamp()-interval '1 second'
      where id=${id}`;
    const maintenance = new RecordingMaintenance(
      app.sql,
      db.connect({ role: 'retainer_executor' }),
      bytes.storage,
    );
    expect((await maintenance.tick()).errors).toBe(0);
    const recording = await app.request(`/v1/recordings/${id}`, { key: h.keys.editor });
    expect(recording.body.status).toBe('done');
    expect(recording.body.aiNotes).toEqual({ status: 'off' });
  });

  it.each(['before', 'during'] as const)(
    'reports a write failure when the notes field is deleted %s a call',
    async (when) => {
      const h = await fixture();
      const { id, job } = await h.log();
      if (!job) throw new Error('notes not dispatched');
      async function dropField() {
        const removed = await app.request('/v1/schema/changes', {
          key: h.keys.admin,
          body: {
            workspaceBindings: {
              contact: { object: 'person', emails: 'emails', phones: 'phones' },
              conversation: { object: 'conversation', notes: 'replacementNotes' },
            },
            operations: [
              {
                op: 'create_field',
                object: 'conversation',
                field: { name: 'replacementNotes', label: 'Replacement notes', type: 'text' },
              },
              { op: 'delete_field', object: 'conversation', field: 'notes' },
            ],
          },
        });
        expect(removed.status, JSON.stringify(removed.body)).toBe(200);
        expect(removed.body.status).toBe('applied');
      }
      if (when === 'before') await dropField();
      const model = vi.fn(async () => {
        await dropField();
        return { output: answer, usage };
      });
      await new RecordingNotesWorker(app.sql, model, options).run(job);
      expect(model).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
      const recording = await app.request(`/v1/recordings/${id}`, { key: h.keys.editor });
      expect(recording.body.aiNotes).toEqual({ status: 'failed', error: 'write' });
    },
  );

  it('preserves a member’s title edit while the model is answering', async () => {
    const h = await fixture({ createGuests: false });
    const { event, job } = await h.log();
    if (!job) throw new Error('notes not dispatched');
    const worker = new RecordingNotesWorker(
      app.sql,
      async () => {
        const changed = await app.request(`/v1/records/${event}`, {
          key: h.keys.editor,
          method: 'PATCH',
          body: { values: { title: 'Member title' } },
        });
        expect(changed.status, JSON.stringify(changed.body)).toBe(200);
        return { output: answer, usage };
      },
      options,
    );
    await worker.run(job);
    const after = await app.request(`/v1/events/${event}`, { key: h.keys.editor });
    expect(after.body.event).toMatchObject({
      title: 'Member title',
      recording: { notesStatus: 'ready' },
    });
    expect(after.body.event.participants.matched).toEqual([]);
    const people =
      await db.owner`select record_id from record_identifiers where workspace_id=${h.workspace.id} and kind='email'`;
    expect(people).toEqual([]);
  });

  it('keeps a member’s notes edit without publishing a partial generated answer', async () => {
    const h = await fixture();
    const { id, event, job } = await h.log();
    if (!job) throw new Error('notes not dispatched');
    const worker = new RecordingNotesWorker(
      app.sql,
      async () => {
        const edited = await app.request(`/v1/records/${event}`, {
          key: h.keys.editor,
          method: 'PATCH',
          body: { values: { notes: 'Member’s notes.' } },
        });
        expect(edited.status, JSON.stringify(edited.body)).toBe(200);
        return { output: answer, usage };
      },
      options,
    );
    await worker.run(job);
    const recording = await app.request(`/v1/recordings/${id}`, { key: h.keys.editor });
    expect(recording.body.aiNotes).toEqual({ status: 'failed', error: 'write' });
    const [record] = await db.owner`select r.data->>f.key as notes from records r
      join fields f on f.object_type_id=r.object_type_id and f.name='notes' where r.id=${event}`;
    expect(record?.notes).toBe('Member’s notes.');
    const details = await app.request(`/v1/events/${event}`, { key: h.keys.viewer });
    expect(details.body.event.participants.matched).toEqual([]);
  });

  it('links both recordings to one guest when two workers create the same person', async () => {
    const h = await fixture();
    const email = `${randomUUID()}@example.test`;
    const first = await h.log(email);
    const second = await h.log(email);
    if (!first.job || !second.job) throw new Error('notes not dispatched');
    const worker = new RecordingNotesWorker(
      app.sql,
      async () => ({ output: answer, usage }),
      options,
    );
    await Promise.all([worker.run(first.job), worker.run(second.job)]);
    const rows =
      await db.owner`select record_id from event_links where event_id in (${first.event},${second.event}) and link='participant'`;
    expect(rows).toHaveLength(2);
    expect(rows[0]?.record_id).toEqual(expect.any(String));
    expect(rows[1]?.record_id).toBe(rows[0]?.record_id);
  });

  it('links a guest whose record was created while the model was answering', async () => {
    const h = await fixture();
    const email = 'riley@example.test';
    const { id, event, job } = await h.log(email);
    if (!job) throw new Error('notes not dispatched');
    let person: string | undefined;
    const worker = new RecordingNotesWorker(
      app.sql,
      async () => {
        const created = await app.request('/v1/objects/person/records', {
          key: h.keys.editor,
          body: { values: { name: { first: 'Riley' }, emails: { primary: email } } },
        });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        person = created.body.id;
        return { output: answer, usage };
      },
      options,
    );
    await worker.run(job);
    expect(person).toEqual(expect.any(String));
    const rows = await db.owner`select record_id from event_links where event_id=${event}
      and link='participant' and handle=${email}`;
    expect(rows).toEqual([{ record_id: person }]);
    const recording = await app.request(`/v1/recordings/${id}`, { key: h.keys.editor });
    expect(recording.body.aiNotes).toEqual({ status: 'ready', text: answer.notes });
  });

  it('uses only the original member’s private memory and uses none after an admin takes over', async () => {
    const h = await fixture();
    const accounts = startAccountsApp(db);
    const organization = await createOrganization(db.owner, { name: 'Notes privacy' });
    await db.owner`update workspaces set organization_id=${organization.id} where id=${h.workspace.id}`;
    const person = async (name: string, memo: string) => {
      const email = `${name.toLowerCase()}@notes.example.test`;
      const signedIn = await accounts.signIn({ email, name });
      await setOrganizationMember(db.owner, {
        organization: organization.id,
        email,
        role: 'admin',
      });
      const write = await accounts.v1('/v1/records/me/facts', {
        cookie: signedIn.cookie,
        workspace: h.workspace.id,
        method: 'POST',
        body: { text: memo },
      });
      expect(write.status).toBe(201);
      return signedIn.userId;
    };
    const original = await person('Quinn', 'I prefer bullet points');
    const admin = await person('Morgan', 'I prefer private handwritten notes');
    const recorder: Actor = { type: 'agent', id: 'recorder', name: 'Retainer Companion for Quinn' };
    const first = await h.log('morgan@notes.example.test', recorder);
    const transferred = await h.log();
    if (!first.job || !transferred.job) throw new Error('notes not dispatched');
    await db.owner`update recordings set recorded_by=${original},
      owner=case when id=${first.id} then ${original}::text else ${admin}::text end
      where id in (${first.id},${transferred.id})`;
    const seen: string[] = [];
    const worker = new RecordingNotesWorker(
      app.sql,
      async ({ context }) => {
        seen.push(JSON.stringify(context));
        return {
          output: {
            ...answer,
            facts: [
              { about: 'me', text: 'I prefer concise meeting notes.', quote: null, replaces: null },
            ],
          },
          usage,
        };
      },
      options,
    );
    await worker.run(first.job);
    await worker.run(transferred.job);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain('I prefer bullet points');
    expect(seen[0]).not.toContain('I prefer private handwritten notes');
    expect(seen[1]).not.toContain('I prefer bullet points');
    expect(seen[1]).not.toContain('I prefer private handwritten notes');
    const rows =
      await db.owner`select private_to_user from facts where content='I prefer concise meeting notes.'`;
    expect(rows).toEqual([{ private_to_user: original }]);
    const members = await db.owner`select record_id from event_links where event_id=${first.event}`;
    expect(members).toEqual([{ record_id: null }]);
    const [title] = await db.owner`select a.actor,a.value from field_assertions a join fields f
      on f.id=a.field_id where a.record_id=${first.event} and f.core_role='title' and a.status='active'`;
    expect(title).toEqual({ actor: recorder, value: answer.title });

    const interrupted = await h.log();
    if (!interrupted.job) throw new Error('notes not dispatched');
    await db.owner`update recordings set recorded_by=${original},owner=${original}
      where id=${interrupted.id}`;
    const revoke = vi.fn<NotesModel>(async ({ context }) => {
      expect(JSON.stringify(context)).toContain('I prefer bullet points');
      await setOrganizationMember(db.owner, {
        organization: organization.id,
        email: 'quinn@notes.example.test',
        role: 'member',
      });
      return { output: answer, usage };
    });
    await new RecordingNotesWorker(app.sql, revoke, options).run(interrupted.job);
    expect(revoke).toHaveBeenCalledOnce();
    const [afterRemoval] = await db.owner`select notes_status,notes_answer from recordings
      where id=${interrupted.id}`;
    expect(afterRemoval).toEqual({ notes_status: 'pending', notes_answer: null });
    await h.maintenance.tick();
    const reclaimed = h.jobs.findLast((next) => next.id === interrupted.id);
    if (!reclaimed || reclaimed.fence === interrupted.job.fence)
      throw new Error('notes not reclaimed');
    await worker.run(reclaimed);
    expect(seen[2]).not.toContain('I prefer bullet points');
    const completed = await app.request(`/v1/recordings/${interrupted.id}/notes`, {
      key: h.keys.viewer,
    });
    expect(completed.body.status).toBe('ready');
  });

  it('does not dispatch when notes are disabled', async () => {
    const h = await fixture({ enabled: false });
    const logged = await h.log();
    expect(logged.job).toBeUndefined();
    expect(
      (await app.request(`/v1/recordings/${logged.id}`, { key: h.keys.editor })).body.aiNotes,
    ).toEqual({ status: 'off' });
    const loggedEvent = await app.request(`/v1/events/${logged.event}`, { key: h.keys.viewer });
    expect(loggedEvent.body.event.recording).toMatchObject({
      calendarEntry: null,
      durationMs: null,
    });
    expect(loggedEvent.body.event.recording).not.toHaveProperty('notesStatus');
  });
});
