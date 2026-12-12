import { type ExecutionResult, type Invocation, lifecycleInputSchema } from '@retainer/extension';
import { RetainerClient } from '@retainer/sdk';
import { z } from 'zod';
import { executeEnrichment } from './enrichment.js';
import { ENRICHMENT_FUNCTION_IDS } from './enrichment-contract.js';
import { executeGmail } from './gmail.js';
import { GMAIL_FUNCTION_IDS } from './gmail-contract.js';
import { executeGoogleCalendar } from './google-calendar.js';
import { GOOGLE_CALENDAR_FUNCTION_IDS } from './google-calendar-contract.js';
import { executeGranola } from './granola.js';
import { GRANOLA_FUNCTION_IDS } from './granola-contract.js';
import { apiFetch, retryTransient } from './outcome.js';
import { executeResendInbox } from './resend-inbox.js';
import { RESEND_INBOX_FUNCTION_IDS } from './resend-inbox-contract.js';
import { executeTamloot } from './tamloot.js';
import { TAMLOOT_FUNCTION_IDS } from './tamloot-contract.js';
import { executeTreg } from './treg.js';
import { TREG_FUNCTION_IDS } from './treg-contract.js';
import { executeWebhookFixture, WEBHOOK_SETUP_ID, WEBHOOK_SYNC_ID } from './webhook-fixture.js';
import { executeWhatsApp, whatsappFunctionIds } from './whatsapp.js';

/** Permanent fixture identity. Production integrations add reviewed, build-time imports here. */
export const FIXTURE_FUNCTION_ID = '07c46550-e0f9-4f2e-b469-4a90931f1970';
export const FIXTURE_INSTALL_ID = 'c6b8b3eb-f68b-48af-b96f-a71352c2b2e6';
const fixtureInput = z.strictObject({
  sourceId: z.string().min(1).max(100),
  name: z.string().min(1).max(200),
});
export async function execute(
  invocation: Invocation,
  signal: AbortSignal,
  transport: typeof fetch = fetch,
): Promise<ExecutionResult> {
  if (whatsappFunctionIds.includes(invocation.functionId))
    return executeWhatsApp(invocation, signal, transport);
  if (GOOGLE_CALENDAR_FUNCTION_IDS.includes(invocation.functionId))
    return executeGoogleCalendar(invocation, signal, transport);
  if (GMAIL_FUNCTION_IDS.includes(invocation.functionId))
    return executeGmail(invocation, signal, transport);
  if (TAMLOOT_FUNCTION_IDS.includes(invocation.functionId))
    return executeTamloot(invocation, signal, transport);
  if (GRANOLA_FUNCTION_IDS.includes(invocation.functionId))
    return executeGranola(invocation, signal, transport);
  if (ENRICHMENT_FUNCTION_IDS.includes(invocation.functionId))
    return executeEnrichment(invocation, signal, transport);
  if (TREG_FUNCTION_IDS.includes(invocation.functionId))
    return executeTreg(invocation, signal, transport);
  if (RESEND_INBOX_FUNCTION_IDS.includes(invocation.functionId))
    return executeResendInbox(invocation, signal, transport);
  if ([WEBHOOK_SETUP_ID, WEBHOOK_SYNC_ID].includes(invocation.functionId))
    return executeWebhookFixture(invocation, signal, transport);
  if (![FIXTURE_FUNCTION_ID, FIXTURE_INSTALL_ID].includes(invocation.functionId))
    return { status: 'failed', code: 'function_not_bundled' };
  return retryTransient(() => executeFixture(invocation, signal, transport));
}
async function executeFixture(
  invocation: Invocation,
  signal: AbortSignal,
  transport: typeof fetch,
): Promise<ExecutionResult> {
  const sdk = new RetainerClient({
    baseUrl: invocation.apiOrigin,
    apiKey: invocation.runToken,
    fetch: apiFetch(transport, signal),
  });
  if (invocation.functionId === FIXTURE_INSTALL_ID) {
    if (!lifecycleInputSchema.safeParse(invocation.input).success)
      return { status: 'failed', code: 'invalid_input' };
    const previous = await sdk.extensionKv(invocation.installationId, 'setup');
    if (previous) return { status: 'succeeded' };
    await sdk.extensionCheckpoint(invocation.installationId, {
      children: [
        {
          functionId: FIXTURE_FUNCTION_ID,
          input: { sourceId: 'compose-fixture', name: 'Compose fixture company' },
          dedupeKey: 'fixture-install-child',
        },
      ],
      kv: { key: 'setup', expectedRevision: null, value: { started: true } },
    });
    return { status: 'succeeded' };
  }
  const input = fixtureInput.safeParse(invocation.input);
  if (!input.success) return { status: 'failed', code: 'invalid_input' };
  const company = invocation.bindings?.bindings.company;
  const object = company?.objects[0];
  const name = company?.fields.name;
  if (!object || !name) return { status: 'failed', code: 'binding_unavailable' };
  await sdk.createRecord(
    object.name,
    { values: { [name.name]: input.data.name } },
    `fixture:${input.data.sourceId}`,
  );
  return { status: 'succeeded' };
}
