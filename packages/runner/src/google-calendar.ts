import { createHash } from 'node:crypto';
import {
  type ExecutionResult,
  type Invocation,
  isRetryLater,
  RetryLater,
  retryLaterResult,
} from '@retainer/extension';
import { RetainerApiError, RetainerClient } from '@retainer/sdk';
import { z } from 'zod';
import { GOOGLE_CALENDAR, GOOGLE_CALENDAR_SECRETS as secrets } from './google-calendar-contract.js';
import {
  CalendarProviderError,
  GOOGLE_EVENTS_URL as eventsUrl,
  googleCalendarPage,
  googleJson,
  normalizeGoogleEvent,
} from './google-calendar-provider.js';
import { scheduleGoogleEvent } from './google-calendar-tools.js';
import { apiFetch, transient } from './outcome.js';
import { readSecret } from './tamloot-access.js';
import { codeHash } from './tamloot-oauth.js';

const DAY = 86400_000;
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
const stateSchema = z.object({
  calendar: z.uuid(),
  generation: z.number().int().positive(),
  from: z.iso.datetime(),
  timeZone: z.string().default('UTC'),
  covered: windowSchema.optional(),
  syncToken: z.string().optional(),
  reconcileRequested: z.boolean().optional(),
  pending: z
    .object({
      token: z.number().int().positive(),
      window: windowSchema,
      full: z.boolean(),
      page: z.string().optional(),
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
  const [code, verifier, prior, previous, installation] = await Promise.all([
    readSecret(sdk, id, secrets.code),
    readSecret(sdk, id, secrets.verifier),
    readTokens(sdk, id),
    sdk.extensionKv(id, STATE_KEY),
    sdk.extension(id),
  ]);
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
  return async (url: URL, init?: RequestInit) => {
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
  let revision = saved.revision;
  const checkpoint = async (continuationToken?: number) => {
    const result = await sdk.extensionCheckpoint(id, {
      kv: { key: STATE_KEY, expectedRevision: revision, value: state },
      children:
        continuationToken !== undefined
          ? [
              {
                functionId: GOOGLE_CALENDAR.continue,
                input: {},
                dedupeKey: `continue:${continuationToken}:${createHash('sha256')
                  .update(state.pending?.page ?? '')
                  .digest('hex')}`,
              },
            ]
          : [],
    });
    if (result.revision !== undefined) revision = result.revision;
  };
  const begin = async (full: boolean) => {
    const window =
      full || !state.covered
        ? { from: state.from, to: new Date(Date.now() + 365 * DAY).toISOString() }
        : state.covered;
    const clock = await sdk.beginCalendarObservation({
      calendar: state.calendar,
      generation: state.generation,
      ...(full ? { window } : {}),
    });
    state.pending = { full, window, token: clock.token };
    await checkpoint();
    return state.pending;
  };
  if (invocation.functionId === GOOGLE_CALENDAR.reconcile) {
    state.reconcileRequested = true;
    if (state.pending) await checkpoint();
  }
  let pending = state.pending ?? (await begin(!!state.reconcileRequested || !state.syncToken));
  for (let pages = 0; pages < 15; pages++) {
    const url = new URL(eventsUrl);
    url.searchParams.set('singleEvents', 'true');
    url.searchParams.set('showDeleted', 'true');
    url.searchParams.set('maxResults', '50');
    if (pending.full) {
      url.searchParams.set('timeMin', pending.window.from);
      url.searchParams.set('timeMax', pending.window.to);
    } else if (state.syncToken) url.searchParams.set('syncToken', state.syncToken);
    if (pending.page) url.searchParams.set('pageToken', pending.page);
    const result = await request(url);
    if (result.status === 410 && !pending.full) {
      delete state.syncToken;
      pending = await begin(true);
      continue;
    }
    if (!result.ok) throw new CalendarProviderError('provider_calendar_refused');
    const page = googleCalendarPage.parse(result.body);
    const copies = page.items.flatMap((item) => {
      const copy = normalizeGoogleEvent(item, state.calendar, page.timeZone, pending.window);
      return copy ? [copy] : [];
    });
    const clock = { token: pending.token, generation: state.generation };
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
    await sdk.completeCalendarObservation(state.calendar, clock);
    state.syncToken = page.nextSyncToken;
    state.covered = pending.window;
    delete state.pending;
    if (pending.full) delete state.reconcileRequested;
    await checkpoint(state.reconcileRequested && pages === 14 ? pending.token : undefined);
    if (!state.reconcileRequested || pages === 14) return;
    pending = await begin(true);
  }
  if (!pending.page) throw new RetryLater({ code: 'provider_unavailable' });
  await checkpoint(pending.token);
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
