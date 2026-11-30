import { randomBytes, randomUUID } from 'node:crypto';
import { type Invocation, isRetryLater, retryLaterResult } from '@retainer/extension';
import { beforeAll, describe, expect, it } from 'vitest';
import { executeGoogleCalendar } from '../../../runner/src/google-calendar.js';
import { googleCalendarManifest } from '../../../runner/src/google-calendar-contract.js';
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

/** A calendar of `count` meetings, five hours apart from 80 days ago. */
function fakeGoogle(count: number) {
  const now = Date.now();
  const items = Array.from({ length: count }, (_, n) => {
    const start = new Date(now - 80 * DAY + n * 5 * 3600_000);
    return {
      id: `event${n}`,
      iCalUID: `event${n}@google.com`,
      status: 'confirmed',
      updated: new Date(now - DAY).toISOString(),
      summary: `Meeting ${n}`,
      start: { dateTime: start.toISOString(), timeZone: 'UTC' },
      end: { dateTime: new Date(+start + 1800_000).toISOString() },
      organizer: { email: 'dana@example.test', self: true },
      attendees: [
        { email: 'dana@example.test', self: true, organizer: true, responseStatus: 'accepted' },
        { email: `guest${n % 7}@other.test`, responseStatus: 'needsAction' },
      ],
    };
  });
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
    if (url.searchParams.get('fields') === 'timeZone') return Response.json({ timeZone: 'UTC' });
    lists.push(url);
    const size = Number(url.searchParams.get('maxResults'));
    const offset = Number(url.searchParams.get('pageToken') ?? 0);
    return Response.json({
      timeZone: 'UTC',
      items: items.slice(offset, offset + size),
      ...(offset + size < items.length
        ? { nextPageToken: String(offset + size) }
        : { nextSyncToken: 'sync-1' }),
    });
  };
  return { transport, lists };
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
  return { connect, drain, calendar };
}

describe('Connect Google Calendar through the real API, Postgres and bundle', () => {
  it('connects and finishes the first sync across continuation jobs', async () => {
    const google = fakeGoogle(800);
    const h = await setup(google);
    const cid = await h.connect();
    const runs = await h.drain();
    // The first sync's child must not reuse the connect job's own dedupe key.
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
    expect(google.lists.at(-1)?.searchParams.get('pageToken')).toBe('750');
    expect(await h.calendar()).toMatchObject({ freshness: 'fresh', connected: true });
  });

  it('says a failed connection needs a reconnect instead of syncing', async () => {
    const h = await setup(fakeGoogle(3));
    const cid = await h.connect();
    await h.drain();
    expect((await h.calendar()).needsReconnect).toBeUndefined();
    await db.owner`update extension_connections set state='setup_failed',last_error='provider_unauthorized' where id=${cid}`;
    expect(await h.calendar()).toMatchObject({ freshness: 'not_ready', needsReconnect: true });
  });
});
