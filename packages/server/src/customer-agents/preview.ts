import type { CustomerPreviewRunner } from './service.js';

const PREVIEW_TIMEOUT_MS = 175_000;

/** Self-hosted: the agent container's `POST /customers/:id/run`. */
export function httpCustomerPreview(
  origin: string,
  runtimeSecret: string,
  transport: typeof fetch = fetch,
): CustomerPreviewRunner {
  return async ({ conversationId, admission, text }) => {
    let reply: Response;
    try {
      reply = await transport(new URL(`/customers/${conversationId}/run`, origin), {
        method: 'POST',
        redirect: 'error',
        headers: { authorization: `Bearer ${runtimeSecret}`, 'content-type': 'application/json' },
        body: JSON.stringify({ admission, text }),
        signal: AbortSignal.timeout(PREVIEW_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
    if (!reply.ok) {
      await reply.body?.cancel().catch(() => {});
      return { ok: false, reason: 'failed' };
    }
    return { ok: true, result: (await reply.json()) as object };
  };
}
