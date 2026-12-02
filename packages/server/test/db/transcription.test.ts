import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CONTROL_ROLE, EXECUTOR_ROLE } from '../../src/config.js';
import { inWorkspace } from '../../src/db/tx.js';
import { MODEL_PROXY_PATH } from '../../src/extension-runtime/tokens.js';
import { turnsFromWords } from '../../src/model/speech.js';
import { readDelivery, verifySpeechSignature } from '../../src/recordings/delivery.js';
import type { RecordingRow } from '../../src/recordings/types.js';
import { RecordingMaintenance } from '../../src/worker/recordings.js';
import { audioSeconds, httpSpeechClient, Transcription } from '../../src/worker/transcription.js';
import { purgeDeletedWorkspaces } from '../../src/workspaces/deletion.js';
import { useTestDatabase } from '../helpers/db.js';
import { testRunTokens } from '../helpers/model.js';
import { recordingApp, startByteService } from '../helpers/recordings.js';

/**
 * The `transcribe` job against a fake ElevenLabs (recording spec §6.2,
 * §16.2): the speech route runs in the test app, the worker calls it over
 * HTTP with a speech token, and the fake counts every request it gets.
 */

const db = useTestDatabase();
const SECRET = 'whsec_test_secret';

type Job = { id: string; requestId: string; attempt: string; ready: boolean; deleted: boolean };
const fake = {
  jobs: [] as Job[],
  starts: 0,
  /** What the next starts do: answer, refuse, or take the job and drop the answer. */
  mode: 'answer' as 'answer' | 'refuse' | 'lose',
  deletes: [] as string[],
  /** Whether deletes fail, as a provider outage would. */
  failDeletes: false,
  words: [
    { text: 'Hello', start: 0.5, type: 'word', speaker_id: 'speaker_0' },
    { text: ' ', start: 0.9, type: 'spacing', speaker_id: 'speaker_0' },
    { text: 'there.', start: 1, type: 'word', speaker_id: 'speaker_0' },
    { text: '(laughs)', start: 1.5, type: 'audio_event', speaker_id: 'speaker_0' },
    { text: 'Hi', start: 2.25, type: 'word', speaker_id: 'speaker_1' },
    { text: ' ', start: 2.5, type: 'spacing', speaker_id: 'speaker_1' },
    { text: 'Dana.', start: 2.6, type: 'word', speaker_id: 'speaker_1' },
  ],
};
async function provider(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  const method = init?.method ?? 'GET';
  if (url.pathname === '/v1/speech-to-text' && method === 'POST') {
    fake.starts++;
    if (fake.mode === 'refuse') return Response.json({ detail: 'bad audio' }, { status: 422 });
    const form = init?.body as FormData;
    expect(form.get('model_id')).toBe('scribe_v3');
    expect(form.get('source_url')).toMatch(/^http/);
    expect(form.get('webhook_id')).toBe('wh_retainer');
    const attempt = JSON.parse(String(form.get('webhook_metadata'))).attempt;
    const job = {
      id: `tr_${randomUUID()}`,
      requestId: `req_${randomUUID()}`,
      attempt,
      ready: false,
      deleted: false,
    };
    fake.jobs.push(job);
    if (fake.mode === 'lose') throw new TypeError('fetch failed');
    return Response.json({ transcription_id: job.id, request_id: job.requestId });
  }
  const match = url.pathname.match(/^\/v1\/speech-to-text\/transcripts\/(.+)$/);
  if (match) {
    const id = decodeURIComponent(match[1] as string);
    const job = fake.jobs.find((j) => j.id === id || j.requestId === id);
    if (method === 'DELETE') {
      if (fake.failDeletes) return Response.json({ detail: 'unavailable' }, { status: 503 });
      fake.deletes.push(id);
      if (!job?.ready) return new Response('', { status: 404 });
      job.deleted = true;
      return Response.json({});
    }
    if (!job?.ready || job.deleted) return Response.json({ detail: 'not found' }, { status: 404 });
    return Response.json({
      words: fake.words,
      language_code: 'en',
      speaker_names: { speaker_0: 'Eli', speaker_1: 'Dana' },
      audio_duration_secs: 16,
    });
  }
  return new Response('unexpected', { status: 500 });
}

let bytes: Awaited<ReturnType<typeof startByteService>>;
let t: Awaited<ReturnType<typeof recordingApp>>;
let worker: RecordingMaintenance;
let transcriber: Transcription;
let tokens: Awaited<ReturnType<typeof testRunTokens>>['tokens'];
beforeAll(async () => {
  bytes = await startByteService();
  ({ tokens } = await testRunTokens());
  t = await recordingApp(
    db,
    bytes.storage,
    { transcription: true },
    {
      runTokens: tokens,
      speech: {
        apiKey: 'xi_test',
        upstream: 'https://speech.test/',
        webhookId: 'wh_retainer',
        fetch: provider as typeof fetch,
      },
      speechWebhookSecret: SECRET,
    },
  );
  const client = httpSpeechClient(
    `http://retainer.test${MODEL_PROXY_PATH}`,
    tokens,
    t.inProcessFetch,
  );
  transcriber = new Transcription(t.sql, bytes.storage, client);
  worker = new RecordingMaintenance(
    t.sql,
    db.connect({ role: 'retainer_executor' }),
    bytes.storage,
    {
      transcriber,
    },
  );
});
afterAll(() => bytes.close());
beforeEach(() => {
  fake.mode = 'answer';
});

const read = async (key: string, id: string) =>
  (await t.request(`/v1/recordings/${id}`, { key })).body;
const attempts = (id: string) =>
  db.owner<
    {
      id: string;
      state: string;
      provider_id: string | null;
      request_id: string | null;
      delete_due_at: Date | null;
    }[]
  >`
    select * from transcription_attempts where recording_id=${id} order by created_at`;
/** Makes the recording due now and runs a pass. */
async function pass(id: string) {
  await db.owner`update recordings set due_at=now(),lease_until=null where id=${id}`;
  await worker.tick();
}
function sign(body: string, at = Math.floor(Date.now() / 1000)) {
  return `t=${at},v0=${createHmac('sha256', SECRET).update(`${at}.${body}`).digest('hex')}`;
}
async function deliver(job: Job, header?: string) {
  const body = JSON.stringify({
    type: 'speech_to_text_transcription',
    data: { request_id: job.requestId, webhook_metadata: JSON.stringify({ attempt: job.attempt }) },
  });
  return t.app.request('/hooks/speech', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'elevenlabs-signature': header ?? sign(body) },
    body,
  });
}
const audio = () => [randomBytes(40), randomBytes(30)];

describe('transcription (§6.2)', () => {
  it('starts once, waits, takes the delivery as a hint, logs the turns and deletes the copy', async () => {
    const { keys } = await t.workspace();
    const before = fake.starts;
    const { id } = await t.record(keys.editor, audio());
    await worker.tick();
    expect(await read(keys.editor, id)).toMatchObject({ status: 'joined', transcript: 'pending' });
    expect(fake.starts).toBe(before + 1);
    const job = fake.jobs.at(-1) as Job;
    expect((await attempts(id))[0]).toMatchObject({ state: 'sent', provider_id: job.id });
    // Still running: "not found" keeps it waiting, a minute later.
    await pass(id);
    const [waiting] = await db.owner`select due_at from recordings where id=${id}`;
    expect(waiting?.due_at.getTime()).toBeGreaterThan(Date.now() + 30_000);
    job.ready = true;
    expect((await deliver(job)).status).toBe(200);
    const [due] = await db.owner`select due_at from recordings where id=${id}`;
    expect(due?.due_at.getTime()).toBeLessThanOrEqual(Date.now());
    await worker.tick();
    await worker.tick();
    const done = await read(keys.editor, id);
    expect(done).toMatchObject({ status: 'done', transcript: 'ready' });
    expect(fake.starts).toBe(before + 1);
    // Turns use the provider's labels; its guessed names are stored apart.
    const [row] =
      await db.owner`select turns,provider_speaker_names,language from recordings where id=${id}`;
    expect(row?.turns).toEqual([
      { speaker: 'speaker_0', startMs: 500, text: 'Hello there.' },
      { speaker: 'speaker_1', startMs: 2250, text: 'Hi Dana.' },
    ]);
    expect(row?.provider_speaker_names).toEqual({ speaker_0: 'Eli', speaker_1: 'Dana' });
    expect(row?.language).toBe('en');
    const content = await t.request(`/v1/events/${done.eventId}/content`, { key: keys.viewer });
    expect(content.body.parts.map((p: { text: string }) => p.text)).toEqual([
      '[00:00:00] Speaker 1: Hello there.\n[00:00:02] Speaker 2: Hi Dana.',
    ]);
    // The provider's copy is deleted on the next pass.
    await worker.tick();
    expect(job.deleted).toBe(true);
    expect((await attempts(id))[0]).toMatchObject({ state: 'done', delete_due_at: null });
  });

  it('never sends again after a lost answer; the delivery brings the ID', async () => {
    const { keys } = await t.workspace();
    fake.mode = 'lose';
    const before = fake.starts;
    const { id } = await t.record(keys.editor, audio());
    await worker.tick();
    fake.mode = 'answer';
    expect((await attempts(id))[0]).toMatchObject({ state: 'unknown', provider_id: null });
    await pass(id);
    await pass(id);
    expect(fake.starts).toBe(before + 1);
    const job = fake.jobs.at(-1) as Job;
    job.ready = true;
    await deliver(job);
    expect((await attempts(id))[0]).toMatchObject({ request_id: job.requestId });
    await worker.tick();
    await worker.tick();
    expect(await read(keys.editor, id)).toMatchObject({ status: 'done', transcript: 'ready' });
    expect(fake.starts).toBe(before + 1);
  });

  it('tries a refused start three times, then fails; Try again starts afresh', async () => {
    const { keys } = await t.workspace();
    fake.mode = 'refuse';
    const { id } = await t.record(keys.editor, audio());
    await worker.tick();
    await pass(id);
    await pass(id);
    expect(await read(keys.editor, id)).toMatchObject({
      status: 'failed',
      error: 'transcription_failed',
      audio: { erased: false },
    });
    fake.mode = 'answer';
    const retried = await t.request(`/v1/recordings/${id}/retry`, {
      key: keys.editor,
      method: 'POST',
    });
    expect(retried.status, JSON.stringify(retried.body)).toBe(200);
    await worker.tick();
    expect(await read(keys.editor, id)).toMatchObject({ status: 'joined', transcript: 'pending' });
    expect((await attempts(id)).at(-1)).toMatchObject({ state: 'sent' });
  });

  it('fails after 6 hours; a late delivery only queues the delete', async () => {
    const { keys } = await t.workspace();
    const { id } = await t.record(keys.editor, audio());
    await worker.tick();
    const job = fake.jobs.at(-1) as Job;
    await db.owner`update transcription_attempts set created_at=now()-interval '7 hours' where recording_id=${id}`;
    await pass(id);
    expect(await read(keys.editor, id)).toMatchObject({
      status: 'failed',
      error: 'transcription_failed',
    });
    job.ready = true;
    await db.owner`update transcription_attempts set delete_due_at=null where recording_id=${id}`;
    expect((await deliver(job)).status).toBe(200);
    const [attempt] = await attempts(id);
    expect(attempt?.state).toBe('failed');
    expect(attempt?.delete_due_at).not.toBeNull();
    expect((await read(keys.editor, id)).status).toBe('failed');
  });

  it('stores the text of a recording logged without it, when Transcribe runs later', async () => {
    const { keys } = await t.workspace();
    fake.mode = 'refuse';
    const { id } = await t.record(keys.editor, audio());
    await worker.tick();
    await pass(id);
    await pass(id);
    fake.mode = 'answer';
    const logged = await t.request(`/v1/recordings/${id}/log`, {
      key: keys.editor,
      method: 'POST',
    });
    expect(logged.status, JSON.stringify(logged.body)).toBe(200);
    await worker.tick();
    const done = await read(keys.editor, id);
    expect(done).toMatchObject({ status: 'done', transcript: 'failed' });
    const transcribe = await t.request(`/v1/recordings/${id}/transcribe`, {
      key: keys.editor,
      method: 'POST',
    });
    expect(transcribe.status, JSON.stringify(transcribe.body)).toBe(200);
    await worker.tick();
    (fake.jobs.at(-1) as Job).ready = true;
    await pass(id);
    expect(await read(keys.editor, id)).toMatchObject({ status: 'done', transcript: 'ready' });
    const content = await t.request(`/v1/events/${done.eventId}/content`, { key: keys.editor });
    expect(content.body.parts[0].text).toContain('Speaker 2: Hi Dana.');
  });

  it("logs without text past the organization's monthly hours", async () => {
    const { workspace, keys } = await t.workspace();
    await db.owner`update organizations set limits='{"transcriptionHoursPerMonth":0}'
      where id=(select organization_id from workspaces where id=${workspace.id})`;
    const before = fake.starts;
    const { id } = await t.record(keys.editor, audio());
    await worker.tick();
    await worker.tick();
    expect(await read(keys.editor, id)).toMatchObject({ status: 'done', transcript: 'off' });
    expect(fake.starts).toBe(before);
    // Test workspaces share an organization: lift the cap for the tests after.
    await db.owner`update organizations set limits=null
      where id=(select organization_id from workspaces where id=${workspace.id})`;
  });
});

describe('naming speakers (§8.2)', () => {
  it('lists the speakers in get_event_content; name_speakers names them by record or name', async () => {
    const { keys } = await t.workspace();
    const { id } = await t.record(keys.editor, audio());
    await worker.tick();
    const [attempt] = await attempts(id);
    const job = fake.jobs.find((j) => j.attempt === attempt?.id) as Job;
    job.ready = true;
    await pass(id);
    await worker.tick();
    const done = await read(keys.editor, id);
    expect(done, JSON.stringify(done)).toMatchObject({ status: 'done', transcript: 'ready' });
    const { eventId } = done;
    const agent = await t.mcpClient(keys.agent);
    const before = await agent.call('get_event_content', { event: eventId });
    expect(before.body.speakers).toEqual([
      { speaker: 'speaker_0', label: 'Speaker 1', name: null, recordId: null },
      { speaker: 'speaker_1', label: 'Speaker 2', name: null, recordId: null },
    ]);
    const person = await t.request('/v1/objects/person/upsert', {
      key: keys.agent,
      body: { values: { name: { first: 'Dana', last: 'Levi' } }, ifMissing: 'create' },
    });
    expect(person.status, JSON.stringify(person.body)).toBe(201);
    const named = await agent.call('name_speakers', {
      event: eventId,
      speakers: { speaker_0: { name: 'Eli' }, speaker_1: { recordId: person.body.id } },
    });
    expect(named.body.speakers).toEqual([
      { speaker: 'speaker_0', label: 'Speaker 1', name: 'Eli', recordId: null },
      { speaker: 'speaker_1', label: 'Speaker 2', name: 'Dana Levi', recordId: person.body.id },
    ]);
    // The stored text keeps its labels; the provider's guess is never returned.
    const after = await agent.call('get_event_content', { event: eventId });
    expect(after.body.parts[0].text).toContain('Speaker 1: Hello there.');
    expect(JSON.stringify(after.body)).not.toContain('provider');
    const unknown = await agent.call('name_speakers', {
      event: eventId,
      speakers: { speaker_7: { name: 'Nobody' } },
    });
    expect(unknown.isError).toBe(true);
    const removed = await agent.call('name_speakers', {
      event: eventId,
      speakers: { speaker_0: null },
    });
    expect(removed.body.speakers[0]).toMatchObject({ name: null });
    // A viewer cannot name them.
    const viewer = await t.mcpClient(keys.viewer);
    expect(
      (
        await viewer.call('name_speakers', {
          event: eventId,
          speakers: { speaker_0: { name: 'X' } },
        })
      ).isError,
    ).toBe(true);
  });
});

describe('review fixes (§6.2, §10.1)', () => {
  const rowOf = async (id: string) =>
    (await db.owner<RecordingRow[]>`select * from recordings where id=${id}`)[0] as RecordingRow;

  it('sends nothing for a recording discarded after a worker claimed it', async () => {
    const { workspace, keys } = await t.workspace();
    fake.mode = 'refuse';
    const { id } = await t.record(keys.editor, audio());
    await worker.tick();
    fake.mode = 'answer';
    const claimed = await rowOf(id);
    expect(claimed).toMatchObject({ status: 'joined', attempt_id: null });
    const discarded = await t.request(`/v1/recordings/${id}`, {
      key: keys.editor,
      method: 'DELETE',
    });
    expect(discarded.body.status).toBe('discarded');
    const before = fake.starts;
    await transcriber.step(workspace.id, claimed);
    expect(fake.starts).toBe(before);
    expect((await attempts(id)).filter((a) => a.state !== 'refused')).toEqual([]);
  });

  it('leaves the current attempt alone when a worker lost its lease', async () => {
    const { workspace, keys } = await t.workspace();
    const { id } = await t.record(keys.editor, audio());
    await worker.tick();
    const stale = await rowOf(id);
    await db.owner`update recordings set fence=fence+1 where id=${id}`;
    await transcriber.step(workspace.id, stale);
    const [attempt] = await attempts(id);
    expect(attempt).toMatchObject({ state: 'sent', delete_due_at: null });
    expect((await rowOf(id)).attempt_id).toBe(attempt?.id);
  });

  it('keeps polling a sent attempt after the audio is erased', async () => {
    const { workspace, keys } = await t.workspace();
    const { id } = await t.record(keys.editor, audio());
    await worker.tick();
    const [attempt] = await attempts(id);
    await db.owner`update recordings set audio_key=null,audio_erased_at=now() where id=${id}`;
    const job = fake.jobs.find((j) => j.attempt === attempt?.id) as Job;
    job.ready = true;
    await transcriber.step(workspace.id, await rowOf(id));
    expect((await rowOf(id)).transcript).toBe('ready');
  });

  it('writes no attempt when signing the audio address fails', async () => {
    const { workspace, keys } = await t.workspace();
    fake.mode = 'refuse';
    const { id } = await t.record(keys.editor, audio());
    await worker.tick();
    fake.mode = 'answer';
    const failing = Object.assign(Object.create(bytes.storage), {
      downloadLong: async () => {
        throw new Error('no credentials');
      },
    });
    const client = httpSpeechClient(
      `http://retainer.test${MODEL_PROXY_PATH}`,
      tokens,
      t.inProcessFetch,
    );
    const broken = new Transcription(t.sql, failing, client);
    await expect(broken.step(workspace.id, await rowOf(id))).rejects.toThrow('no credentials');
    expect((await attempts(id)).filter((a) => a.state !== 'refused')).toEqual([]);
    expect((await rowOf(id)).attempt_id).toBeNull();
  });

  it('charges a recording with no saved length by its size, and the measured length after', async () => {
    const { keys } = await t.workspace();
    const { id } = await t.record(keys.editor, [randomBytes(40_000)], {});
    await db.owner`update recordings set duration_ms=null where id=${id}`;
    await worker.tick();
    const [sent] = await db.owner<{ audio_seconds: number }[]>`
      select audio_seconds from transcription_attempts where recording_id=${id}`;
    expect(sent?.audio_seconds).toBe(5);
    (fake.jobs.at(-1) as Job).ready = true;
    await pass(id);
    const [done] = await db.owner<{ audio_seconds: number }[]>`
      select audio_seconds from transcription_attempts where recording_id=${id}`;
    expect(done?.audio_seconds).toBe(16);
  });

  it('charges the sealed length, unless the size is more than a plausible bitrate allows', () => {
    const webm = 'audio/webm';
    // An honest hour is charged an hour, at 64 or 128 kbit/s.
    expect(
      audioSeconds({ duration_ms: 3_600_000, audio_bytes: 28_800_000, media_type: webm }),
    ).toBe(3600);
    expect(
      audioSeconds({ duration_ms: 3_600_000, audio_bytes: 57_600_000, media_type: 'audio/mpeg' }),
    ).toBe(3600);
    // So is 20 minutes of CD-quality WAV.
    expect(
      audioSeconds({ duration_ms: 1_200_000, audio_bytes: 211_680_000, media_type: 'audio/wav' }),
    ).toBe(1200);
    // Nor are a 30-minute 1 Mbit/s MP4 video and an 800 kbit/s FLAC.
    expect(
      audioSeconds({ duration_ms: 1_800_000, audio_bytes: 225_000_000, media_type: 'video/mp4' }),
    ).toBe(1800);
    expect(
      audioSeconds({ duration_ms: 1_800_000, audio_bytes: 180_000_000, media_type: 'audio/flac' }),
    ).toBe(1800);
    // A length sealed shorter than the size allows: charged at 320 kbit/s.
    expect(
      audioSeconds({ duration_ms: 1000, audio_bytes: 300 * 1024 * 1024, media_type: webm }),
    ).toBe(7865);
  });

  it('counts no refused attempt against the cap, and admits one of two racing recordings', async () => {
    const { workspace, keys } = await t.workspace();
    const org = db.owner`(select organization_id from workspaces where id=${workspace.id})`;
    try {
      fake.mode = 'refuse';
      const refused = await t.record(keys.editor, audio());
      await worker.tick();
      await pass(refused.id);
      await pass(refused.id);
      expect((await read(keys.editor, refused.id)).error).toBe('transcription_failed');
      fake.mode = 'answer';
      // One hour a month; each recording is 40 minutes.
      const used = await db.owner<{ n: string }[]>`
        select coalesce(sum(a.audio_seconds),0)::text as n from transcription_attempts a
        join workspaces w on w.id=a.workspace_id where w.organization_id=${org}
          and (a.state='sending' or a.sent_at is not null) and a.created_at>=date_trunc('month',now())`;
      await db.owner`update organizations set limits=${db.owner.json({ transcriptionHoursPerMonth: 1 })}
        where id=${org}`;
      const already = Number(used[0]?.n ?? 0);
      const second = await t.workspace();
      const one = await t.record(keys.editor, audio());
      const two = await t.record(second.keys.editor, audio());
      await db.owner`update recordings set duration_ms=${(3600 - already - 1200) * 1000}
        where id in (${one.id},${two.id})`;
      const other = new RecordingMaintenance(
        t.sql,
        db.connect({ role: 'retainer_executor' }),
        bytes.storage,
        { transcriber },
      );
      await Promise.all([worker.tick(), other.tick()]);
      await Promise.all([worker.tick(), other.tick()]);
      const states = [
        (await read(keys.editor, one.id)).transcript,
        (await read(second.keys.editor, two.id)).transcript,
      ].sort();
      expect(states).toEqual(['off', 'pending']);
    } finally {
      await db.owner`update organizations set limits=null where id=${org}`;
    }
  });

  it('hides the transcript of a deleted event from its recorder and admins', async () => {
    const { keys } = await t.workspace();
    const { id } = await t.record(keys.editor, audio());
    await worker.tick();
    (fake.jobs.at(-1) as Job).ready = true;
    await pass(id);
    await worker.tick();
    const { eventId } = await read(keys.editor, id);
    expect((await t.request(`/v1/recordings/${id}/transcript`, { key: keys.editor })).status).toBe(
      200,
    );
    await t.request(`/v1/events/${eventId}`, { key: keys.admin, method: 'DELETE' });
    for (const key of [keys.editor, keys.admin])
      expect((await t.request(`/v1/recordings/${id}/transcript`, { key })).status).toBe(404);
  });

  it('refuses a speech token used for another call or target', async () => {
    const claims = {
      workspaceId: randomUUID(),
      recordingId: randomUUID(),
      attemptId: randomUUID(),
    };
    const post = async (
      path: string,
      call: 'start' | 'result' | 'delete',
      target: string,
      body: unknown,
    ) =>
      t.app.request(`${MODEL_PROXY_PATH}/speech${path}`, {
        method: 'POST',
        headers: { 'x-api-key': await tokens.issueSpeech({ ...claims, call, target }) },
        body: JSON.stringify(body),
      });
    expect((await post('/delete', 'result', 'tr_a', { providerId: 'tr_a' })).status).toBe(403);
    expect((await post('/delete', 'delete', 'tr_a', { providerId: 'tr_b' })).status).toBe(403);
    expect(
      (
        await post('/start', 'start', 'f'.repeat(64), {
          audioUrl: 'https://x.test/a',
          mediaType: 'audio/webm',
        })
      ).status,
    ).toBe(403);
  });

  it('answers the definer functions only for the workspace in scope', async () => {
    const a = await t.workspace();
    const b = await t.workspace();
    const [row] = await inWorkspace(
      t.sql,
      a.workspace.id,
      (tx) =>
        tx<
          { writer: boolean }[]
        >`select retainer_recording_writer(${b.workspace.id},'key:eli') as writer`,
    );
    expect(row?.writer).toBe(false);
    const allowance = await inWorkspace(
      t.sql,
      a.workspace.id,
      (tx) => tx`select * from retainer_transcription_allowance(${b.workspace.id})`,
    );
    expect(allowance).toHaveLength(0);
  });
});

describe('a workspace removed for good (§11)', () => {
  it('still deletes the provider’s copy of a transcript under way, then forgets it', async () => {
    const { workspace, keys } = await t.workspace();
    const { id } = await t.record(keys.editor, audio());
    await worker.tick();
    const [attempt] = await attempts(id);
    expect(attempt?.state).toBe('sent');
    const providerId = attempt?.provider_id as string;
    // Sent before the deletion was scheduled, as it would be.
    await db.owner`update transcription_attempts set created_at=now()-interval '9 days',
      sent_at=now()-interval '9 days' where id=${attempt?.id as string}`;
    await db.owner`update workspaces set deletion_scheduled_at=now()-interval '8 days'
      where id=${workspace.id}`;
    const control = db.connect({ role: CONTROL_ROLE, max: 2 });
    try {
      expect((await purgeDeletedWorkspaces(control)).purged).toBeGreaterThanOrEqual(1);
    } finally {
      await control.end();
    }
    expect(await attempts(id)).toEqual([]);
    const owed = () =>
      db.owner<{ provider_id: string; due_at: Date; final_after: Date }[]>`
        select * from transcript_deletions where workspace_id=${workspace.id}`;
    expect((await owed()).map((o) => o.provider_id)).toEqual([providerId]);
    fake.deletes = [];
    await worker.tick();
    expect(fake.deletes).toContain(providerId);
    // Once more a day after the removal (the job may still be running), then
    // forgotten.
    const waiting = await owed();
    expect(waiting).toHaveLength(1);
    expect(waiting[0]?.final_after.getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
    expect(waiting[0]?.due_at.getTime()).toBe(waiting[0]?.final_after.getTime());
    const job = fake.jobs.find((j) => j.id === providerId) as Job;
    job.ready = true;
    await db.owner`update transcript_deletions set due_at=now(),final_after=now()
      where workspace_id=${workspace.id}`;
    await worker.tick();
    expect(job.deleted).toBe(true);
    expect(await owed()).toEqual([]);
  });

  it('hands each owed delete to one worker at a time', async () => {
    for (let i = 0; i < 6; i++)
      await db.owner`insert into transcript_deletions(attempt_id,workspace_id,recording_id,provider_id,final_after)
        values (${randomUUID()},${randomUUID()},${randomUUID()},${`tr_race_${i}`},now())`;
    const executor = db.connect({ role: EXECUTOR_ROLE, max: 4 });
    const claim = () =>
      executor<{ provider_id: string }[]>`select * from retainer_claim_transcript_deletions()`;
    const claims = await Promise.all(Array.from({ length: 8 }, claim));
    const ids = claims.flat().map((r) => r.provider_id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id.startsWith('tr_race_'))).toHaveLength(6);
    // A claim held by another worker cannot be finished with a stale count.
    const [held] = await db.owner<{ attempt_id: string; tries: number }[]>`
      select attempt_id,tries from transcript_deletions where provider_id='tr_race_0'`;
    const [stale] = await executor<{ ok: boolean }[]>`select retainer_finish_transcript_deletion(
      ${held?.attempt_id as string}::uuid,${(held?.tries ?? 0) - 1}::int,true) as ok`;
    expect(stale?.ok).toBe(false);
    await executor.end();
    await db.owner`delete from transcript_deletions where provider_id like 'tr_race_%'`;
  });

  it('keeps the API’s connection away from every workspace’s owed deletes', async () => {
    await expect(t.sql`select * from retainer_claim_transcript_deletions()`).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      t.sql`select retainer_finish_transcript_deletion(${randomUUID()}::uuid,1,true)`,
    ).rejects.toThrow(/permission denied/);
  });

  it('waits for a delivery noting a request ID while the workspace is removed', async () => {
    const { workspace, keys } = await t.workspace();
    fake.mode = 'lose';
    const { id } = await t.record(keys.editor, audio());
    await worker.tick();
    fake.mode = 'answer';
    const [lost] = await attempts(id);
    expect(lost).toMatchObject({ provider_id: null, request_id: null });
    await db.owner`update workspaces set deletion_scheduled_at=now()-interval '8 days'
      where id=${workspace.id}`;
    const control = db.connect({ role: CONTROL_ROLE, max: 2 });
    let purge: Promise<unknown> | undefined;
    try {
      // The delivery's note holds the attempt while the removal starts.
      await db.owner.begin(async (tx) => {
        await tx`select retainer_note_transcription_request(${lost?.id as string}::uuid,'req_race')`;
        purge = purgeDeletedWorkspaces(control);
        await new Promise((r) => setTimeout(r, 300));
      });
      await purge;
    } finally {
      await control.end();
    }
    const [owed] = await db.owner<{ provider_id: string }[]>`
      select provider_id from transcript_deletions where attempt_id=${lost?.id as string}`;
    expect(owed?.provider_id).toBe('req_race');
  });

  it('keeps a request ID a delivery brings during the deletion grace period', async () => {
    const { workspace, keys } = await t.workspace();
    fake.mode = 'lose';
    const { id } = await t.record(keys.editor, audio());
    await worker.tick();
    fake.mode = 'answer';
    const [lost] = await attempts(id);
    expect(lost).toMatchObject({ provider_id: null, request_id: null });
    const job = fake.jobs.find((j) => j.attempt === lost?.id) as Job;
    await db.owner`update workspaces set deletion_scheduled_at=now()-interval '8 days'
      where id=${workspace.id}`;
    const body = JSON.stringify({
      data: { request_id: job.requestId, webhook_metadata: JSON.stringify({ attempt: lost?.id }) },
    });
    const hook = await t.app.request('/hooks/speech', {
      method: 'POST',
      headers: { 'elevenlabs-signature': sign(body) },
      body,
    });
    expect(hook.status).toBe(200);
    const control = db.connect({ role: CONTROL_ROLE, max: 2 });
    try {
      await purgeDeletedWorkspaces(control);
    } finally {
      await control.end();
    }
    const [owed] = await db.owner<{ provider_id: string }[]>`
      select provider_id from transcript_deletions where attempt_id=${lost?.id as string}`;
    expect(owed?.provider_id).toBe(job.requestId);
  });

  it('tries a failed delete again later', async () => {
    await db.owner`insert into transcript_deletions(attempt_id,workspace_id,recording_id,provider_id,final_after)
      values (${randomUUID()},${randomUUID()},${randomUUID()},'tr_unknown',now())`;
    fake.failDeletes = true;
    try {
      await worker.tick();
    } finally {
      fake.failDeletes = false;
    }
    const [row] = await db.owner<{ tries: number; due_at: Date; lease_until: Date | null }[]>`
      select * from transcript_deletions where provider_id='tr_unknown'`;
    expect(row).toMatchObject({ tries: 1, lease_until: null });
    expect(row?.due_at.getTime()).toBeGreaterThan(Date.now());
  });
});

describe('a delivery body (§6.2)', () => {
  it('refuses a chunked body past the limit, and checks multibyte bodies by their bytes', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ >= 17) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const big = await t.app.request('/hooks/speech', {
      method: 'POST',
      headers: { 'elevenlabs-signature': 't=1,v0=00' },
      body: stream,
      duplex: 'half',
    });
    expect(big.status).toBe(413);
    const body = JSON.stringify({ data: { request_id: 'r', webhook_metadata: { note: 'שלום' } } });
    const ok = await t.app.request('/hooks/speech', {
      method: 'POST',
      headers: { 'elevenlabs-signature': sign(body) },
      body,
    });
    expect(ok.status).toBe(200);
  });
});

describe('the delivery route (§6.2)', () => {
  it('refuses a bad or old signature, and accepts deliveries that are not ours', async () => {
    const body = JSON.stringify({
      data: { request_id: 'x', webhook_metadata: { attempt: randomUUID() } },
    });
    const post = (header: string, payload = body) =>
      t.app.request('/hooks/speech', {
        method: 'POST',
        headers: { 'elevenlabs-signature': header },
        body: payload,
      });
    expect((await post(sign(`${body} `))).status).toBe(401);
    expect((await post(sign(body, Math.floor(Date.now() / 1000) - 31 * 60))).status).toBe(401);
    expect((await post('')).status).toBe(401);
    expect((await post(sign(body))).status).toBe(200);
    const other = JSON.stringify({ data: { request_id: 'y', webhook_metadata: null } });
    expect((await post(sign(other), other)).status).toBe(200);
  });

  it('reads the attempt from metadata given as a string or an object', () => {
    const attempt = randomUUID();
    expect(
      readDelivery(
        JSON.stringify({
          data: { request_id: 'r', webhook_metadata: JSON.stringify({ attempt }) },
        }),
      ),
    ).toEqual({ attempt, requestId: 'r' });
    expect(readDelivery(JSON.stringify({ data: { webhook_metadata: { attempt } } }))).toEqual({
      attempt,
      requestId: null,
    });
    expect(readDelivery('{"data":{"webhook_metadata":{"other":1}}}')).toBeNull();
    expect(verifySpeechSignature('t=1,v0=zz', '{}', SECRET)).toBe(false);
  });

  it('answers the speech route only with a speech token', async () => {
    const path = `${MODEL_PROXY_PATH}/speech/result`;
    const none = await t.app.request(path, { method: 'POST', body: '{"providerId":"x"}' });
    expect(none.status).toBe(401);
    const { keys } = await t.workspace(false);
    const key = await t.app.request(path, {
      method: 'POST',
      headers: { 'x-api-key': keys.admin },
      body: '{"providerId":"x"}',
    });
    expect(key.status).toBe(401);
  });
});

describe('turns (§6.2)', () => {
  it("joins one speaker's words, skips sound tags, and keeps the label when a word has none", () => {
    expect(
      turnsFromWords([
        { text: 'A', start: 0, type: 'word', speaker_id: 'speaker_1' },
        { text: ' ', type: 'spacing' },
        { text: 'b', start: 0.4, type: 'word' },
        { text: '[music]', start: 1, type: 'audio_event', speaker_id: 'speaker_0' },
        { text: 'C', start: 2, type: 'word', speaker_id: 'speaker_0' },
      ]),
    ).toEqual([
      { speaker: 'speaker_1', startMs: 0, text: 'A b' },
      { speaker: 'speaker_0', startMs: 2000, text: 'C' },
    ]);
  });
});
