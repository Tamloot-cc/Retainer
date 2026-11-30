import { createHash } from 'node:crypto';
import { GmailProviderError, gmailFailure, readResponse } from '@retainer/extension/gmail-provider';
import { z } from 'zod';

const apiOrigin = 'https://backend.composio.dev/api/v3.1';
const fullMailboxScope = 'https://mail.google.com/';
const authConfigId = z.string().regex(/^ac_[A-Za-z0-9_-]{1,252}$/);
export const gmailConnectionId = z.string().regex(/^ca_[A-Za-z0-9_-]{1,252}$/);
export const gmailUserId = z.string().regex(/^retainer-gmail-[a-f0-9]{64}$/);
export const gmailAuthConfig = () =>
  authConfigId.safeParse(process.env.RETAINER_GMAIL_COMPOSIO_AUTH_CONFIG_ID).data;
type Config = { apiKey: string; authConfigId: string };
type Mailbox = { connectionId: string; userId: string };

export function gmailAttemptUserId(workspaceId: string, memberId: string, attemptId: string) {
  const digest = createHash('sha256')
    .update(JSON.stringify([workspaceId, memberId, attemptId]))
    .digest('hex');
  return `retainer-gmail-${digest}`;
}

async function request(
  apiKey: string,
  path: string,
  signal: AbortSignal,
  body?: Record<string, unknown>,
  method = body ? 'POST' : 'GET',
) {
  try {
    return await fetch(apiOrigin + path, {
      method,
      headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal,
    });
  } catch {
    throw new GmailProviderError('provider_unavailable', true);
  }
}

const connectLink = z.object({
  redirect_url: z.url().refine((link) => {
    const url = new URL(link);
    return url.origin === 'https://connect.composio.dev' && !url.username && !url.password;
  }),
  connected_account_id: gmailConnectionId,
  expires_at: z.iso.datetime({ offset: true }),
});

export async function createGmailConnectLink(config: Config, userId: string, signal: AbortSignal) {
  const res = await request(config.apiKey, '/connected_accounts/link', signal, {
    auth_config_id: config.authConfigId,
    user_id: userId,
  });
  if (!res.ok) await gmailFailure(res, signal);
  const data = await readResponse(res, connectLink, signal, 64 * 1024);
  return {
    connectLink: data.redirect_url,
    connectionId: data.connected_account_id,
    expiresAt: data.expires_at,
  };
}

const account = z.object({
  id: gmailConnectionId,
  user_id: z.string(),
  toolkit: z.object({ slug: z.string() }),
  auth_config: z.object({ id: authConfigId }),
  status: z.string(),
  is_disabled: z.boolean(),
});
const accountGrant = account.extend({
  state: z
    .object({
      val: z.object({ scope: z.union([z.string(), z.array(z.string())]).nullish() }).optional(),
    })
    .nullable()
    .optional(),
});

/** A Gmail account of this attempt's Composio user, under the configured auth config. */
function ownsAccount(row: z.infer<typeof account>, config: Config, userId: string) {
  return (
    row.user_id === userId &&
    row.auth_config.id === config.authConfigId &&
    row.toolkit.slug === 'gmail'
  );
}

export async function verifyGmailGrant(
  config: Config,
  { connectionId, userId }: Mailbox,
  signal: AbortSignal,
) {
  const res = await request(config.apiKey, `/connected_accounts/${connectionId}`, signal);
  if (!res.ok) await gmailFailure(res, signal);
  const grant = await readResponse(res, accountGrant, signal, 128 * 1024);
  if (grant.id !== connectionId || !ownsAccount(grant, config, userId))
    throw new GmailProviderError('provider_identity_mismatch');
  if (!grant.is_disabled && ['INITIALIZING', 'INITIATED'].includes(grant.status)) return false;
  if (grant.is_disabled || grant.status !== 'ACTIVE')
    throw new GmailProviderError('provider_connection_unavailable');
  const scope = grant.state?.val?.scope;
  const scopes = typeof scope === 'string' ? scope.split(/\s+/) : scope;
  if (!scopes?.includes(fullMailboxScope)) throw new GmailProviderError('provider_scope_missing');
  return true;
}

const accounts = z.object({
  items: z.array(account),
  next_cursor: z.string().nullable().optional(),
});

/** Use the attempt entity to find even accounts created before a lost link response. */
export async function listGmailAttemptConnections(
  config: Config,
  userId: string,
  signal: AbortSignal,
) {
  const query = new URLSearchParams({
    user_ids: userId,
    toolkit_slugs: 'gmail',
    auth_config_ids: config.authConfigId,
    limit: '10',
  });
  const matches = new Set<string>();
  const seenCursors = new Set<string>();
  do {
    const res = await request(config.apiKey, `/connected_accounts?${query}`, signal);
    if (!res.ok) await gmailFailure(res, signal);
    const page = await readResponse(res, accounts, signal, 256 * 1024);
    for (const row of page.items) if (ownsAccount(row, config, userId)) matches.add(row.id);
    if (!page.next_cursor) return [...matches];
    if (seenCursors.has(page.next_cursor))
      throw new GmailProviderError('provider_invalid_response');
    seenCursors.add(page.next_cursor);
    query.set('cursor', page.next_cursor);
  } while (!signal.aborted);
  throw new GmailProviderError('provider_unavailable', true);
}

export async function deleteGmailConnection(
  apiKey: string,
  connectionId: string,
  signal: AbortSignal,
) {
  const res = await request(
    apiKey,
    `/connected_accounts/${connectionId}`,
    signal,
    undefined,
    'DELETE',
  );
  if (!res.ok && res.status !== 404) await gmailFailure(res, signal);
  await res.body?.cancel().catch(() => {});
}

const proxyError = z.object({
  error: z.object({ slug: z.string() }),
});

const proxyResponse = z.object({ status: z.number().int().min(200).max(599), data: z.unknown() });

export async function proxyGmail(
  apiKey: string,
  { connectionId, userId }: Mailbox,
  path: string,
  query: URLSearchParams,
  signal: AbortSignal,
  body?: Record<string, unknown>,
): Promise<Response> {
  const endpoint = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`);
  // Keep repeated metadataHeaders and encode opaque Google page tokens as data.
  endpoint.search = query.toString();
  const res = await request(apiKey, '/tools/execute/proxy', signal, {
    connected_account_id: connectionId,
    user_id: userId,
    endpoint: endpoint.toString(),
    method: body ? 'POST' : 'GET',
    body,
  });
  if (!res.ok) {
    const failure = await readResponse(res, proxyError, signal, 64 * 1024).catch(() => undefined);
    if (signal.aborted) throw new GmailProviderError('provider_unavailable', true);
    // Outer errors describe the broker. Google errors are inside the proxy envelope.
    const slug = failure?.error.slug;
    if (
      slug === 'ConnectedAccount_ResourceNotFound' ||
      slug === 'TOOL_AUTH_BadConnectedAccountState'
    )
      throw new GmailProviderError('provider_connection_unavailable');
    if (res.status === 429) throw new GmailProviderError('provider_rate_limited', true);
    if (!slug || res.status >= 500 || [401, 403, 410].includes(res.status))
      throw new GmailProviderError('provider_unavailable', true);
    throw new GmailProviderError('provider_invalid_request');
  }
  const { status, data } = await readResponse(res, proxyResponse, signal);
  if ([204, 205, 304].includes(status)) return new Response(null, { status });
  if (data === undefined) throw new GmailProviderError('provider_invalid_response');
  return Response.json(data, { status });
}
