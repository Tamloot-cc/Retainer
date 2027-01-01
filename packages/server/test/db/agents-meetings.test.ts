import type { AgentTrigger } from '@retainer/shared';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { agentsGuide } from '../../src/agents/guide.js';
import { createApiKey } from '../../src/auth/keys.js';
import { inWorkspace } from '../../src/db/tx.js';
import { logEventFor } from '../../src/memory/service.js';
import { createRecord } from '../../src/records/service.js';
import { getSchema } from '../../src/schema/compiled.js';
import { type NotesJob, RecordingNotesWorker } from '../../src/worker/recording-notes.js';
import { RecordingMaintenance } from '../../src/worker/recordings.js';
import { codeWorld } from '../helpers/agent-code.js';
import { required } from '../helpers/agents.js';
import { useTestDatabase } from '../helpers/db.js';
import { granolaFixture } from '../helpers/granola.js';
import { people, recordingApp, startByteService } from '../helpers/recordings.js';

/** Work that a new meeting starts (docs/specs/agents-rebuild-step-5.md §4.5). */
vi.stubEnv('RETAINER_AGENTS', 'true');
const db = useTestDatabase();
let bytes: Awaited<ReturnType<typeof startByteService>>;
let granola: Awaited<ReturnType<typeof granolaFixture>>;
beforeAll(async () => {
  bytes = await startByteService();
  granola = await granolaFixture(db);
});
afterAll(async () => {
  await bytes.close();
  await granola.close();
});

/** The guide's recipe: it fills in whom the meeting was with, and contacts nobody. */
const CODE = required(
  [...agentsGuide.matchAll(/```ts\n([\s\S]+?)\n```/g)]
    .map(([, source]) => required(source))
    .find((source) => source.includes('fillCard')),
);

type World = Awaited<ReturnType<typeof codeWorld>>;
async function clinic(
  trigger: (typeId: string, keys: Map<string, string>) => AgentTrigger['on'],
  prepare?: (w: World) => Promise<unknown>,
) {
  const w = await codeWorld(db);
  await prepare?.(w);
  const schema = await inWorkspace(w.sql, w.workspaceId, (tx) => getSchema(tx, w.workspaceId));
  const meeting = required(schema.objectsByName.get('conversation'));
  const agent = await w.codeAgent(CODE, {
    tools: ['query_records', 'get_context', 'upsert_record', 'email_send'],
    triggers: [
      {
        name: 'meeting',
        on: trigger(
          meeting.id,
          new Map([...meeting.fieldsByName.values()].map(({ id, key }) => [String(id), key])),
        ),
        do: { routine: 'fillCard' },
        key: 'record',
      },
    ],
  });
  w.work();
  const person = async (email: string) =>
    (
      await createRecord(w.sql, w.caller, 'person', {
        name: { first: 'Dana', last: 'Levi' },
        emails: email,
      })
    ).id;
  const jobs = () =>
    w.owner<{ id: string; focus_record_id: string }[]>`select id,focus_record_id from jobs
      where plan_id=${agent.id}`;
  /** What started, each run to its end without a model. */
  async function settle() {
    await w.triggers.process(w.workspaceId);
    for (const { id } of await jobs()) {
      const session = await w.claim(id);
      if (session) await session.open();
    }
    return jobs();
  }
  return { ...w, person, jobs, settle };
}

it('an imported meeting starts it once, when it is created', async () => {
  const w = await clinic((objectTypeId) => ({
    kind: 'record_change',
    objectTypeId,
    operation: 'create',
  }));
  await w.person('attendee@example.com');
  const source = await granola.setup(false, w.workspaceId);
  await source.drain();
  const [job, ...others] = await w.settle();
  expect(others).toEqual([]);
  const done = await w.agents.getAssignment(w.caller, required(job).id);
  expect(done).toMatchObject({ state: 'done', outcome: 'Filled the card.' });
  const [claim] = await w.owner`select source_record_id from field_assertions
    where workspace_id=${w.workspaceId} and actor->>'type'='agent' and value='"Met"'`;
  expect(claim?.source_record_id).toBe(required(job).focus_record_id);
  // The same meeting read again starts nothing. One edited at its source comes as a new event.
  await source.sync();
  expect(await w.settle()).toHaveLength(1);
  source.setVersion(2);
  await source.sync();
  expect(await w.settle()).toHaveLength(2);
  expect(w.mail.requests).toEqual([]);
});

it('a recording starts it once, when its notes are written', async () => {
  const notesDispatched: NotesJob[] = [];
  const app = await recordingApp(db, bytes.storage, { notes: true });
  let key = '';
  let notesField = '';
  const w = await clinic(
    (objectTypeId, keys) => ({
      kind: 'record_change',
      objectTypeId,
      operation: 'update',
      fieldKey: required(keys.get(notesField)),
    }),
    async ({ workspaceId }) => {
      const input = { workspace: workspaceId, name: 'admin', ...people.admin };
      key = (await createApiKey(db.owner, { ...input, scopes: ['admin'] })).key;
      const plan = await app.request('/v1/recordings/settings/notes-plan', { key, body: {} });
      const saved = await app.request('/v1/recordings/settings', {
        key,
        method: 'PUT',
        body: { enabled: true, notes: { enabled: true, createGuests: false } },
      });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      notesField = saved.body.notes.fields[plan.body.fields[0].typeId];
    },
  );
  await w.person('riley@example.test');
  const maintenance = new RecordingMaintenance(
    app.sql,
    db.connect({ role: 'retainer_executor' }),
    bytes.storage,
    {
      notes: {
        available: () => true,
        dispatch: async (job) => {
          notesDispatched.push(job);
        },
      },
    },
  );
  const started = await app.start(key, { participants: [{ handle: 'riley@example.test' }] });
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  const { id } = started.body.recording;
  await db.owner`update recordings set status='joined',transcript='ready',due_at=now(),
    turns='[{"speaker":"speaker_0","startMs":0,"text":"See you in June."}]' where id=${id}`;
  expect((await maintenance.tick()).errors).toBe(0);
  // The meeting is there and its notes are not, so there is nothing to read yet.
  expect(await w.settle()).toEqual([]);

  const worker = new RecordingNotesWorker(
    app.sql,
    async () => ({
      output: {
        notes: '## Decision\nJune.',
        summary: 'They come in June.',
        title: 'First visit',
        speakers: [],
        people: [],
        facts: [],
      },
      usage: { input: 20, output: 10 },
    }),
    { model: 'claude-sonnet-5-6', perDay: 500, perMonth: 5000 },
  );
  const job = required(notesDispatched.find((dispatched) => dispatched.id === id));
  await Promise.all([worker.run(job), worker.run(job)]);
  const [work, ...others] = await w.settle();
  expect(others).toEqual([]);
  expect(await w.agents.getAssignment(w.caller, required(work).id)).toMatchObject({
    state: 'done',
    outcome: 'Filled the card.',
  });
  expect(w.mail.requests).toEqual([]);
});

it('an imported meeting with one new person creates them and shows on their timeline, also when it is edited', async () => {
  const w = await clinic((objectTypeId) => ({
    kind: 'record_change',
    objectTypeId,
    operation: 'create',
  }));
  const source = await granola.setup(false, w.workspaceId);
  await source.drain();
  const linked = () =>
    w.owner<{ event_id: string; record_id: string | null }[]>`select event_id,record_id
      from event_links where workspace_id=${w.workspaceId} and handle='attendee@example.com'
      order by event_id`;
  const [job] = await w.settle();
  expect(await w.agents.getAssignment(w.caller, required(job).id)).toMatchObject({
    outcome: 'Filled the card.',
  });
  const [first] = await linked();
  expect(first).toEqual({
    event_id: required(job).focus_record_id,
    record_id: expect.any(String),
  });
  source.setVersion(2);
  await source.sync();
  expect(await w.settle()).toHaveLength(2);
  const both = await linked();
  expect(both).toHaveLength(2);
  expect(new Set(both.map(({ record_id }) => record_id))).toEqual(new Set([first?.record_id]));
  expect(w.mail.requests).toEqual([]);
});

it('a meeting it cannot place goes to the team', async () => {
  const w = await clinic((objectTypeId) => ({
    kind: 'record_change',
    objectTypeId,
    operation: 'create',
  }));
  await logEventFor(w.sql, w.caller, {
    type: 'conversation',
    channel: 'zoom',
    occurredAt: '2026-12-01T09:00:00Z',
    title: 'Who is who',
    fields: {},
    participants: [{ handle: 'robin@example.test' }, { handle: 'kim@example.test' }],
    about: [],
  });
  const [job] = await w.settle();
  expect(await w.agents.getAssignment(w.caller, required(job).id)).toMatchObject({
    outcome: 'Left to the team.',
  });
  expect(w.mail.requests).toEqual([]);
});
