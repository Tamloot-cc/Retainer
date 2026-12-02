import { randomBytes } from 'node:crypto';
import type { ExecutionResult, Invocation } from '@retainer/extension';
import { WHATSAPP, WHATSAPP_CLEANUP_PROGRESS } from '@retainer/extension/whatsapp-provider';
import { RetainerApiError, RetainerClient } from '@retainer/sdk';
import { z } from 'zod';
import { apiFetch, retryTransient } from './outcome.js';

export const whatsappFunctionIds: string[] = [
  WHATSAPP.setup,
  WHATSAPP.poll,
  WHATSAPP.sync,
  WHATSAPP.cleanup,
];

export async function executeWhatsApp(
  invocation: Invocation,
  signal: AbortSignal,
  transport: typeof fetch,
): Promise<ExecutionResult> {
  return retryTransient(async () => {
    const id = invocation.installationId;
    const fetchApi = apiFetch(transport, signal);
    const sdk = new RetainerClient({
      baseUrl: invocation.apiOrigin,
      apiKey: invocation.runToken,
      fetch: fetchApi,
    });
    const call = async (action: 'context' | 'provision' | 'run') => {
      const response = await fetchApi(
        new URL(`/v1/extensions/${id}/runtime/whatsapp/${action}`, invocation.apiOrigin),
        {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: { authorization: `Bearer ${invocation.runToken}` },
        },
      );
      const body: unknown = await response.json();
      if (!response.ok) {
        const error = z
          .object({ error: z.object({ code: z.string(), message: z.string() }) })
          .parse(body);
        throw new RetainerApiError(response.status, error.error.code, error.error.message);
      }
      return body;
    };
    if (invocation.functionId === WHATSAPP.setup) {
      const { accountId } = z.object({ accountId: z.string() }).parse(await call('context'));
      await sdk.verifySource(id, { sharing: 'workspace', accountId });
      await sdk.prepareExtensionWebhook(id, { route: WHATSAPP.route });
      try {
        await sdk.extensionSecret(id, 'signing');
      } catch (error) {
        if (!(error instanceof RetainerApiError) || error.code !== 'connection_required')
          throw error;
        await sdk.setExtensionSecret(id, 'signing', {
          value: randomBytes(32).toString('hex'),
          expectedRevision: null,
        });
      }
      const { subscriptionId } = z
        .object({ subscriptionId: z.string() })
        .parse(await call('provision'));
      await sdk.bindExtensionWebhook(id, { route: WHATSAPP.route, subscriptionId });
    } else {
      const { pending, progressed } = z
        .object({ pending: z.boolean().optional(), progressed: z.boolean().optional() })
        .parse(await call('run'));
      if (pending)
        return {
          status: 'retry',
          code: progressed ? WHATSAPP_CLEANUP_PROGRESS : 'provider_cleanup_pending',
          retryAfterSeconds: 60,
        };
    }
    return { status: 'succeeded' };
  });
}
