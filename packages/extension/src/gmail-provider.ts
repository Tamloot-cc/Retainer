import { z } from 'zod';

export const gmailRegistrationId = '4c60fc8e-45f9-49c8-919e-5c05c947a9aa';

const maxResponseBytes = 4 * 1024 * 1024;
const apiError = z.object({
  error: z.object({
    code: z.union([z.number().int(), z.string()]).optional(),
    errors: z.array(z.object({ reason: z.string() })).default([]),
  }),
});

export class GmailProviderError extends Error {
  constructor(
    readonly code:
      | 'provider_unauthorized'
      | 'provider_forbidden'
      | 'provider_rate_limited'
      | 'provider_unavailable'
      | 'provider_invalid_request'
      | 'provider_invalid_response'
      | 'provider_content_too_large'
      | 'provider_identity_mismatch'
      | 'provider_connection_unavailable'
      | 'provider_scope_missing',
    readonly retry = false,
  ) {
    super(code);
  }
}

export async function readResponse<T>(
  response: Response,
  schema: z.ZodType<T>,
  signal: AbortSignal,
  limit = maxResponseBytes,
) {
  const reader = response.body?.getReader();
  if (!reader) throw new GmailProviderError('provider_invalid_response');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.length;
      if (bytes > limit) throw new GmailProviderError('provider_content_too_large');
      chunks.push(chunk.value);
    }
    return schema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch (error) {
    if (error instanceof GmailProviderError) throw error;
    if (signal.aborted) throw new GmailProviderError('provider_unavailable', true);
    // Provider bodies, URLs, and schema errors may carry mailbox data.
    throw new GmailProviderError('provider_invalid_response');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function gmailFailure(
  response: Response,
  signal: AbortSignal,
  mailboxRequest = false,
) {
  const body = await readResponse(response, apiError, signal, 64 * 1024).catch(() => undefined);
  if (signal.aborted) throw new GmailProviderError('provider_unavailable', true);
  const code = body?.error.code;
  if (response.status === 404 && mailboxRequest && code === 404) return 'gmail_not_found';
  if (response.status === 404 || response.status === 424 || code === 'invalid_credentials')
    throw new GmailProviderError('provider_connection_unavailable');
  if (
    response.status === 401 ||
    (mailboxRequest &&
      response.status === 403 &&
      body?.error.errors.some(({ reason }) => reason === 'insufficientPermissions'))
  )
    throw new GmailProviderError('provider_unauthorized');
  if (
    response.status === 429 ||
    body?.error.errors.some(({ reason }) =>
      ['rateLimitExceeded', 'userRateLimitExceeded'].includes(reason),
    )
  )
    throw new GmailProviderError('provider_rate_limited', true);
  if (response.status === 403) throw new GmailProviderError('provider_forbidden');
  if (response.status >= 500) throw new GmailProviderError('provider_unavailable', true);
  throw new GmailProviderError('provider_invalid_request');
}
