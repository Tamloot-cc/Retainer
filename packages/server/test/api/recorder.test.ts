import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { serve } from '@hono/node-server';
import { RetainerClient } from '@retainer/sdk';
import { GOOGLE_CALENDAR_REGISTRATION_ID, RECORDER_CLIENT_ID } from '@retainer/shared';
import { Hono } from 'hono';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { RUNTIME_ROLE, type Sql } from '../../src/db/client.js';
import { log } from '../../src/log.js';
import { RecallClient } from '../../src/recordings/recall.js';
import { FileMaintenance } from '../../src/worker/files.js';
import { RecordingMaintenance } from '../../src/worker/recordings.js';
import { Transcription } from '../../src/worker/transcription.js';
import {
  createOrganization,
  moveWorkspace,
  setOrganizationMember,
  setWorkspaceMember,
} from '../../src/workspaces/organizations.js';
import { type AccountsTestApp, ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { useTestDatabase } from '../helpers/db.js';
import { authorize, connect, consent, type Tokens, token } from '../helpers/oauth.js';
import { startByteService } from '../helpers/recordings.js';

const db = useTestDatabase();
const resource = `${ORIGIN}/recorder`;
const authorizeRecorder = {
  clientId: RECORDER_CLIENT_ID,
  redirectUri: 'http://127.0.0.1:42451/callback',
  resource,
  scope: 'recorder offline_access',
};
const secret = randomBytes(32);
const nextSecret = randomBytes(32);
const limits = { maxBytes: 10 * 1024 * 1024, quotaBytes: 20 * 1024 * 1024 };
const media = await readFile(new URL('../fixtures/audio/vbr.mp3', import.meta.url));

type Upload = {
  id: string;
  recordingId: string;
  uploadToken: string;
  correlation: string;
  state: 'pending' | 'complete' | 'failed';
  brokenMedia: boolean;
  deleteRefusals: number;
  deleted: boolean;
  poll?: () => Promise<Upload['state']>;
};

const uploads = new Map<string, Upload>();
let downloads = 0;
let loseNextAllocation = false;
let origin: string;
const vendor = new Hono();
const uploadPayload = (upload: Upload, state = upload.state) => ({
  id: upload.id,
  status: { code: state },
  recording_id: upload.recordingId,
  upload_token: upload.uploadToken,
});
vendor.use('/api/v1/*', async (c, next) =>
  c.req.header('authorization') === 'Token local-key' ? next() : c.body(null, 401),
);
vendor.post('/api/v1/sdk_upload/', async (c) => {
  const input = await c.req.json<{
    metadata: { retainer_recording_id: string };
    recording_config: unknown;
  }>();
  expect(input.recording_config).toMatchObject({
    video_mixed_mp4: null,
    audio_mixed_mp3: {},
    retention: { type: 'timed', hours: 24 },
  });
  const upload: Upload = {
    id: randomUUID(),
    recordingId: randomUUID(),
    uploadToken: randomUUID(),
    correlation: input.metadata.retainer_recording_id,
    state: 'pending',
    deleted: false,
    brokenMedia: false,
    deleteRefusals: 0,
  };
  uploads.set(upload.id, upload);
  if (loseNextAllocation) {
    loseNextAllocation = false;
    return c.body(null, 502);
  }
  return c.json(uploadPayload(upload), 201);
});
vendor.get('/api/v1/sdk_upload/:id/', async (c) => {
  const found = uploads.get(c.req.param('id'));
  if (!found) return c.body(null, 404);
  const state = found.poll ? await found.poll() : found.state;
  return c.json(uploadPayload(found, state));
});
vendor.get('/api/v1/recording/:id/', (c) => {
  const found = [...uploads.values()].find((u) => u.recordingId === c.req.param('id'));
  if (!found || found.deleted) return c.body(null, 404);
  return c.json({
    id: found.recordingId,
    status: { code: 'done' },
    title: 'Provider title',
    desktop_sdk_upload: { id: found.id },
    media_shortcuts: {
      audio_mixed: found.brokenMedia
        ? { status: { code: 'failed' } }
        : { status: { code: 'done' }, data: { download_url: `${origin}/media` } },
      participant_events: {
        status: { code: 'done' },
        data: {
          participants_download_url: `${origin}/attendees`,
          speaker_timeline_download_url: `${origin}/timeline`,
        },
      },
    },
  });
});
vendor.delete('/api/v1/recording/:id/', (c) => {
  const found = [...uploads.values()].find((u) => u.recordingId === c.req.param('id'));
  if (!found || found.deleted) return c.body(null, 404);
  if (found.deleteRefusals > 0) {
    found.deleteRefusals--;
    return c.body(null, 409);
  }
  found.deleted = true;
  return c.body(null, 204);
});
vendor.get('/media', (c) => {
  expect(c.req.header('authorization')).toBeUndefined();
  downloads++;
  return new Response(media, { headers: { 'content-type': 'audio/mpeg' } });
});
vendor.get('/attendees', (c) =>
  c.json([
    { id: 1, name: '\u200eDana\u200e', is_host: true },
    { id: 2, name: 'Guest' },
    { id: 3, name: 'Dana' },
    { id: 4, name: ' Eli ' },
  ]),
);
vendor.get('/timeline', (c) =>
  c.json([
    {
      participant: { id: 1, name: 'Dana' },
      start_timestamp: { relative: 0 },
      end_timestamp: { relative: 0.49 },
    },
    {
      participant: { id: 4, name: 'Eli' },
      start_timestamp: { relative: 0.5 },
      end_timestamp: { relative: 0.9 },
    },
  ]),
);

let bytes: Awaited<ReturnType<typeof startByteService>>;
let api: AccountsTestApp;
let runtime: Sql;
let discovery: Sql;
let recall: RecallClient;
let vendorServer: ReturnType<typeof serve>;
let speechAudio: Buffer | undefined;
let worker: RecordingMaintenance;

beforeAll(async () => {
  vendorServer = serve({ fetch: vendor.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((resolve) => vendorServer.once('listening', resolve));
  const address = vendorServer.address();
  if (!address || typeof address === 'string') throw new Error('fake Recall has no address');
  origin = `http://127.0.0.1:${address.port}`;
  recall = new RecallClient('eu-central-1', 'local-key', origin);
  bytes = await startByteService();
  const secrets = [secret, nextSecret].map((key) => `whsec_${key.toString('base64')}`);
  api = startAccountsApp(db, {
    // Hosted control gives the account and Better Auth pools one connection each.
    controlPoolMax: 1,
    fileStorage: bytes.storage,
    recordings: { ...limits, recall, recallWebhookSecrets: secrets, transcription: true },
  });
  runtime = db.connect({ role: RUNTIME_ROLE });
  discovery = db.connect({ role: 'retainer_executor' });
  const transcriber = new Transcription(runtime, bytes.storage, {
    async call(path, _claims, body) {
      if (path === '/start') {
        const response = await fetch((body as { audioUrl: string }).audioUrl);
        expect(response.status).toBe(200);
        speechAudio = Buffer.from(await response.arrayBuffer());
        return { state: 'sent', providerId: 'speech-fixture', requestId: null };
      }
      if (path === '/result')
        return {
          state: 'ready',
          turns: [
            { speaker: 'speaker_0', text: 'Hello from the recorded meeting.', startMs: 0 },
            { speaker: 'speaker_1', text: 'The action is confirmed.', startMs: 500 },
          ],
          language: 'en',
          speakerNames: null,
          durationSeconds: 1,
        };
      return { deleted: true };
    },
  });
  worker = new RecordingMaintenance(runtime, discovery, bytes.storage, {
    recall,
    recallLimits: limits,
    transcriber,
  });
});
afterAll(async () => {
  await bytes?.close();
  await new Promise<void>((resolve) => vendorServer?.close(() => resolve()));
});

type Identity = Awaited<ReturnType<AccountsTestApp['signIn']>>;
async function setup() {
  const owner = await api.signIn({ name: 'Dana' });
  const created = await api.account('/account/workspaces', {
    cookie: owner.cookie,
    method: 'POST',
    body: { name: 'Recorder workspace', template: 'sales' },
  });
  expect(created.status, created.ok ? undefined : await created.clone().text()).toBe(201);
  const workspace = ((await created.json()) as { id: string }).id;
  const [org] = await db.owner`select organization_id from workspaces where id=${workspace}`;
  const settings = await api.v1('/v1/recordings/settings', {
    cookie: owner.cookie,
    workspace,
    method: 'PUT',
    body: { enabled: true },
  });
  expect(settings.status, await settings.clone().text()).toBe(200);
  return { owner, workspace, org: org?.organization_id as string };
}

const login = (who: Identity, workspace: string) =>
  connect(api.accounts, {
    ...authorizeRecorder,
    cookie: who.cookie,
    workspaceId: workspace,
    recorderSchedule: true,
  });

function client(accessToken: string) {
  return new RetainerClient({
    baseUrl: ORIGIN,
    accessToken,
    fetch: (input, init) => Promise.resolve(api.api.request(input.toString(), init)),
  });
}

const capture = (meetingUrl = 'https://meet.example.test/synthetic') => ({
  clientRecordingId: randomUUID(),
  source: 'desktop' as const,
  intake: 'recall' as const,
  mediaType: 'audio/mpeg',
  startedAt: new Date().toISOString(),
  appVersion: '0.2.0',
  platform: 'darwin' as const,
  meeting: { url: meetingUrl },
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function findUpload(uploadToken: string | undefined) {
  const item = [...uploads.values()].find((u) => u.uploadToken === uploadToken);
  if (!item) throw new Error('capture has no provider upload');
  return item;
}

async function webhook(
  upload: Upload,
  { event = 'sdk_upload.complete', key = secret, seconds = Math.floor(Date.now() / 1000) } = {},
) {
  const body = JSON.stringify({
    event,
    data: { sdk_upload: { id: upload.id }, recording: { id: randomUUID() } },
  });
  const id = randomUUID();
  const signature = createHmac('sha256', key).update(`${id}.${seconds}.${body}`).digest('base64');
  return api.api.request('/hooks/recall', {
    method: 'POST',
    body,
    headers: {
      'svix-id': id,
      'svix-timestamp': String(seconds),
      'svix-signature': `v1,${signature}`,
    },
  });
}

it('restricts the native grant to its owner and audience, caps it by role, and revokes just one login', async () => {
  const { owner, workspace, org } = await setup();
  const email = 'recorder-editor@example.test';
  const editor = await api.signIn({ email, name: 'Eli' });
  await setOrganizationMember(db.owner, { organization: org, email, role: 'member' });
  await setWorkspaceMember(db.owner, { workspace, email, role: 'editor' });
  const other = await api.signIn({ name: 'Other' });
  const flow = await authorize(api.accounts, { ...authorizeRecorder, cookie: other.cookie });
  expect(
    (await consent(api.accounts, flow, { cookie: other.cookie, workspaceId: workspace })).status,
  ).toBe(404);
  await expect(
    authorize(api.accounts, { ...authorizeRecorder, cookie: owner.cookie, clientId: 'elsewhere' }),
  ).rejects.toThrow(/400/);
  await expect(
    authorize(api.accounts, {
      ...authorizeRecorder,
      cookie: owner.cookie,
      resource: `${ORIGIN}/mcp`,
    }),
  ).rejects.toThrow(/400/);
  await expect(
    authorize(api.accounts, {
      ...authorizeRecorder,
      cookie: owner.cookie,
      redirectUri: 'http://localhost:42451/callback',
    }),
  ).rejects.toThrow(/400/);
  const first = await login(owner, workspace);
  const second = await login(owner, workspace);
  const member = await login(editor, workspace);
  const ownerClient = client(first.access_token);
  const memberClient = client(member.access_token);
  expect(await ownerClient.recorderIdentity()).toMatchObject({
    workspace: { id: workspace, slug: expect.any(String) },
    canRecord: true,
  });
  expect(await ownerClient.recordingConfig()).toMatchObject({
    intakes: ['parts', 'recall'],
    recallRegion: 'eu-central-1',
  });
  const one = await ownerClient.startRecording(capture());
  const two = await memberClient.startRecording(capture());
  expect(two.alsoRecording).toEqual([]);
  const active = await ownerClient.activeRecordings({
    meetingUrl: 'https://meet.example.test/synthetic',
  });
  expect(active.recordings.map((r) => [r.id, r.mine])).toEqual([[one.recording.id, true]]);
  await expect(ownerClient.recording(two.recording.id)).rejects.toMatchObject({ status: 404 });
  await expect(
    ownerClient.updateRecording(two.recording.id, { notes: 'foreign' }),
  ).rejects.toMatchObject({ status: 404 });
  await memberClient.updateRecording(two.recording.id, { notes: 'My private notes' });
  const updateFromAdmin = (body: object) =>
    api.v1(`/v1/recordings/${two.recording.id}`, {
      cookie: owner.cookie,
      workspace,
      method: 'PATCH',
      body,
    });
  expect((await updateFromAdmin({ notes: '' })).status).toBe(403);
  expect((await updateFromAdmin({ title: 'Admin title' })).status).toBe(200);
  expect(await memberClient.recording(two.recording.id)).toMatchObject({
    title: 'Admin title',
    notes: 'My private notes',
  });
  const bearer = { authorization: `Bearer ${first.access_token}` };
  expect((await api.api.request('/v1/me', { headers: bearer })).status).toBe(403);
  expect(
    (
      await api.api.request('/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${first.access_token}` },
      })
    ).status,
  ).toBe(401);
  expect((await api.api.request('/v1/recordings/settings', { headers: bearer })).status).toBe(403);

  await setWorkspaceMember(db.owner, { workspace, email, role: 'viewer' });
  expect((await memberClient.recorderIdentity()).canRecord).toBe(false);
  await expect(memberClient.startRecording(capture())).rejects.toMatchObject({ status: 403 });
  const connected = await api.account('/account/connections', { cookie: owner.cookie });
  expect(((await connected.json()) as { connections: unknown[] }).connections).toHaveLength(2);
  const refreshed = await token(api.accounts, {
    grant_type: 'refresh_token',
    client_id: RECORDER_CLIENT_ID,
    resource,
    refresh_token: first.refresh_token ?? '',
  });
  expect(refreshed.status, refreshed.ok ? undefined : await refreshed.text()).toBe(200);
  const rotated = (await refreshed.json()) as Tokens;
  await client(rotated.access_token).revokeRecorderSession();
  await expect(ownerClient.recorderIdentity()).rejects.toMatchObject({ status: 401 });
  expect((await client(second.access_token).recorderIdentity()).workspace.id).toBe(workspace);
  expect(
    (
      await token(api.accounts, {
        grant_type: 'refresh_token',
        client_id: RECORDER_CLIENT_ID,
        resource,
        refresh_token: rotated.refresh_token ?? '',
      })
    ).ok,
  ).toBe(false);
  const remaining = await api.account('/account/connections', { cookie: owner.cookie });
  const [connection] = (
    (await remaining.json()) as {
      connections: { id: string; app: { name: string } }[];
    }
  ).connections;
  if (!connection) throw new Error('the remaining login was not listed');
  expect(connection.app.name).toBe('Retainer Companion');
  expect(
    (
      await api.account(`/account/connections/${connection.id}`, {
        cookie: owner.cookie,
        method: 'DELETE',
      })
    ).status,
  ).toBe(204);
  await expect(client(second.access_token).recorderIdentity()).rejects.toMatchObject({
    status: 401,
  });
});

it('keeps existing recorder grants recording-only, including after refresh', async () => {
  const { owner, workspace } = await setup();
  const legacy = await connect(api.accounts, {
    ...authorizeRecorder,
    cookie: owner.cookie,
    workspaceId: workspace,
  });
  const query = { from: '2030-04-03T00:00:00.000Z', to: '2030-04-04T00:00:00.000Z' };
  const session = client(legacy.access_token);
  expect(await session.recordingConfig()).toMatchObject({ intakes: ['parts', 'recall'] });
  await expect(session.getCalendar(query)).rejects.toMatchObject({ status: 403 });

  const consented = client((await login(owner, workspace)).access_token);
  expect(await consented.getCalendar(query)).toMatchObject({ calendars: [] });
  const refreshed = await token(api.accounts, {
    grant_type: 'refresh_token',
    client_id: RECORDER_CLIENT_ID,
    resource,
    refresh_token: legacy.refresh_token ?? '',
  });
  expect(refreshed.status).toBe(200);
  const { access_token } = (await refreshed.json()) as Tokens;
  await expect(client(access_token).getCalendar(query)).rejects.toMatchObject({ status: 403 });
});

it('reads only the authenticated member schedule and exposes only their readable recording links', async () => {
  const { owner, workspace, org } = await setup();
  const email = 'schedule-colleague@example.test';
  const member = await api.signIn({ email, name: 'Other calendar owner' });
  await setOrganizationMember(db.owner, { organization: org, email, role: 'member' });
  await setWorkspaceMember(db.owner, { workspace, email, role: 'viewer' });
  const session = client((await login(owner, workspace)).access_token);
  const access = { cookie: owner.cookie, workspace };
  const now = Date.now();
  const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
  const from = at(-60),
    to = at(240);
  const startsAt = at(-10),
    endsAt = at(45);
  const actor = db.owner.json({ type: 'user', id: owner.userId });
  const installation = randomUUID();
  const registration = GOOGLE_CALENDAR_REGISTRATION_ID;
  expect((await session.recorderIdentity()).googleCalendarInstallationId).toBeUndefined();
  await db.owner`insert into extension_installations
    (id,workspace_id,registration_id,version,release_digest,granted_actor,granted_scopes,created_by,state)
    values (${installation},${workspace},${registration},'1.0.0',${'a'.repeat(64)},'integration','["read"]',${actor},'active')`;

  expect((await session.recorderIdentity()).googleCalendarInstallationId).toBe(installation);

  async function memberCalendar(userId: string) {
    const calendar = randomUUID();
    const account = randomUUID();
    const connection = randomUUID();
    const email = `${userId}@example.test`;
    const user = db.owner.json({ type: 'user', id: userId });
    await db.owner`insert into source_accounts (id,workspace_id,registration_id,provider,namespace,identity)
      values (${account},${workspace},${registration},'fixture',${account},${email})`;
    await db.owner`insert into extension_connections
      (id,workspace_id,installation_id,source_account_id,owner,owner_id,state)
      values (${connection},${workspace},${installation},${account},${user},${userId},'active')`;
    await db.owner`insert into calendars
      (id,workspace_id,kind,owner_id,owner_email,name,installation_id,connection_id,source_account_id,state,sync_interval,synced_at,covered_from,covered_to)
      values (${calendar},${workspace},'member',${userId},${email},${email},${installation},${connection},${account},'active',300,now(),${from},${to})`;
    return calendar;
  }

  const ownCalendar = await memberCalendar(owner.userId);
  const otherCalendar = await memberCalendar(member.userId);
  const room = randomUUID();
  await db.owner`insert into calendars (id,workspace_id,kind,name,installation_id,resource_key,state)
    values (${room},${workspace},'resource','Room',${installation},'room','active')`;
  const title = 'First meeting with a new guest';
  const conferenceLink = 'https://meet.example.test/room';
  const entryResponse = await api.v1('/v1/objects/calendarEntry/records', {
    ...access,
    method: 'POST',
    body: { values: { title, startsAt, endsAt, conferenceLink } },
  });
  expect(entryResponse.status, await entryResponse.clone().text()).toBe(201);
  const { id: entryId } = (await entryResponse.json()) as { id: string };
  await db.owner`insert into calendar_entry_calendars (workspace_id,calendar_id,record_id)
    values (${workspace},${ownCalendar},${entryId})`;
  const guest = { email: 'guest@example.test', name: 'Calendar Guest', role: 'guest' };
  await db.owner`insert into event_links (workspace_id,event_id,position,handle,role,unmatched_reason,link)
    values (${workspace},${entryId},0,${guest.email},${guest.role},'no_match','participant')`;
  await db.owner`insert into calendar_meetings (workspace_id,key,record_id)
    values (${workspace},'meeting',${entryId})`;
  await db.owner`insert into calendar_copies
    (workspace_id,calendar_id,source_item_id,meeting_key,observation,seen_at,state,details)
    values
      (${workspace},${ownCalendar},'live-copy','meeting',2,now(),'live',
        ${db.owner.json({ entry: { participants: [{ email: guest.email, role: guest.role }] } })}),
      (${workspace},${ownCalendar},'frozen-copy','meeting',1,now(),'frozen',
        ${db.owner.json({ entry: { participants: [guest] } })})`;
  const busy = { start: at(60), end: at(120) };
  await db.owner`insert into calendar_busy (workspace_id,calendar_id,source_item_id,starts_at,ends_at)
    values (${workspace},${ownCalendar},'private-copy',${busy.start},${busy.end})`;

  const configured = await api.v1('/v1/schema/changes', {
    ...access,
    method: 'POST',
    body: { operations: [{ op: 'update_object', object: 'task', calendar: { start: 'dueDate' } }] },
  });
  expect(configured.status, await configured.clone().text()).toBe(200);
  const task = await api.v1('/v1/objects/task/records', {
    ...access,
    method: 'POST',
    body: { values: { title: 'Internal task', dueDate: startsAt.slice(0, 10) } },
  });
  expect(task.status, await task.clone().text()).toBe(201);
  const normal = await api.v1('/v1/calendar/query', {
    ...access,
    method: 'POST',
    body: { from, to, objectTimeZone: 'UTC' },
  });
  expect(await normal.json()).toMatchObject({ objectItems: [{ title: 'Internal task' }] });
  const query = { members: ['me'], from, to, details: true };
  expect(await session.getCalendar({ ...query, objectTimeZone: 'UTC' })).not.toHaveProperty(
    'objectItems',
  );
  const calendar = async () => (await session.getCalendar(query)).calendars[0];
  for (const selectors of [
    { members: ['me', member.userId] },
    { calendars: [otherCalendar] },
    { calendars: [room] },
  ]) {
    await expect(session.getCalendar({ ...query, ...selectors })).rejects.toMatchObject({
      status: 403,
    });
  }
  const schedule = await session.getCalendar(query);
  expect(schedule.availability).toEqual([
    {
      kind: 'member',
      id: owner.userId,
      coverage: 'complete',
      busy: [{ start: startsAt, end: endsAt }, busy],
    },
  ]);
  expect(schedule.calendars.map(({ id }) => id)).toEqual([ownCalendar]);
  expect(schedule.calendars[0]).toMatchObject({
    busyBlocks: [busy],
    entries: [
      {
        id: entryId,
        title,
        conferenceLink,
        location: null,
        participants: {
          matched: [],
          unmatched: [{ handle: guest.email, name: guest.name, role: guest.role }],
        },
      },
    ],
  });
  expect(schedule.calendars[0]?.entries).toHaveLength(1);
  const colleague = client((await login(member, workspace)).access_token);
  expect(await colleague.getCalendar(query)).toMatchObject({
    calendars: [{ id: otherCalendar, entries: [] }],
  });
  expect((await session.getCalendar({ ...query, busyOnly: true })).calendars[0]).not.toHaveProperty(
    'entries',
  );

  const otherRecording = randomUUID();
  const colleagueActor = db.owner.json({ type: 'user', id: member.userId });
  await db.owner`insert into recordings
    (id,workspace_id,owner,actor,client_recording_id,source,started_at,calendar_entry,media_type,storage_id)
    values (${otherRecording},${workspace},${member.userId},${colleagueActor},${otherRecording},'desktop',now(),${entryId},'audio/mpeg','local-v1')`;
  expect((await calendar())?.entries?.[0]).not.toHaveProperty('recordingId');
  const offered = (await calendar())?.entries?.[0];
  const started = await session.startRecording({
    ...capture(conferenceLink),
    calendarEntry: offered?.id,
  });
  const ownRecording = started.recording.id;
  expect(started.recording).toMatchObject({
    title,
    calendarEntry: entryId,
    mine: true,
    participants: [{ handle: guest.email, role: 'guest' }],
  });
  expect((await calendar())?.entries?.[0]).toMatchObject({ recordingId: ownRecording });
  expect((await calendar())?.entries?.[0]).not.toHaveProperty('eventId');

  const override = await session.startRecording({
    ...capture(conferenceLink),
    calendarEntry: entryId,
    title: 'User title',
    participants: [{ handle: 'selected@example.test' }],
  });
  expect(override.recording).toMatchObject({
    title: 'User title',
    participants: [{ handle: 'selected@example.test' }],
  });
  await session.discardRecording(override.recording.id);
  expect(await session.recording(override.recording.id)).toMatchObject({
    title: null,
    calendarEntry: null,
    participants: [],
  });

  const contact = await api.v1('/v1/objects/person/records', {
    ...access,
    method: 'POST',
    body: { values: { name: guest.name, emails: guest.email } },
  });
  expect(contact.status).toBe(201);
  const { id: contactId } = (await contact.json()) as { id: string };
  expect((await session.recording(ownRecording)).participants).toMatchObject([
    { handle: guest.email, recordId: contactId },
  ]);
  const removed = await api.v1(`/v1/records/${contactId}`, { ...access, method: 'DELETE' });
  expect(removed.status).toBe(200);

  const upload = findUpload(started.uploadToken);
  await session.finishRecording(ownRecording);
  upload.state = 'complete';
  expect((await webhook(upload)).status).toBe(200);
  await worker.tick();
  await db.owner`update recordings set due_at=now() where id=${ownRecording}`;
  await worker.tick();
  const finished = await session.recording(ownRecording);
  expect(finished).toMatchObject({
    status: 'done',
    title,
    calendarEntry: entryId,
    participants: [{ handle: guest.email, role: 'guest' }],
    eventId: expect.any(String),
  });
  const eventId = finished.eventId as string;
  const logged = await api.v1(`/v1/records/${eventId}`, access);
  expect(logged.status, await logged.clone().text()).toBe(200);
  expect(await logged.json()).toMatchObject({
    event: {
      title,
      participants: { unmatched: [expect.objectContaining({ handle: guest.email })] },
      recording: { id: ownRecording, calendarEntry: entryId },
    },
  });
  expect((await calendar())?.entries?.[0]).toMatchObject({ recordingId: ownRecording, eventId });
  const deleted = await api.v1(`/v1/events/${eventId}`, { ...access, method: 'DELETE' });
  expect(deleted.status, await deleted.clone().text()).toBe(200);
  expect((await calendar())?.entries?.[0]).not.toHaveProperty('recordingId');
  expect((await calendar())?.entries?.[0]).not.toHaveProperty('eventId');
  await expect(session.recording(ownRecording)).rejects.toMatchObject({ status: 404 });
  await session.revokeRecorderSession();
  await expect(session.getCalendar(query)).rejects.toMatchObject({ status: 401 });
});

it.each(['workspace removal', 'organization removal', 'workspace move'] as const)(
  'revokes the recorder grant and refresh token after %s',
  async (change) => {
    const { owner, workspace, org } = await setup();
    const email = `recorder-${randomUUID()}@example.test`;
    const member = await api.signIn({ email });
    await setOrganizationMember(db.owner, { organization: org, email, role: 'member' });
    await setWorkspaceMember(db.owner, { workspace, email, role: 'editor' });
    const credentials = await login(member, workspace);
    const session = client(credentials.access_token);
    expect((await session.recorderIdentity()).workspace.id).toBe(workspace);

    if (change === 'workspace move') {
      const target = await createOrganization(db.owner, { name: 'New recorder home' });
      await setOrganizationMember(db.owner, { organization: target.id, email, role: 'admin' });
      await moveWorkspace(db.owner, { workspace, organization: target.id });
    } else {
      const parent =
        change === 'workspace removal' ? `workspaces/${workspace}` : `organizations/${org}`;
      const response = await api.account(`/account/${parent}/members/${member.userId}`, {
        cookie: owner.cookie,
        method: 'DELETE',
      });
      expect(response.status, await response.clone().text()).toBe(204);
      // Access restored through membership must not reactivate the old login.
      if (change === 'organization removal')
        await setOrganizationMember(db.owner, { organization: org, email, role: 'member' });
      await setWorkspaceMember(db.owner, { workspace, email, role: 'editor' });
    }
    await expect(session.recorderIdentity()).rejects.toMatchObject({ status: 401 });
    const refresh = await token(api.accounts, {
      grant_type: 'refresh_token',
      client_id: RECORDER_CLIENT_ID,
      resource,
      refresh_token: credentials.refresh_token ?? '',
    });
    expect(refresh.status).toBe(400);
    expect(await refresh.json()).toMatchObject({ error: 'invalid_grant' });
  },
);

it('defers sealed audio when the pass is short and fails oversized audio without copying it', async () => {
  const { owner, workspace } = await setup();
  const session = client((await login(owner, workspace)).access_token);
  const started = await session.startRecording(capture());
  const id = started.recording.id;
  const upload = findUpload(started.uploadToken);
  upload.state = 'complete';
  expect((await webhook(upload)).status).toBe(200);
  const before = downloads;
  const limited = new RecordingMaintenance(runtime, discovery, bytes.storage, {
    recall,
    recallLimits: { ...limits, maxBytes: 1 },
  });
  await limited.tick({ budgetMs: 30_000 });
  expect(await session.recording(id)).toMatchObject({ status: 'sealed' });
  expect(downloads).toBe(before);
  await limited.tick();
  expect(await session.recording(id)).toMatchObject({ status: 'failed', error: 'join_failed' });
  expect(downloads).toBe(before + 1);
  await limited.tick();
  expect(downloads).toBe(before + 1);
});

it('replays one upload, treats deliveries as hints, copies fixture audio, and logs notes and one transcript event', async () => {
  const { owner, workspace } = await setup();
  const session = client((await login(owner, workspace)).access_token);
  const input = capture('https://meet.example.test/transcript');
  const before = uploads.size;
  const [a, b] = await Promise.all([session.startRecording(input), session.startRecording(input)]);
  expect(uploads.size - before).toBe(1);
  expect([a.created, b.created].sort()).toEqual([false, true]);
  expect(a.recording.id).toBe(b.recording.id);
  expect(a.uploadToken).toBe(b.uploadToken);
  const upload = findUpload(a.uploadToken);
  expect((await session.startRecording(input)).uploadToken).toBe(a.uploadToken);
  const id = a.recording.id;
  expect(await session.updateRecording(id, { notes: 'Remember the next action.' })).toMatchObject({
    notes: 'Remember the next action.',
  });
  expect(await session.finishRecording(id)).toMatchObject({ status: 'open' });
  expect((await webhook(upload, { key: randomBytes(32) })).status).toBe(401);
  expect((await webhook(upload, { seconds: 1 })).status).toBe(401);
  expect((await webhook(upload, { event: 'sdk_upload.failed', key: nextSecret })).status).toBe(200);
  await worker.tick();
  expect((await session.recording(id)).status).toBe('open');
  upload.state = 'complete';
  upload.deleteRefusals = 1;
  const downloadsBefore = downloads;
  await Promise.all([
    webhook(upload),
    webhook(upload, { event: 'sdk_upload.failed' }),
    webhook(upload),
  ]);
  // Competing passes use the real worker settings; the fenced winner alone may copy.
  await Promise.all([worker.tick(), worker.tick()]);
  await worker.tick();
  expect(downloads - downloadsBefore).toBe(1);
  expect(speechAudio).toEqual(media);
  const joined = await session.recording(id);
  expect(joined).toMatchObject({
    status: 'joined',
    title: 'Provider title',
    attendeeNames: ['Dana', 'Eli'],
  });
  const [attempt] = await db.owner`select attempt_id from recordings where id=${id}`;
  const delivered = await api.api.request('/hooks/speech', { method: 'POST' });
  expect(delivered.status).toBe(503);
  expect(attempt?.attempt_id).toBeTruthy();
  await db.owner`update recordings set due_at=now() where id=${id}`;
  await db.owner`update recall_deletions set due_at=now() where upload_id=${upload.id}`;
  await worker.tick();
  expect(upload.deleted).toBe(true);
  const finished = await session.recording(id);
  expect(finished).toMatchObject({
    status: 'done',
    transcript: 'ready',
    speakers: { speaker_0: { name: 'Dana' } },
  });
  expect((await session.startRecording(input)).uploadToken).toBeUndefined();
  expect(await session.recordingTranscript(id)).toMatchObject({
    turns: [{ text: 'Hello from the recorded meeting.' }, { text: 'The action is confirmed.' }],
  });
  const event = await api.v1(`/v1/events/${finished.eventId}/content`, {
    cookie: owner.cookie,
    workspace,
  });
  expect(event.status).toBe(200);
  expect(await event.text()).toMatch(
    /Notes.*Remember the next action.*Hello from the recorded meeting/,
  );
  await expect(session.discardRecording(id)).rejects.toMatchObject({ status: 409 });
  await expect(session.updateRecording(id, { notes: 'too late' })).rejects.toMatchObject({
    status: 409,
  });
  expect(await db.owner`select id from records where id=${finished.eventId}`).toHaveLength(1);
  expect(await db.owner`select record_id from event_records where external_id=${id}`).toHaveLength(
    1,
  );
});

it('keeps a delivery that races a stale poll and reports complete-without-audio as provider_failed', async () => {
  const { owner, workspace } = await setup();
  const session = client((await login(owner, workspace)).access_token);
  const created = await session.startRecording(capture());
  const id = created.recording.id;
  const upload = findUpload(created.uploadToken);
  const started = deferred<void>();
  const release = deferred<void>();
  upload.poll = async () => {
    upload.poll = undefined;
    started.resolve();
    await release.promise;
    return 'pending';
  };
  await session.finishRecording(id);
  const inFlight = worker.tick();
  await started.promise;
  try {
    upload.state = 'complete';
    upload.brokenMedia = true;
    expect((await webhook(upload)).status).toBe(200);
  } finally {
    release.resolve();
  }
  await inFlight;
  expect(await session.recording(id)).toMatchObject({
    status: 'failed',
    error: 'provider_failed',
    eventId: null,
    actions: { retry: false, discard: true },
  });
});

it('discards while local copy holds the lease, erases the reserved target, and deletes Recall after completion', async () => {
  const { owner, workspace } = await setup();
  const session = client((await login(owner, workspace)).access_token);
  const input = {
    ...capture(),
    title: 'A private meeting',
    participants: [{ handle: 'guest@example.test' }],
  };
  const created = await session.startRecording(input);
  await session.updateRecording(created.recording.id, { notes: 'Private draft' });
  const upload = findUpload(created.uploadToken);
  const id = created.recording.id;
  const early = await session.startRecording(capture());
  const earlyUpload = findUpload(early.uploadToken);
  await session.discardRecording(early.recording.id);
  await worker.tick();
  expect(earlyUpload.deleted).toBe(false);
  earlyUpload.state = 'complete';
  upload.state = 'complete';
  await webhook(upload);

  const reserved = deferred<string>();
  const release = deferred<void>();
  const storage = Object.assign(Object.create(bytes.storage), {
    async uploadLong(...args: Parameters<typeof bytes.storage.uploadLong>) {
      reserved.resolve(args[0]);
      await release.promise;
      return bytes.storage.uploadLong(...args);
    },
  });
  const racing = new RecordingMaintenance(runtime, discovery, storage, {
    recall,
    recallLimits: limits,
  });
  const copying = racing.tick();
  const key = await reserved.promise;
  try {
    const result = await session.discardRecording(id);
    expect(result).toMatchObject({ status: 'discarded', eventId: null });
    await new FileMaintenance(runtime, discovery, bytes.storage).tick();
  } finally {
    release.resolve();
  }
  await copying;
  await db.owner`update recall_deletions set due_at=now() where upload_id=${earlyUpload.id}`;
  await worker.tick();
  expect(upload.deleted).toBe(true);
  expect(earlyUpload.deleted).toBe(true);
  expect(await bytes.storage.head(key)).toBeNull();
  const tombstone = {
    status: 'discarded',
    eventId: null,
    title: null,
    meeting: null,
    participants: [],
    attendeeNames: [],
    notes: '',
    audio: null,
  };
  expect(await session.recording(id)).toMatchObject(tombstone);
  expect(await session.discardRecording(id)).toMatchObject(tombstone);
  expect(await session.startRecording(input)).toMatchObject({
    created: false,
    recording: tombstone,
  });
  expect(
    await db.owner`select title, meeting, participants, notes from recordings where id=${id}`,
  ).toEqual([{ title: null, meeting: null, participants: [], notes: '' }]);
  // Older deployments left meeting fields on the retained replay row.
  await db.owner`update recordings set title='Old private title',meeting=${db.owner.json(input.meeting)},
    participants=${db.owner.json(input.participants)} where id=${id}`;
  expect(await session.recording(id)).toMatchObject(tombstone);
  const another = await session.startRecording(capture());
  expect(
    (await session.activeRecordings({ meetingUrl: input.meeting.url })).recordings,
  ).toMatchObject([{ id: another.recording.id }]);
  const allocated = uploads.size;
  const replay = await session.startRecording(input);
  expect(replay).toMatchObject({ created: false, recording: tombstone, alsoRecording: [] });
  expect(replay.uploadToken).toBeUndefined();
  expect(uploads.size).toBe(allocated);

  expect(await db.owner`select record_id from event_records where external_id=${id}`).toHaveLength(
    0,
  );
});

it('scrubs expired Recall reservations when the worker gives up waiting for audio', async () => {
  const { owner, workspace } = await setup();
  const session = client((await login(owner, workspace)).access_token);
  const input = { ...capture(), title: 'Private expired reservation' };
  const { recording } = await session.startRecording(input);
  await db.owner`update recordings set due_at=now(),created_at=now()-interval '25 hours',
    attendee_names='["Private attendee"]',notes='Private draft' where id=${recording.id}`;
  await worker.tick();
  expect(await session.recording(recording.id)).toMatchObject({
    status: 'discarded',
    title: null,
    attendeeNames: [],
    meeting: null,
    notes: '',
    calendarEntry: null,
    transcript: 'off',
  });
  expect(
    await db.owner`select title,meeting,attendee_names from recordings where id=${recording.id}`,
  ).toEqual([{ title: null, meeting: null, attendee_names: [] }]);
});

it('leaves the new copy attached when the old lease holder finishes after its replacement', async () => {
  const { owner, workspace } = await setup();
  const session = client((await login(owner, workspace)).access_token);
  const created = await session.startRecording(capture());
  const upload = findUpload(created.uploadToken);
  const id = created.recording.id;
  upload.state = 'complete';
  await webhook(upload);

  const reserved = deferred<string>();
  const release = deferred<void>();
  const slow = Object.assign(Object.create(bytes.storage), {
    async uploadLong(...args: Parameters<typeof bytes.storage.uploadLong>) {
      reserved.resolve(args[0]);
      await release.promise;
      return bytes.storage.uploadLong(...args);
    },
  });
  const stale = new RecordingMaintenance(runtime, discovery, slow, {
    recall,
    recallLimits: limits,
  }).tick();
  const retired = await reserved.promise;
  try {
    await db.owner`update recordings set lease_until=clock_timestamp()-interval '1 second'
      where id=${id}`;
    await worker.tick();
    const [row] = await db.owner<{ status: string; audio_key: string }[]>`
      select status,audio_key from recordings where id=${id}`;
    expect(row?.status).toBe('joined');
    expect(row?.audio_key).not.toBe(retired);
  } finally {
    release.resolve();
  }
  await stale;
  await new FileMaintenance(runtime, discovery, bytes.storage).tick();
  expect(await bytes.storage.head(retired)).toBeNull();
  const recording = await session.recording(id);
  expect(recording.audio).toEqual({ bytes: media.length, erased: false });
});

it('does not queue a copy target still named by a newer lease when the old upload fails', async () => {
  const { owner, workspace } = await setup();
  const session = client((await login(owner, workspace)).access_token);
  const created = await session.startRecording(capture());
  const upload = findUpload(created.uploadToken);
  const id = created.recording.id;
  upload.state = 'complete';
  await webhook(upload);

  const reserved = deferred<string>();
  const release = deferred<void>();
  const slow = Object.assign(Object.create(bytes.storage), {
    async uploadLong(key: string) {
      reserved.resolve(key);
      await release.promise;
      throw new Error('fixture interrupted the copy');
    },
  });
  const stale = new RecordingMaintenance(runtime, discovery, slow, {
    recall,
    recallLimits: limits,
    log: { error: vi.fn(), warn: vi.fn() },
  }).tick();
  const oldTarget = await reserved.promise;
  try {
    await db.owner`update recordings set fence=fence+1,
      lease_until=clock_timestamp()+interval '10 minutes' where id=${id}`;
  } finally {
    release.resolve();
  }
  expect((await stale).errors).toBe(1);
  expect(await db.owner`select 1 from file_deletions where object_key=${oldTarget}`).toHaveLength(
    0,
  );
  await db.owner`update recordings set lease_until=null where id=${id}`;
  await worker.tick();
  const [row] = await db.owner`select status,audio_key from recordings where id=${id}`;
  expect(row?.status).toBe('joined');
  expect(row?.audio_key).not.toBe(oldTarget);
  expect(await db.owner`select 1 from file_deletions where object_key=${oldTarget}`).toHaveLength(
    1,
  );
});

it('correlates a provider allocation that committed before its answer was lost', async () => {
  const { owner, workspace } = await setup();
  const session = client((await login(owner, workspace)).access_token);
  const input = capture();
  const warning = vi.spyOn(log, 'warn').mockImplementation(() => {});
  loseNextAllocation = true;
  try {
    await expect(session.startRecording(input)).rejects.toMatchObject({ status: 503 });
    const replay = await session.startRecording(input);
    expect(replay.created).toBe(false);
    expect(findUpload(replay.uploadToken).correlation).toBe(replay.recording.id);
    const allocated = [...uploads.values()].filter(
      (item) => item.correlation === replay.recording.id,
    );
    expect(allocated).toHaveLength(2);
    expect(allocated.every((item) => item.state === 'pending')).toBe(true);
    expect(warning).toHaveBeenCalledWith('Recall upload allocation could not be confirmed', {
      recordingId: replay.recording.id,
      region: 'eu-central-1',
    });
    const [row] =
      await db.owner`select provider_ref from recordings where id=${replay.recording.id}`;
    expect(row?.provider_ref.uploadId).toBe(findUpload(replay.uploadToken).id);
    await session.discardRecording(replay.recording.id);
  } finally {
    warning.mockRestore();
  }
});

it('parks an old never-started deletion and wakes it on a signed late completion', async () => {
  const { owner, workspace } = await setup();
  const session = client((await login(owner, workspace)).access_token);
  const created = await session.startRecording(capture());
  const upload = findUpload(created.uploadToken);
  await session.discardRecording(created.recording.id);
  await db.owner`update recall_deletions set created_at=now()-interval '3 days',due_at=now()
    where upload_id=${upload.id}`;
  await worker.tick();
  const [parked] =
    await db.owner`select due_at::text from recall_deletions where upload_id=${upload.id}`;
  expect(parked?.due_at).toBe('infinity');
  upload.state = 'complete';
  expect((await webhook(upload)).status).toBe(200);
  await worker.tick();
  expect(upload.deleted).toBe(true);
  expect(await db.owner`select 1 from recall_deletions where upload_id=${upload.id}`).toHaveLength(
    0,
  );
});

it('does not park a cleanup when completion is delivered while its old provider read is in flight', async () => {
  const { owner, workspace } = await setup();
  const session = client((await login(owner, workspace)).access_token);
  const created = await session.startRecording(capture());
  const upload = findUpload(created.uploadToken);
  await session.discardRecording(created.recording.id);
  await db.owner`update recall_deletions set created_at=now()-interval '3 days',due_at=now()
    where upload_id=${upload.id}`;
  const requested = deferred<void>();
  const release = deferred<void>();
  upload.poll = async () => {
    upload.poll = undefined;
    requested.resolve();
    await release.promise;
    return 'pending';
  };
  const polling = worker.tick();
  await requested.promise;
  try {
    upload.state = 'complete';
    expect((await webhook(upload)).status).toBe(200);
  } finally {
    release.resolve();
  }
  await polling;
  expect(upload.deleted).toBe(true);
});

it('finds people to add to a meeting, for recorder logins only, by name or email', async () => {
  const { owner, workspace } = await setup();
  const access = { cookie: owner.cookie, workspace };
  const person = async (values: Record<string, unknown>) => {
    const created = await api.v1('/v1/objects/person/records', {
      ...access,
      method: 'POST',
      body: { values },
    });
    expect(created.status, await created.clone().text()).toBe(201);
    return ((await created.json()) as { id: string }).id;
  };
  const dana = await person({ name: { first: 'Dana', last: 'Levi' }, emails: 'dana@acme.test' });
  const danny = await person({ name: { first: 'Danny', last: 'Cohen' }, emails: 'dc@other.test' });
  const noEmail = await person({ name: { first: 'Dan', last: 'Nomail' } });
  const gone = await person({ name: { first: 'Dani', last: 'Gone' }, emails: 'gone@acme.test' });
  expect((await api.v1(`/v1/records/${gone}`, { ...access, method: 'DELETE' })).status).toBe(200);

  const denied = await api.v1('/v1/recorder/people?q=dan', access);
  expect(denied.status).toBe(403);
  const session = client((await login(owner, workspace)).access_token);
  const find = async (q: string) => (await session.recorderPeople(q)).people;

  // Unmapped, a person is any record with a unique email.
  const byId = <T extends { id: string }>(people: T[]) =>
    [...people].sort((x, y) => x.id.localeCompare(y.id));
  expect(byId(await find('dan'))).toEqual(
    byId([
      { id: dana, name: 'Dana Levi', email: 'dana@acme.test' },
      { id: danny, name: 'Danny Cohen', email: 'dc@other.test' },
      { id: noEmail, name: 'Dan Nomail', email: null },
    ]),
  );
  expect(await find('dc@oth')).toEqual([
    { id: danny, name: 'Danny Cohen', email: 'dc@other.test' },
  ]);
  expect(await find('levi dana')).toEqual([expect.objectContaining({ id: dana })]);
  // Only the name and the email match: not the domain alone, and no other field.
  expect(await find('acme')).toEqual([]);
  const engineer = await person({
    name: { first: 'Rivka', last: 'Stone' },
    emails: 'rs@x.test',
    jobTitle: 'Zookeeper',
  });
  expect(await find('zookeeper')).toEqual([]);
  expect(await find('rivka')).toEqual([expect.objectContaining({ id: engineer })]);
  expect(await find('%')).toEqual([]);
  expect(await find('d_na@')).toEqual([]);
  await expect(session.recorderPeople(' ')).rejects.toMatchObject({ status: 400 });

  // The workspace contact binding includes people without email.
  expect((await find('dan')).map((p) => p.id).sort()).toEqual([dana, danny, noEmail].sort());
  expect(await find('nomail')).toEqual([{ id: noEmail, name: 'Dan Nomail', email: null }]);

  // Someone else's private record stays hidden, and at most ten come back.
  const other = await api.signIn({ name: 'Private owner' });
  const fixture = (privateTo: string | null) => db.owner<{ id: string }[]>`
    insert into records (workspace_id, object_type_id, label, private_to_user, created_by, updated_by, search)
    select workspace_id, object_type_id, 'Danit Private', ${privateTo}, created_by, updated_by,
      setweight(to_tsvector('simple', 'danit private'), 'A')
    from records where id = ${dana} returning id`;
  await fixture(other.userId);
  const [shared] = await fixture(null);
  expect(await find('danit')).toEqual([expect.objectContaining({ id: shared?.id })]);
  for (let i = 0; i < 11; i++) await person({ name: { first: 'Common', last: `Name${i}` } });
  expect(await find('common')).toHaveLength(10);
});
