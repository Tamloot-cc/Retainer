import type { CustomerPreviewRunner } from '../customer-agents/service.js';
import { invokeLambda, type LambdaInvoke } from '../worker/lambda-driver.js';

/** The API's own deadline is shorter; this only bounds a stuck invoke. */
const PREVIEW_TIMEOUT_MS = 175_000;

/**
 * Hosted: the `agent` function's native `customer-preview` event, invoked
 * synchronously. The API runs without internet access, so it cannot reach
 * the function URL the browser streams chats from.
 */
export function lambdaCustomerPreview(
  functionName: string,
  invoke: LambdaInvoke = invokeLambda,
): CustomerPreviewRunner {
  return async (job) => {
    let payload: unknown;
    try {
      const response = await invoke(
        functionName,
        new TextEncoder().encode(JSON.stringify({ kind: 'customer-preview', ...job })),
        AbortSignal.timeout(PREVIEW_TIMEOUT_MS),
      );
      if (response.FunctionError || !response.Payload) return { ok: false, reason: 'unavailable' };
      payload = JSON.parse(Buffer.from(response.Payload).toString('utf8'));
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
    const { result, error } = (payload ?? {}) as { result?: unknown; error?: unknown };
    if (result && typeof result === 'object') return { ok: true, result };
    return {
      ok: false,
      reason: error === 'customer_runtime_unavailable' ? 'unavailable' : 'failed',
    };
  };
}
