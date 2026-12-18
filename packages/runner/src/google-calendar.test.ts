import type { Invocation } from '@retainer/extension';
import { RetainerClient } from '@retainer/sdk';
import { expect, it } from 'vitest';
import { executeGoogleCalendar } from './google-calendar.js';
import { GOOGLE_CALENDAR } from './google-calendar-contract.js';
import { googleEventId, scheduleGoogleEvent } from './google-calendar-tools.js';
import { codeHash } from './tamloot-oauth.js';

const installationId = 'abfad8f2-e6ed-4dd5-a3de-17c248bdd3b3';
const calendar = '57826bbe-fc76-4ae4-91e1-0532565bfe1b';
const entry = '9d327d0f-1610-4d11-9224-9bfb0d33e450';
const person = '912a9643-304d-4438-85be-863beb276a11';

it.each([
  { scenario: 'the first OAuth exchange', retry: false },
  { scenario: 'a retry with an expired saved token', retry: true },
])('connects after $scenario', async ({ retry }) => {
  const seen: string[] = [];
  const identity = Buffer.from(
    JSON.stringify({ sub: 'google-account', email: 'calendar@example.test' }),
  ).toString('base64url');
  const respond: typeof fetch = async (raw, init) => {
    const url = new URL(String(raw));
    seen.push(`${url.hostname}${url.pathname}`);
    if (url.hostname === 'oauth2.googleapis.com') {
      if (retry) {
        expect(String(init?.body)).toContain('grant_type=refresh_token');
        expect(String(init?.body)).toContain('refresh_token=refresh');
        return Response.json({ access_token: 'refreshed', expires_in: 3600 });
      }
      expect(String(init?.body)).toContain('code_verifier=proof');
      return Response.json({
        id_token: `header.${identity}.signature`,
        access_token: 'access',
        refresh_token: 'refresh',
        scope: 'openid email https://www.googleapis.com/auth/calendar.events',
        expires_in: 3600,
      });
    }
    if (url.hostname === 'www.googleapis.com') {
      expect(new Headers(init?.headers).get('authorization')).toBe(
        retry ? 'Bearer refreshed' : 'Bearer access',
      );
      return Response.json({ timeZone: 'Asia/Jerusalem' });
    }
    if (url.pathname.endsWith('/oauthCode')) return Response.json({ value: 'staged', revision: 1 });
    if (url.pathname.endsWith('/oauthVerifier'))
      return Response.json({ value: 'proof', revision: 1 });
    if (url.pathname.endsWith('/oauthTokens')) {
      if (init?.method === 'PUT') {
        const saved = JSON.parse(String(init.body));
        expect(saved.expectedRevision).toBe(retry ? 1 : null);
        expect(JSON.parse(saved.value)).toMatchObject({
          accessToken: retry ? 'refreshed' : 'access',
          refreshToken: 'refresh',
        });
        return Response.json({ revision: retry ? 2 : 1 });
      }
      if (retry)
        return Response.json({
          revision: 1,
          value: JSON.stringify({
            code: codeHash('staged'),
            account: 'google-account',
            email: 'calendar@example.test',
            accessToken: 'expired',
            refreshToken: 'refresh',
            expiresAt: Date.now() - 1000,
          }),
        });
      return Response.json({ error: { code: 'connection_required' } }, { status: 409 });
    }
    if (url.pathname.endsWith('/google-calendar-sync')) return Response.json(null);
    if (url.pathname.endsWith(installationId))
      return Response.json({ settings: { historyDays: 90 } });
    if (url.pathname.endsWith('/oauth-client'))
      return Response.json({
        clientId: 'client',
        clientSecret: 'secret',
        redirectUri: 'https://retainer.test/app/connect/callback',
        tokenEndpoint: 'https://oauth2.googleapis.com/token',
      });
    if (url.pathname.endsWith('/calendar/member')) {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        account: 'google-account',
        email: 'calendar@example.test',
        timeZone: 'Asia/Jerusalem',
      });
      return Response.json({ id: calendar, generation: 1 });
    }
    if (url.pathname.endsWith('/checkpoint')) {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        children: [{ functionId: GOOGLE_CALENDAR.continue }],
        kv: { value: { calendar, generation: 1 } },
      });
      return Response.json({ ids: ['first-sync'], revision: 1 });
    }
    throw new Error('unexpected call');
  };
  let active = 0;
  let peak = 0;
  const transport: typeof fetch = async (raw, init) => {
    active += 1;
    peak = Math.max(peak, active);
    try {
      return await respond(raw, init);
    } finally {
      active -= 1;
    }
  };
  const invocation: Invocation = {
    protocolVersion: 1,
    runId: '2e2f7b7f-bcce-4212-a0ce-85cdd33780da',
    attempt: 1,
    installationId,
    releaseDigest: 'b'.repeat(64),
    functionId: GOOGLE_CALENDAR.connect,
    input: {},
    apiOrigin: 'https://retainer.test',
    runToken: 'fixture',
    deadline: '2030-01-02T12:00:00Z',
  };
  expect(await executeGoogleCalendar(invocation, new AbortController().signal, transport)).toEqual({
    status: 'succeeded',
  });
  expect(seen).toContain('oauth2.googleapis.com/token');
  expect(peak).toBeLessThanOrEqual(2);
});

it.each([
  { guests: [{ person }], attendees: [{ email: 'dana@example.test' }], notify: 'all' },
  { guests: [], attendees: [], notify: 'none' },
] as const)(
  'reuses the event ID after a duplicate create with notify=$notify',
  async ({ guests, attendees, notify }) => {
    const job = 'agent-calendar:stable-operation';
    const eventId = googleEventId(job);
    const called: string[] = [];
    const clients = new RetainerClient({
      baseUrl: 'https://retainer.test',
      fetch: async (raw, init) => {
        const path = new URL(String(raw)).pathname;
        if (path.endsWith('/guest-emails')) {
          called.push('resolve');
          expect(JSON.parse(String(init?.body))).toEqual({ records: [person] });
          return Response.json({ emails: ['dana@example.test'] });
        }
        if (path.endsWith('/observations')) {
          called.push('observe');
          expect(JSON.parse(String(init?.body))).toEqual({ calendar, generation: 1 });
          return Response.json({ generation: 1, token: 8 });
        }
        if (path.endsWith('/copies')) {
          called.push('publish');
          expect(JSON.parse(String(init?.body))).toMatchObject({
            token: 8,
            copies: [{ sourceItemId: eventId, change: 'entry' }],
          });
          return Response.json({ accepted: 1, entries: { [eventId]: entry } });
        }
        throw new Error('unexpected call');
      },
    });
    const output = await scheduleGoogleEvent(
      clients,
      async (url, init) => {
        if (init?.method === 'POST') {
          called.push('invite');
          expect(url.searchParams.get('sendUpdates')).toBe(notify);
          expect(JSON.parse(String(init.body))).toMatchObject({
            id: eventId,
            attendees,
            conferenceData: { createRequest: { requestId: eventId } },
          });
          return { ok: false, status: 409, body: null };
        }
        called.push('read-existing');
        expect(url.pathname.endsWith(eventId)).toBe(true);
        return {
          ok: true,
          status: 200,
          body: {
            id: eventId,
            iCalUID: 'synthetic@example.test',
            summary: 'Planning call',
            start: { dateTime: '2030-01-02T09:00:00Z' },
            end: { dateTime: '2030-01-02T10:00:00Z' },
            organizer: { email: 'calendar@example.test', self: true },
            attendees,
            htmlLink: 'https://calendar.google.com/calendar/event?event=fixture',
          },
        };
      },
      { calendar, generation: 1, timeZone: 'UTC' },
      GOOGLE_CALENDAR.create,
      job,
      {
        title: 'Planning call',
        start: '2030-01-02T09:00:00Z',
        end: '2030-01-02T10:00:00Z',
        timeZone: 'UTC',
        guests,
        notify,
      },
    );
    expect(output).toMatchObject({ entry, eventId });
    expect(eventId).toMatch(/^[0-9a-v]{52}$/);
    expect(called).toEqual([
      ...(guests.length ? ['resolve'] : []),
      'observe',
      'invite',
      'read-existing',
      'publish',
    ]);
  },
);

it('finishes a resumed incremental sync and still reconciles the full window', async () => {
  const window = { from: '2030-01-01T00:00:00Z', to: '2031-01-01T00:00:00Z' };
  const state = {
    calendar,
    generation: 1,
    from: window.from,
    covered: window,
    guestScan: 'complete',
    syncToken: 'incremental-sync',
    pending: { token: 3, window, full: false, page: 'resumed-page' },
  };
  const completed: number[] = [];
  const reads: string[] = [];
  let revision = 1;
  let saved: unknown;
  const transport: typeof fetch = async (raw, init) => {
    const url = new URL(String(raw));
    if (url.hostname === 'www.googleapis.com') {
      if (url.searchParams.has('syncToken')) {
        expect(url.searchParams.get('pageToken')).toBe('resumed-page');
        reads.push('incremental');
        return Response.json({ timeZone: 'UTC', nextSyncToken: 'after-incremental' });
      }
      expect(url.searchParams.get('timeMin')).toBe(window.from);
      expect(url.searchParams.has('pageToken')).toBe(false);
      reads.push('full');
      return Response.json({ timeZone: 'UTC', nextSyncToken: 'after-full' });
    }
    if (url.pathname.endsWith('/oauthTokens'))
      return Response.json({
        value: JSON.stringify({
          code: 'code',
          account: 'account',
          email: 'calendar@example.test',
          accessToken: 'access',
          refreshToken: 'refresh',
          expiresAt: Date.now() + 3600_000,
        }),
        revision: 1,
      });
    if (url.pathname.endsWith('/google-calendar-sync'))
      return Response.json({ value: state, revision });
    if (url.pathname.endsWith('/checkpoint')) {
      const { kv } = JSON.parse(String(init?.body));
      expect(kv.expectedRevision).toBe(revision);
      saved = kv.value;
      return Response.json({ ids: [], revision: ++revision });
    }
    if (url.pathname.endsWith('/scans')) return Response.json({ generation: 1, token: 4 });
    if (url.pathname.endsWith('/sources')) return Response.json({ revision: 1, sources: [] });
    if (url.pathname.endsWith('/synced')) {
      completed.push(JSON.parse(String(init?.body)).token);
      return Response.json({ completed: true });
    }
    throw new Error(`unexpected request: ${url.pathname}`);
  };
  const result = await executeGoogleCalendar(
    {
      protocolVersion: 1,
      runId: '2e2f7b7f-bcce-4212-a0ce-85cdd33780da',
      attempt: 1,
      installationId,
      releaseDigest: 'b'.repeat(64),
      functionId: GOOGLE_CALENDAR.reconcile,
      input: {},
      apiOrigin: 'https://retainer.test',
      runToken: 'fixture',
      deadline: '2030-01-02T12:00:00Z',
    },
    new AbortController().signal,
    transport,
  );
  expect(result).toEqual({ status: 'succeeded' });
  expect(completed).toEqual([3, 4]);
  expect(reads).toEqual(['incremental', 'full']);
  // The token written before sources resumes as the primary calendar's.
  expect(saved).toMatchObject({ syncTokens: { primary: 'after-full' }, sourcesRevision: 1 });
  expect(saved).not.toHaveProperty('syncToken');
  expect(saved).not.toHaveProperty('reconcileRequested');
});

it('reads the choices again when they change before the observation opens', async () => {
  const state = { calendar, generation: 1, from: '2030-01-01T00:00:00Z', listedAt: Date.now() };
  const opened: unknown[] = [];
  let reads = 0;
  let revision = 1;
  const transport: typeof fetch = async (raw, init) => {
    const url = new URL(String(raw));
    if (url.hostname === 'www.googleapis.com')
      return Response.json({ timeZone: 'UTC', nextSyncToken: 'next' });
    if (url.pathname.endsWith('/oauthTokens'))
      return Response.json({
        value: JSON.stringify({
          code: 'code',
          account: 'account',
          email: 'calendar@example.test',
          accessToken: 'access',
          refreshToken: 'refresh',
          expiresAt: Date.now() + 3600_000,
        }),
        revision: 1,
      });
    if (url.pathname.endsWith('/google-calendar-sync'))
      return Response.json({ value: state, revision });
    if (url.pathname.endsWith('/sources')) {
      reads += 1;
      return Response.json({ revision: reads === 1 ? 2 : 3, sources: [] });
    }
    if (url.pathname.endsWith('/scans')) {
      const body = JSON.parse(String(init?.body));
      opened.push(body.sources);
      // The member saved between the first read and this call.
      if (body.sources === 2)
        return Response.json(
          { error: { code: 'sources_changed', message: 'read them again' } },
          { status: 409 },
        );
      return Response.json({ generation: 1, token: 7 });
    }
    if (url.pathname.endsWith('/checkpoint'))
      return Response.json({ ids: [], revision: ++revision });
    if (url.pathname.endsWith('/synced')) return Response.json({ completed: true });
    throw new Error(`unexpected request: ${url.pathname}`);
  };
  const result = await executeGoogleCalendar(
    {
      protocolVersion: 1,
      runId: '2e2f7b7f-bcce-4212-a0ce-85cdd33780da',
      attempt: 1,
      installationId,
      releaseDigest: 'b'.repeat(64),
      functionId: GOOGLE_CALENDAR.incremental,
      input: { scheduledAt: '2030-01-02T12:00:00Z' },
      apiOrigin: 'https://retainer.test',
      runToken: 'fixture',
      deadline: '2030-01-02T12:00:00Z',
    },
    new AbortController().signal,
    transport,
  );
  expect(result).toEqual({ status: 'succeeded' });
  expect(opened).toEqual([2, 3]);
});

it.each([true, false])(
  'checks the live guests immediately before moving a fenced booking (outside guest: %s)',
  async (outside) => {
    const clients = new RetainerClient({
      baseUrl: 'https://retainer.test',
      apiKey: 'fixture',
      fetch: async (raw) => {
        const path = new URL(String(raw)).pathname;
        if (path.endsWith('/copy'))
          return Response.json({
            calendar,
            sourceItemId: 'provider-entry',
            generation: 1,
            familyEmails: ['patient@example.test'],
          });
        if (path.endsWith('/observations')) return Response.json({ token: 1, generation: 1 });
        if (path.endsWith('/copies'))
          return Response.json({ accepted: 1, entries: { 'provider-entry': entry } });
        throw Error('unexpected call');
      },
    });
    const methods: string[] = [];
    const move = scheduleGoogleEvent(
      clients,
      async (_url, init) => {
        methods.push(init?.method ?? 'GET');
        return {
          ok: true,
          status: 200,
          body: {
            id: 'provider-entry',
            iCalUID: 'fixture@example.test',
            organizer: { email: 'calendar@example.test', self: true },
            attendees: [
              { email: 'calendar@example.test', organizer: true },
              { email: outside ? 'outside@example.test' : 'patient@example.test' },
            ],
            start: { dateTime: '2030-01-02T09:00:00Z' },
            end: { dateTime: '2030-01-02T10:00:00Z' },
          },
        };
      },
      { calendar, generation: 1, timeZone: 'UTC' },
      GOOGLE_CALENDAR.update,
      'move',
      {
        entry,
        start: '2030-01-02T10:00:00Z',
        end: '2030-01-02T11:00:00Z',
        timeZone: 'UTC',
        notify: 'all',
      },
    );
    if (outside) {
      await expect(move).rejects.toMatchObject({ code: 'job_family_fence' });
      expect(methods).toEqual(['GET']);
    } else {
      await expect(move).resolves.toMatchObject({ entry });
      expect(methods).toEqual(['GET', 'PATCH']);
    }
  },
);
