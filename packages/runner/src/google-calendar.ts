import { createHash } from 'node:crypto';
import {
  type ExecutionResult,
  type Invocation,
  isRetryLater,
  retryLaterResult,
} from '@retainer/extension';
import { RetainerApiError, RetainerClient } from '@retainer/sdk';
import type { CalendarSource } from '@retainer/shared';
import { z } from 'zod';
import { GOOGLE_CALENDAR, GOOGLE_CALENDAR_SECRETS as secrets } from './google-calendar-contract.js';
import {
  CalendarProviderError,
  GOOGLE_CALENDAR_LIST_URL as calendarListUrl,
  GOOGLE_EVENTS_URL as eventsUrl,
  googleCalendarListPage,
  googleCalendarPage,
  googleEventsUrl,
  googleJson,
  normalizeGoogleEvent,
} from './google-calendar-provider.js';
import { scheduleGoogleEvent } from './google-calendar-tools.js';
import { apiFetch, transient } from './outcome.js';
import { readSecret } from './tamloot-access.js';
import { codeHash } from './tamloot-oauth.js';

const DAY = 86400_000;
const HOUR = 3600_000;
const SCOPE = 'https://www.googleapis.com/auth/calendar.events';
const STATE_KEY = 'google-calendar-sync';
const tokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive(),
  scope: z.string().optional(),
  id_token: z.string().optional(),
});
const tokenStore = z.object({
  code: z.string(),
  account: z.string(),
  email: z.email(),
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresAt: z.number().positive(),
});
type Tokens = z.infer<typeof tokenStore>;
const windowSchema = z.object({ from: z.iso.datetime(), to: z.iso.datetime() });
/** The primary calendar, by Google's alias; other calendars go by their IDs. */
const PRIMARY = 'primary';
const chosenSchema = z.object({
  key: z.string().min(1),
  primary: z.boolean(),
  mode: z.enum(['import', 'busy']),
});
const stateSchema = z.object({
  calendar: z.uuid(),
  generation: z.number().int().positive(),
  from: z.iso.datetime(),
  timeZone: z.string().default('UTC'),
  covered: windowSchema.optional(),
  /** Tracks the one-time full scan under the guest-sharing grant. */
  guestScan: z.enum(['pending', 'complete']).optional(),
  /** Written before calendar sources: the primary calendar's sync token. */
  syncToken: z.string().optional(),
  /** Each chosen calendar's sync token, by source key. */
  syncTokens: z.record(z.string(), z.string()).optional(),
  /** The source choices the last completed pass synced. */
  sourcesRevision: z.number().int().positive().optional(),
  /** When the member's calendar list was last reported to core. */
  listedAt: z.number().nonnegative().optional(),
  reconcileRequested: z.boolean().optional(),
  pending: z
    .object({
      token: z.number().int().positive(),
      window: windowSchema,
      full: z.boolean(),
      page: z.string().optional(),
      revision: z.number().int().positive().default(1),
      sources: z.array(chosenSchema).default([{ key: PRIMARY, primary: true, mode: 'import' }]),
      index: z.number().int().nonnegative().default(0),
      tokens: z.record(z.string(), z.string()).default({}),
    })
    .optional(),
});

async function readTokens(sdk: RetainerClient, id: string) {
  const secret = await readSecret(sdk, id, secrets.tokens);
  return secret
    ? { tokens: tokenStore.parse(JSON.parse(secret.value)), revision: secret.revision }
    : null;
}

async function exchange(
  sdk: RetainerClient,
  id: string,
  transport: typeof fetch,
  signal: AbortSignal,
  grant: Record<string, string>,
) {
  const client = await sdk.extensionOAuthClient(id);
  const endpoint = new URL(client.tokenEndpoint);
  if (endpoint.origin !== 'https://oauth2.googleapis.com')
    throw new CalendarProviderError('invalid_oauth_client');
  const result = await googleJson(transport, endpoint, signal, {
    method: 'POST',
    body: new URLSearchParams({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      ...grant,
      ...(grant.grant_type === 'authorization_code' ? { redirect_uri: client.redirectUri } : {}),
    }),
  });
  if (!result.ok) {
    const code = z.object({ error: z.string() }).safeParse(result.body).data?.error;
    throw new CalendarProviderError(
      code === 'invalid_grant' ? 'provider_unauthorized' : 'provider_token_refused',
    );
  }
  const parsed = tokenResponse.safeParse(result.body);
  if (!parsed.success) throw new CalendarProviderError('provider_invalid_tokens');
  return parsed.data;
}

async function saveTokens(
  sdk: RetainerClient,
  id: string,
  tokens: Tokens,
  revision: number | null,
) {
  const saved = await sdk.setExtensionSecret(id, secrets.tokens, {
    value: JSON.stringify(tokens),
    expectedRevision: revision,
  });
  return { tokens, revision: saved.revision };
}

async function connect(
  sdk: RetainerClient,
  id: string,
  transport: typeof fetch,
  signal: AbortSignal,
) {
  // At most two extensions-API requests at a time: setup shares that API with
  // browser traffic and other runners.
  const [code, verifier] = await Promise.all([
    readSecret(sdk, id, secrets.code),
    readSecret(sdk, id, secrets.verifier),
  ]);
  const [prior, previous] = await Promise.all([
    readTokens(sdk, id),
    sdk.extensionKv(id, STATE_KEY),
  ]);
  const installation = await sdk.extension(id);
  const history = z
    .number()
    .int()
    .min(0)
    .max(3650)
    .safeParse(installation.settings.historyDays ?? 90);
  if (!history.success) throw new CalendarProviderError('invalid_history_days');
  const hashedCode = code ? codeHash(code.value) : null;
  let saved = prior;
  if (!saved || (hashedCode && saved.tokens.code !== hashedCode)) {
    if (!code || !verifier || !hashedCode) throw new CalendarProviderError('provider_unauthorized');
    const answer = await exchange(sdk, id, transport, signal, {
      grant_type: 'authorization_code',
      code: code.value,
      code_verifier: verifier.value,
    });
    if (!answer.scope?.split(/\s+/).includes(SCOPE))
      throw new CalendarProviderError('calendar_scope_missing');
    if (!answer.refresh_token || !answer.id_token)
      throw new CalendarProviderError('provider_invalid_tokens');
    const payload = answer.id_token.split('.')[1];
    if (!payload) throw new CalendarProviderError('provider_invalid_identity');
    const identity = z
      .object({ sub: z.string().min(1), email: z.email() })
      .parse(JSON.parse(Buffer.from(payload, 'base64url').toString()));
    if (prior && prior.tokens.account !== identity.sub)
      throw new CalendarProviderError('account_mismatch');
    const tokens = {
      code: hashedCode,
      account: identity.sub,
      email: identity.email,
      accessToken: answer.access_token,
      refreshToken: answer.refresh_token,
      expiresAt: Date.now() + answer.expires_in * 1000,
    };
    saved = await saveTokens(sdk, id, tokens, prior?.revision ?? null);
  }
  const primary = new URL(eventsUrl);
  primary.searchParams.set('maxResults', '1');
  primary.searchParams.set('fields', 'timeZone');
  const request = await authorizedGoogle(sdk, id, transport, signal, saved);
  const result = await request(primary);
  if (!result.ok)
    throw new CalendarProviderError(
      result.status === 401 ? 'provider_unauthorized' : 'provider_calendar_refused',
    );
  const { timeZone } = googleCalendarPage.parse(result.body);
  const calendar = await sdk.registerMemberCalendar({
    account: saved.tokens.account,
    email: saved.tokens.email,
    timeZone,
    syncInterval: 300,
  });
  const remembered = stateSchema.safeParse(previous?.value).data;
  await sdk.extensionCheckpoint(id, {
    children: [
      {
        functionId: GOOGLE_CALENDAR.continue,
        input: {},
        // Not `connect:…`: the server queues this connect job under
        // `connect:<connection generation>`, and a child with the same key
        // would collide with its own parent and fail the connect.
        dedupeKey: `first-sync:${calendar.generation}`,
      },
    ],
    kv: {
      key: STATE_KEY,
      expectedRevision: previous?.revision ?? null,
      value: {
        calendar: calendar.id,
        generation: calendar.generation,
        timeZone,
        // The first sync lists the member's calendars: a connect run cannot write yet.
        from: remembered?.from ?? new Date(Date.now() - history.data * DAY).toISOString(),
      },
    },
  });
}

async function authorizedGoogle(
  sdk: RetainerClient,
  id: string,
  transport: typeof fetch,
  signal: AbortSignal,
  initial?: { tokens: Tokens; revision: number },
) {
  let token = initial ?? (await readTokens(sdk, id));
  if (!token) throw new CalendarProviderError('provider_unauthorized');
  const refresh = async () => {
    if (!token) throw new CalendarProviderError('provider_unauthorized');
    const answer = await exchange(sdk, id, transport, signal, {
      grant_type: 'refresh_token',
      refresh_token: token.tokens.refreshToken,
    });
    token = await saveTokens(
      sdk,
      id,
      {
        ...token.tokens,
        accessToken: answer.access_token,
        refreshToken: answer.refresh_token ?? token.tokens.refreshToken,
        expiresAt: Date.now() + answer.expires_in * 1000,
      },
      token.revision,
    );
  };
  if (token.tokens.expiresAt <= Date.now() + 60_000) await refresh();
  const call = async (url: URL, init?: RequestInit) => {
    if (!token) throw new CalendarProviderError('provider_unauthorized');
    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${token.tokens.accessToken}`);
    let result = await googleJson(transport, url, signal, { ...init, headers });
    if (result.status === 401) {
      await refresh();
      headers.set('authorization', `Bearer ${token.tokens.accessToken}`);
      result = await googleJson(transport, url, signal, { ...init, headers });
    }
    if (result.status === 401) throw new CalendarProviderError('provider_unauthorized');
    return result;
  };
  return Object.assign(call, { email: token.tokens.email });
}

type Request = Awaited<ReturnType<typeof authorizedGoogle>>;
type ChosenSource = z.infer<typeof chosenSchema>;

/**
 * Lists the member's calendars and reports them to core as sources
 * (calendars spec 5.7). Without the list permission, only the primary is
 * reported, and the member is asked to reconnect.
 */
async function refreshSources(
  sdk: RetainerClient,
  request: Request,
  calendar: { calendar: string; generation: number },
) {
  const sources: { key: string; name: string; primary: boolean }[] = [];
  let listed = true;
  let page: string | undefined;
  // Google caps a page at 250 calendars, and core accepts at most 250.
  do {
    const url = new URL(calendarListUrl);
    url.searchParams.set('maxResults', '250');
    url.searchParams.set(
      'fields',
      'items(id,summary,summaryOverride,primary,hidden,deleted),nextPageToken',
    );
    if (page) url.searchParams.set('pageToken', page);
    const result = await request(url);
    // Only a grant without the list permission lists the primary alone; any
    // other refusal, such as a quota, must not drop the member's choices.
    if (
      result.status === 403 &&
      /insufficientPermissions|ACCESS_TOKEN_SCOPE_INSUFFICIENT/.test(JSON.stringify(result.body))
    ) {
      listed = false;
      break;
    }
    if (!result.ok) throw new CalendarProviderError('provider_calendar_refused');
    const list = googleCalendarListPage.parse(result.body);
    for (const item of list.items) {
      if (item.deleted || (item.hidden && !item.primary)) continue;
      const name = (item.summaryOverride || item.summary || item.id).trim().slice(0, 500);
      sources.push({ key: item.id, name: name || item.id, primary: item.primary === true });
    }
    if (list.nextPageToken && list.nextPageToken === page)
      throw new CalendarProviderError('provider_pagination_stalled');
    page = list.nextPageToken;
  } while (page && sources.length < 250);
  listed &&= sources.some((source) => source.primary);
  return sdk.reportCalendarSources(calendar.calendar, {
    generation: calendar.generation,
    listed,
    sources: listed
      ? sources.slice(0, 250)
      : [{ key: request.email, name: request.email, primary: true }],
  });
}

/** The calendars to sync: every source the member did not switch off. */
function chosenSources(choice: { sources: CalendarSource[] }): ChosenSource[] {
  if (!choice.sources.length) return [{ key: PRIMARY, primary: true, mode: 'import' }];
  return choice.sources
    .filter((source) => source.mode !== 'off')
    .map((source) => ({
      key: source.primary ? PRIMARY : source.key,
      primary: source.primary,
      mode: source.mode as ChosenSource['mode'],
    }));
}

async function sync(
  sdk: RetainerClient,
  id: string,
  invocation: Invocation,
  transport: typeof fetch,
  signal: AbortSignal,
) {
  const [saved, request] = await Promise.all([
    sdk.extensionKv(id, STATE_KEY),
    authorizedGoogle(sdk, id, transport, signal),
  ]);
  if (!saved) throw new CalendarProviderError('provider_unauthorized');
  const state = stateSchema.parse(saved.value);
  if (state.syncToken) {
    // Before sources, the primary calendar's token was the only one.
    state.syncTokens = { [PRIMARY]: state.syncToken, ...state.syncTokens };
    delete state.syncToken;
  }
  let revision = saved.revision;
  const checkpoint = async (continuation?: { token: number; index: number }) => {
    const page = createHash('sha256')
      .update(state.pending?.page ?? '')
      .digest('hex');
    const result = await sdk.extensionCheckpoint(id, {
      kv: { key: STATE_KEY, expectedRevision: revision, value: state },
      children: continuation
        ? [
            {
              functionId: GOOGLE_CALENDAR.continue,
              input: {},
              dedupeKey: `continue:${continuation.token}:${continuation.index}:${page}`,
            },
          ]
        : [],
    });
    if (result.revision !== undefined) revision = result.revision;
  };
  // Old connections can have both a cursor and a partly completed scan under
  // the old grant. Start a fresh observation and checkpoint it before sending copies.
  if (!state.guestScan) {
    state.guestScan = 'pending';
    delete state.pending;
    state.reconcileRequested = true;
  }
  const reconcile = invocation.functionId === GOOGLE_CALENDAR.reconcile;
  let listed: { revision: number; sources: CalendarSource[] } | undefined;
  if (reconcile) state.reconcileRequested = true;
  if (!state.pending && (reconcile || Date.now() - (state.listedAt ?? 0) > HOUR)) {
    // The list just reported is also the latest choice; no need to read it back.
    listed = await refreshSources(sdk, request, state);
    state.listedAt = Date.now();
  }
  const begin = async (full: boolean) => {
    for (let attempt = 1; ; attempt++) {
      const choice = listed ?? (await sdk.calendarSources(state.calendar));
      listed = undefined;
      const sources = chosenSources(choice);
      const tokens = state.syncTokens ?? {};
      const scan =
        full ||
        !!state.reconcileRequested ||
        state.sourcesRevision !== choice.revision ||
        sources.some((source) => !tokens[source.key]);
      const window =
        scan || !state.covered
          ? { from: state.from, to: new Date(Date.now() + 365 * DAY).toISOString() }
          : state.covered;
      let clock: { token: number };
      try {
        clock = await sdk.beginCalendarObservation({
          calendar: state.calendar,
          generation: state.generation,
          sources: choice.revision,
          ...(scan ? { window } : {}),
        });
      } catch (error) {
        // The member saved new choices since they were read: read them again.
        if (attempt < 3 && error instanceof RetainerApiError && error.code === 'sources_changed')
          continue;
        throw error;
      }
      state.pending = {
        full: scan,
        window,
        token: clock.token,
        revision: choice.revision,
        sources,
        index: 0,
        tokens: {},
      };
      await checkpoint();
      return state.pending;
    }
  };
  if (reconcile && state.pending) await checkpoint();
  let pending = state.pending ?? (await begin(false));
  // Each event is written as a record, so a job also stops after enough of them
  // to stay well inside its timeout; the continuation job reads on.
  for (let pages = 0, events = 0; pages < 8 && events < 1000; pages++) {
    const source = pending.sources[pending.index];
    if (!source) {
      // Every chosen calendar is read (or none is chosen): the pass is complete.
      const { completed } = await sdk.completeCalendarObservation(state.calendar, {
        token: pending.token,
        generation: state.generation,
      });
      if (!completed) {
        // A newer pass closed this observation, or the member changed their choices.
        pending = await begin(true);
        continue;
      }
      state.syncTokens = pending.tokens;
      state.sourcesRevision = pending.revision;
      state.covered = pending.window;
      delete state.pending;
      if (pending.full) {
        delete state.reconcileRequested;
        state.guestScan = 'complete';
      }
      if (!state.reconcileRequested) {
        await checkpoint();
        return;
      }
      pending = await begin(true);
      continue;
    }
    const url = new URL(googleEventsUrl(source));
    url.searchParams.set('singleEvents', 'true');
    url.searchParams.set('showDeleted', 'true');
    url.searchParams.set('maxResults', '250');
    if (pending.full) {
      url.searchParams.set('timeMin', pending.window.from);
      url.searchParams.set('timeMax', pending.window.to);
    } else {
      const token = state.syncTokens?.[source.key];
      if (token) url.searchParams.set('syncToken', token);
    }
    if (pending.page) url.searchParams.set('pageToken', pending.page);
    const result = await request(url);
    if (result.status === 410 && !pending.full) {
      delete state.syncTokens;
      pending = await begin(true);
      continue;
    }
    const clock = { token: pending.token, generation: state.generation };
    if (!source.primary && result.status === 404) {
      // A calendar the member left since it was listed: list again, which takes
      // its meetings off their calendar, and read the rest.
      listed = await refreshSources(sdk, request, state);
      state.listedAt = Date.now();
    } else {
      if (!result.ok) throw new CalendarProviderError('provider_calendar_refused');
      const page = googleCalendarPage.parse(result.body);
      const copies = page.items.map((item) =>
        normalizeGoogleEvent(item, state.calendar, page.timeZone, pending.window, {
          ...(source.primary ? {} : { source: source.key }),
          busyOnly: source.mode === 'busy',
        }),
      );
      events += copies.length;
      for (let offset = 0; offset < copies.length; offset += 50) {
        await sdk.syncCalendarCopies({ ...clock, copies: copies.slice(offset, offset + 50) });
      }
      if (page.nextPageToken) {
        if (pending.page === page.nextPageToken)
          throw new CalendarProviderError('provider_pagination_stalled');
        pending.page = page.nextPageToken;
        await checkpoint();
        continue;
      }
      if (!page.nextSyncToken) throw new CalendarProviderError('provider_cursor_missing');
      pending.tokens[source.key] = page.nextSyncToken;
    }
    delete pending.page;
    pending.index += 1;
    await checkpoint();
  }
  await checkpoint({ token: pending.token, index: pending.index });
}

export async function executeGoogleCalendar(
  invocation: Invocation,
  signal: AbortSignal,
  transport = fetch,
): Promise<ExecutionResult> {
  const sdk = new RetainerClient({
    baseUrl: invocation.apiOrigin,
    apiKey: invocation.runToken,
    fetch: apiFetch(transport, signal),
  });
  const id = invocation.installationId;
  try {
    if (
      [GOOGLE_CALENDAR.create, GOOGLE_CALENDAR.update, GOOGLE_CALENDAR.cancel].some(
        (fn) => fn === invocation.functionId,
      )
    ) {
      const [saved, request] = await Promise.all([
        sdk.extensionKv(id, STATE_KEY),
        authorizedGoogle(sdk, id, transport, signal),
      ]);
      const calendar = stateSchema.parse(saved?.value);
      const output = await scheduleGoogleEvent(
        sdk,
        request,
        calendar,
        invocation.functionId,
        invocation.toolKey ?? invocation.runId,
        invocation.input,
        invocation.toolKey?.startsWith('job-action:'),
      );
      return { status: 'succeeded', output };
    }
    if (invocation.functionId === GOOGLE_CALENDAR.connect)
      await connect(sdk, id, transport, signal);
    else await sync(sdk, id, invocation, transport, signal);
    return { status: 'succeeded' };
  } catch (error) {
    const result = transient(error);
    if (isRetryLater(result)) return retryLaterResult(result);
    if (error instanceof CalendarProviderError || error instanceof RetainerApiError)
      return { status: 'failed', code: error.code };
    return { status: 'failed', code: 'provider_invalid_response' };
  }
}
