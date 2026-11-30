import { randomBytes, randomUUID } from 'node:crypto';
import { type Invocation, isRetryLater, retryLaterResult } from '@retainer/extension';
import type { MemberCalendarSources } from '@retainer/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { executeGoogleCalendar } from '../../../runner/src/google-calendar.js';
import { googleCalendarManifest } from '../../../runner/src/google-calendar-contract.js';
import { GOOGLE_CALENDAR } from '../../../runner/src/google-calendar-ids.js';
import { type ClaimedJob, ExtensionQueue } from '../../src/extension-runtime/queue.js';
import { SecretBroker, SecretCipher } from '../../src/extension-runtime/secrets.js';
import type { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { parseOAuthClients } from '../../src/extensions/oauth-clients.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { testRunTokens } from '../helpers/model.js';

// The whole round trip: the real API and Postgres, the real Calendar bundle,
// and a local stand-in for Google's token endpoint and Calendar API.
const db = useTestDatabase();
const DAY = 86400_000;
let tokens: RunTokens, broker: SecretBroker;
beforeAll(async () => {
  ({ tokens } = await testRunTokens());
  broker = new SecretBroker(
    db.connect({ role: 'retainer_secret_broker' }),
    new SecretCipher('test', new Map([['test', randomBytes(32)]])),
  );
});

type GoogleEvent = Record<string, unknown>;

/** `count` meetings of Dana's, five hours apart from 80 days ago, with `guest`. */
function meetings(
  count: number,
  prefix = 'event',
  guest = (n: number) => `guest${n % 7}@other.test`,
) {
  const now = Date.now();
  return Array.from({ length: count }, (_, n): GoogleEvent => {
    const start = new Date(now - 80 * DAY + n * 5 * 3600_000);
    return {
      id: `${prefix}${n}`,
      iCalUID: `${prefix}${n}@google.com`,
      status: 'confirmed',
      updated: new Date(now - DAY).toISOString(),
      summary: `${prefix} ${n}`,
      start: { dateTime: start.toISOString(), timeZone: 'UTC' },
      end: { dateTime: new Date(+start + 1800_000).toISOString() },
      organizer: { email: 'dana@example.test', self: true },
      attendees: [
        { email: 'dana@example.test', self: true, organizer: true, responseStatus: 'accepted' },
        { email: guest(n), responseStatus: 'needsAction' },
      ],
    };
  });
}

/**
 * Google's token endpoint and Calendar API for Dana: her calendars by ID
 * (`primary` is her own), and whether the grant can list them.
 */
function fakeGoogle(
  calendars: Record<string, { name: string; events: GoogleEvent[] }>,
  options: { canList?: boolean; listError?: string } = {},
) {
  const lists: URL[] = [];
  const transport: typeof fetch = async (raw) => {
    const url = new URL(String(raw));
    if (url.hostname === 'oauth2.googleapis.com') {
      const identity = Buffer.from(
        JSON.stringify({ sub: 'dana-google', email: 'dana@example.test' }),
      ).toString('base64url');
      return Response.json({
        id_token: `header.${identity}.signature`,
        access_token: 'access',
        refresh_token: 'refresh',
        scope: 'openid email https://www.googleapis.com/auth/calendar.events',
        expires_in: 3600,
      });
    }
    if (url.pathname.endsWith('/users/me/calendarList')) {
      if (options.canList === false || options.listError)
        return Response.json(
          {
            error: {
              code: 403,
              errors: [{ reason: options.listError ?? 'insufficientPermissions' }],
            },
          },
          { status: 403 },
        );
      return Response.json({
        items: Object.entries(calendars).map(([id, calendar]) => ({
          id: id === 'primary' ? 'dana@example.test' : id,
          summary: calendar.name,
          ...(id === 'primary' ? { primary: true } : {}),
        })),
      });
    }
    if (url.searchParams.get('fields') === 'timeZone') return Response.json({ timeZone: 'UTC' });
    const id = decodeURIComponent(url.pathname.split('/calendars/')[1]?.split('/')[0] ?? '');
    const calendar = calendars[id];
    if (!calendar) return Response.json({ error: { code: 404 } }, { status: 404 });
    lists.push(url);
    const size = Number(url.searchParams.get('maxResults'));
    const offset = Number(url.searchParams.get('pageToken') ?? 0);
    return Response.json({
      timeZone: 'UTC',
      items: calendar.events.slice(offset, offset + size),
      ...(offset + size < calendar.events.length
        ? { nextPageToken: String(offset + size) }
        : { nextSyncToken: `sync-${id}` }),
    });
  };
  return { transport, lists, calendars, options };
}

async function setup(google: ReturnType<typeof fakeGoogle>) {
  const manifest = googleCalendarManifest({
    version: '0.1.0',
    packageDigest: 'a'.repeat(64),
    handlerDigest: 'b'.repeat(64),
    serverRange: '>=0.1.0 <0.2.0',
  });
  const catalog = new ExtensionCatalog([
    { manifest, actorCeiling: 'integration', runtimeEnabled: true },
  ]);
  const app = startTestApp(db, {
    extensionCatalog: catalog,
    extensionActivation: new Set(catalog.list().map((r) => r.digest)),
    runTokens: tokens,
    extensionSecrets: broker,
    extensionOAuthClients: parseOAuthClients(
      JSON.stringify({
        [manifest.universalId]: {
          clientId: 'retainer-client',
          clientSecret: 'retainer-secret',
          authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
          tokenEndpoint: 'https://oauth2.googleapis.com/token',
          scope: 'openid email https://www.googleapis.com/auth/calendar.events',
        },
      }),
      catalog,
      'https://retainer.test',
    ),
  });
  const { workspace, keys } = await app.setupWorkspace(
    { name: `Google Calendar ${randomUUID()}` },
    {
      admin: {
        actor: { type: 'user', id: 'admin', name: 'Admin' },
        scopes: ['admin', 'read', 'write'],
      },
      member: { actor: { type: 'user', id: 'dana', name: 'Dana' }, scopes: ['read', 'write'] },
    },
  );
  const input = {
    registrationId: manifest.universalId,
    version: manifest.version,
    settings: { historyDays: 90 },
  };
  const preview = await app.request('/v1/extensions/preview', { key: keys.admin, body: input });
  expect(preview.status).toBe(200);
  const installed = await app.request('/v1/extensions', {
    key: keys.admin,
    body: { ...input, planDigest: preview.body.planDigest },
    headers: { 'Idempotency-Key': randomUUID() },
  });
  expect(installed.status).toBe(201);
  const id = installed.body.id as string;
  const queue = new ExtensionQueue(app.sql, catalog.runtime);
  const [installJob] =
    await db.owner`select id from extension_jobs where installation_id=${id} and trigger_kind='install'`;
  const install = await queue.claim(workspace.id, installJob?.id, 'install');
  if (!install) throw new Error('install missing');
  await queue.complete(install, { status: 'succeeded' });

  const transport: typeof fetch = (url, init) =>
    new URL(String(url)).origin === 'https://retainer.test'
      ? app.inProcessFetch(url, init)
      : google.transport(url, init);
  async function execute(job: ClaimedJob) {
    const token = await tokens.issue(app.sql, job, manifest.universalId, job.scopes);
    const result = await executeGoogleCalendar(
      {
        protocolVersion: 1,
        runId: job.jobId,
        attempt: job.attempt,
        installationId: id,
        releaseDigest: job.releaseDigest,
        functionId: job.functionId,
        input: job.input as Invocation['input'],
        apiOrigin: 'https://retainer.test',
        runToken: token,
        deadline: job.deadline.toISOString(),
      },
      new AbortController().signal,
      transport,
    ).catch((error) => {
      if (isRetryLater(error)) return retryLaterResult(error);
      throw error;
    });
    await queue.complete(job, result);
    return { trigger: job.triggerKind, result };
  }
  async function drain() {
    const results = [];
    for (let n = 0; n < 20; n++) {
      const [next] =
        await db.owner`select id from extension_jobs where installation_id=${id} and status='queued' and available_at<=clock_timestamp() order by created_at,id limit 1`;
      if (!next) return results;
      const run = await queue.claim(workspace.id, next.id, 'google-calendar');
      if (!run) return results;
      results.push(await execute(run));
    }
    throw new Error('queue did not drain');
  }
  /** Dana clicks Connect, approves at Google and lands back. */
  async function connect() {
    const base = `/v1/extensions/${id}`;
    const started = await app.request(`${base}/connections/authorize`, {
      key: keys.member,
      body: { settings: {} },
    });
    expect(started.status).toBe(201);
    const done = await app.request(`${base}/connections/authorize/complete`, {
      key: keys.member,
      body: { state: started.body.state, code: 'google-code' },
    });
    expect(done.status).toBe(200);
    return done.body.id as string;
  }
  const calendar = async () => {
    const now = Date.now();
    const read = await app.request('/v1/calendar/query', {
      key: keys.member,
      body: {
        from: new Date(now - DAY).toISOString(),
        to: new Date(now + DAY).toISOString(),
      },
    });
    expect(read.status).toBe(200);
    return read.body.calendars[0];
  };
  /** The 5-minute sync comes due and runs, with any continuations. */
  async function poll(fn: string = GOOGLE_CALENDAR.incremental) {
    await queue.scheduleTick(workspace.id, id);
    await db.owner`update extension_schedules set next_due_at=clock_timestamp()-interval '1 second'
      where installation_id=${id} and function_id=${fn}`;
    await queue.scheduleTick(workspace.id, id);
    return drain();
  }
  const addPerson = async (email: string) => {
    const response = await app.request('/v1/objects/person/records', {
      key: keys.member,
      body: { values: { name: email, emails: email } },
    });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    return response.body.id as string;
  };
  const as = (who: 'member' | 'admin') => ({
    sources: async () => {
      const read = await app.request('/v1/calendar/sources', { key: keys[who] });
      expect(read.status).toBe(200);
      return read.body.calendars as MemberCalendarSources['calendars'];
    },
    choose: (calendar: string, revision: number, modes: Record<string, string>) =>
      app.request(`/v1/calendar/sources/${calendar}`, {
        key: keys[who],
        method: 'PUT',
        body: { revision, modes },
      }),
  });
  return {
    connect,
    drain,
    calendar,
    poll,
    addPerson,
    as,
    copies: () => copies(workspace.id),
    /** Meeting records by status, the deleted ones apart, and how many sit on her calendar. */
    entries: async () => {
      const rows = await db.owner<{ status: string; deleted: boolean }[]>`
        select e.status,r.deleted_at is not null as deleted from calendar_entries e
        join records r on r.id=e.record_id where e.workspace_id=${workspace.id}`;
      const [occupied] = await db.owner<{ n: number }[]>`select count(*)::int as n
        from calendar_entry_calendars where workspace_id=${workspace.id}`;
      return {
        statuses: [...new Set(rows.map((row) => row.status))].sort(),
        deleted: rows.filter((row) => row.deleted).length,
        records: rows.length,
        onCalendar: occupied?.n,
      };
    },
    busy: async () =>
      (
        await db.owner<{ n: number }[]>`select count(*)::int as n from calendar_busy
          where workspace_id=${workspace.id} and source_item_id like '%/%'`
      )[0]?.n,
  };
}

/** Dana's stored copies, by source (null for the primary) and state. */
async function copies(workspace: string) {
  const rows = await db.owner<{ source: string | null; state: string }[]>`
    select source,state from calendar_copies where workspace_id=${workspace}
    order by source nulls first,source_item_id`;
  const counts: Record<string, Record<string, number>> = {};
  for (const row of rows) {
    const source = row.source ?? 'primary';
    const bucket = counts[source] ?? {};
    bucket[row.state] = (bucket[row.state] ?? 0) + 1;
    counts[source] = bucket;
  }
  return counts;
}

describe('Connect Google Calendar through the real API, Postgres and bundle', () => {
  it('connects and finishes the first sync across continuation jobs', async () => {
    const google = fakeGoogle({ primary: { name: 'Dana', events: meetings(2100) } });
    const h = await setup(google);
    const cid = await h.connect();
    const runs = await h.drain();
    expect(runs.map((run) => [run.trigger, run.result.status])).toEqual([
      ['connect', 'succeeded'],
      ['job', 'succeeded'],
      ['job', 'succeeded'],
    ]);
    const [connection] =
      await db.owner`select state,last_error from extension_connections where id=${cid}`;
    expect(connection).toMatchObject({ state: 'active', last_error: null });
    const [row] = await db.owner`select state,synced_at,covered_from from calendars`;
    expect(row).toMatchObject({ state: 'active' });
    expect(row?.synced_at).not.toBeNull();
    expect(google.lists.at(-1)?.searchParams.get('pageToken')).toBe('2000');
    expect(await h.calendar()).toMatchObject({ freshness: 'fresh', connected: true });
  });

  it('says a failed connection needs a reconnect instead of syncing', async () => {
    const h = await setup(fakeGoogle({ primary: { name: 'Dana', events: meetings(3) } }));
    const cid = await h.connect();
    await h.drain();
    expect((await h.calendar()).needsReconnect).toBeUndefined();
    await db.owner`update extension_connections set state='setup_failed',last_error='provider_unauthorized' where id=${cid}`;
    expect(await h.calendar()).toMatchObject({ freshness: 'not_ready', needsReconnect: true });
  });

  it('syncs the calendars Dana picks, and hides one she unticks', async () => {
    const google = fakeGoogle({
      primary: {
        name: 'dana@example.test',
        events: [
          ...meetings(2, 'own', () => 'known@customer.test'),
          // A teammate whose calendar she subscribes to is still a guest who qualifies.
          ...meetings(1, 'eli', () => 'eli@team.test'),
        ],
      },
      'eli@team.test': { name: 'Eli', events: [] },
      'dana@work.test': {
        name: 'Work',
        events: [
          ...meetings(2, 'work', () => 'known@customer.test'),
          // Her own work address is a Person, but never qualifies her own meeting.
          ...meetings(1, 'self', () => 'dana@work.test'),
        ],
      },
      'family@group.calendar.google.com': {
        name: 'Family',
        events: meetings(2, 'family', () => 'known@customer.test'),
      },
    });
    const h = await setup(google);
    await h.addPerson('known@customer.test');
    await h.addPerson('dana@work.test');
    await h.addPerson('eli@team.test');
    await h.connect();
    await h.drain();
    const [mine] = await h.as('member').sources();
    expect(mine).toMatchObject({
      listed: true,
      sources: [
        { key: 'dana@example.test', name: 'dana@example.test', primary: true, mode: 'import' },
        { key: 'eli@team.test', name: 'Eli', primary: false, mode: 'off' },
        { key: 'dana@work.test', name: 'Work', primary: false, mode: 'off' },
        { key: 'family@group.calendar.google.com', name: 'Family', primary: false, mode: 'off' },
      ],
    });
    if (!mine) throw new Error('no calendar');
    expect(await h.copies()).toEqual({ primary: { live: 3 } });

    // Teammates never see or change her choices.
    expect(await h.as('admin').sources()).toEqual([]);
    expect(
      (await h.as('admin').choose(mine.id, mine.revision, { 'dana@work.test': 'import' })).status,
    ).toBe(404);

    const chose = await h.as('member').choose(mine.id, mine.revision, {
      'dana@work.test': 'import',
      'family@group.calendar.google.com': 'busy',
    });
    expect(chose.status, JSON.stringify(chose.body)).toBe(200);
    // Until the new calendars sync, their busy time is unknown.
    expect(await h.calendar()).toMatchObject({ freshness: 'not_ready' });
    const stale = await h.as('member').choose(mine.id, mine.revision, { 'dana@work.test': 'off' });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('revision_conflict');

    await h.poll();
    expect(await h.copies()).toEqual({
      primary: { live: 3 },
      'dana@work.test': { live: 2, busy: 1 },
      // Busy-only calendars keep times, as busy time rather than private events.
      'family@group.calendar.google.com': { busy: 2 },
    });
    // Two family blocks, and the work meeting with only her own address.
    expect(await h.busy()).toBe(3);
    expect(await h.calendar()).toMatchObject({ freshness: 'fresh' });
    expect(await h.entries()).toEqual({
      statuses: ['confirmed'],
      deleted: 0,
      records: 5,
      onCalendar: 5,
    });

    // Unticking hides at once, before any sync.
    const [now] = await h.as('member').sources();
    const off = await h.as('member').choose(mine.id, now?.revision ?? 0, {
      'dana@work.test': 'off',
      'family@group.calendar.google.com': 'off',
    });
    expect(off.status).toBe(200);
    expect(await h.copies()).toEqual({
      primary: { live: 3 },
      'dana@work.test': { unmatched: 2, withdrawn: 1 },
      'family@group.calendar.google.com': { withdrawn: 2 },
    });
    expect(await h.busy()).toBe(0);
    // Hiding a calendar takes its meetings off hers; it does not cancel them.
    const hidden = {
      statuses: ['confirmed'],
      deleted: 0,
      records: 5,
      onCalendar: 3,
    };
    expect(await h.entries()).toEqual(hidden);
    await h.poll();
    expect(await h.entries()).toEqual(hidden);
    expect((await h.copies())['dana@work.test']).toEqual({ unmatched: 2, withdrawn: 1 });

    // Ticking it again brings its meetings back at the next sync.
    const [again] = await h.as('member').sources();
    await h.as('member').choose(mine.id, again?.revision ?? 0, { 'dana@work.test': 'import' });
    await h.poll();
    expect((await h.copies())['dana@work.test']).toEqual({ live: 2, busy: 1 });

    // Import to Block booking only keeps the meetings, and only their times stay hers.
    const [last] = await h.as('member').sources();
    await h.as('member').choose(mine.id, last?.revision ?? 0, { 'dana@work.test': 'busy' });
    await h.poll();
    expect((await h.copies())['dana@work.test']).toEqual({ unmatched: 2, busy: 1 });
    expect(await h.entries()).toEqual(hidden);
    expect(await h.busy()).toBe(3);
  });

  it('keeps syncing after every calendar is switched off and one is back on', async () => {
    const h = await setup(
      fakeGoogle({ primary: { name: 'dana@example.test', events: meetings(2) } }),
    );
    await h.connect();
    await h.drain();
    const [mine] = await h.as('member').sources();
    if (!mine) throw new Error('no calendar');
    await h.as('member').choose(mine.id, mine.revision, { 'dana@example.test': 'off' });
    expect((await h.poll()).map((run) => run.result.status)).toEqual(['succeeded']);
    expect(await h.copies()).toEqual({ primary: { withdrawn: 2 } });
    const [off] = await h.as('member').sources();
    await h.as('member').choose(mine.id, off?.revision ?? 0, { 'dana@example.test': 'import' });
    expect((await h.poll()).map((run) => run.result.status)).toEqual(['succeeded']);
    expect(await h.copies()).toEqual({ primary: { busy: 2 } });
    expect(await h.calendar()).toMatchObject({ freshness: 'fresh' });
  });

  it('keeps her choices when Google refuses the list for another reason', async () => {
    const google = fakeGoogle({
      primary: { name: 'dana@example.test', events: [] },
      'dana@work.test': { name: 'Work', events: meetings(1, 'work') },
    });
    const h = await setup(google);
    await h.connect();
    await h.drain();
    const [mine] = await h.as('member').sources();
    if (!mine) throw new Error('no calendar');
    await h.as('member').choose(mine.id, mine.revision, { 'dana@work.test': 'busy' });
    await h.poll();
    google.options.listError = 'quotaExceeded';
    const runs = await h.poll(GOOGLE_CALENDAR.reconcile);
    expect(runs.map((run) => run.result)).toEqual([
      { status: 'failed', code: 'provider_calendar_refused' },
    ]);
    const [after] = await h.as('member').sources();
    expect(after).toMatchObject({
      listed: true,
      sources: [{ mode: 'import' }, { key: 'dana@work.test', mode: 'busy' }],
    });
    expect((await h.copies())['dana@work.test']).toEqual({ busy: 1 });
  });

  it('never keeps an unticked calendar while a sync of it runs', async () => {
    const h = await setup(
      fakeGoogle({
        primary: { name: 'dana@example.test', events: meetings(1) },
        'dana@work.test': { name: 'Work', events: meetings(300, 'work') },
      }),
    );
    await h.connect();
    await h.drain();
    const [mine] = await h.as('member').sources();
    if (!mine) throw new Error('no calendar');
    await h.as('member').choose(mine.id, mine.revision, { 'dana@work.test': 'busy' });
    const [current] = await h.as('member').sources();
    // The sync of the work calendar and unticking it race.
    const [, off] = await Promise.all([
      h.poll(),
      h.as('member').choose(mine.id, current?.revision ?? 0, { 'dana@work.test': 'off' }),
    ]);
    expect(off.status).toBe(200);
    await h.poll();
    const counts = (await h.copies())['dana@work.test'] ?? {};
    expect(Object.keys(counts).filter((state) => state !== 'withdrawn')).toEqual([]);
    expect(await h.busy()).toBe(0);
  });

  it('asks to reconnect when the grant cannot list calendars', async () => {
    const h = await setup(
      fakeGoogle({ primary: { name: 'Dana', events: meetings(1) } }, { canList: false }),
    );
    await h.connect();
    await h.drain();
    const [mine] = await h.as('member').sources();
    expect(mine).toMatchObject({
      listed: false,
      sources: [{ key: 'dana@example.test', primary: true, mode: 'import' }],
    });
    if (!mine) throw new Error('no calendar');
    const unknown = await h
      .as('member')
      .choose(mine.id, mine.revision, { 'other@x.test': 'import' });
    expect(unknown.status).toBe(422);
    expect(await h.copies()).toEqual({ primary: { busy: 1 } });
  });
});
