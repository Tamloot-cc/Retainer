import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { VerificationInvocation, VerificationResult } from '@retainer/extension';
import { authenticated, WHATSAPP, webhookObservation } from '@retainer/extension/whatsapp-provider';
import { z } from 'zod';
import { GRANOLA, granolaNoteId, granolaTime } from './granola-contract.js';

export const FIXTURE_WEBHOOK_ID = 'fb7bdabc-490a-412b-8687-72f2f6f30ba9';
export const FIXTURE_VERIFIER_TIMEOUT_ID = '33bb3e43-557d-45ed-8f81-5baf6ee0f66d';
const signature = z.string().regex(/^v1,[A-Za-z0-9+/]{43}=$/);

/** Standard Webhooks v1: https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md */
export function verifyStandardWebhook(
  input: VerificationInvocation,
  now = Date.now(),
): string | null {
  const id = input.headers['webhook-id'],
    stamp = input.headers['webhook-timestamp'];
  if (
    !id ||
    id.length > 500 ||
    id.includes('.') ||
    [...id].some((char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127) ||
    !stamp ||
    !/^[0-9]{1,12}$/.test(stamp) ||
    Math.abs(now / 1000 - Number(stamp)) > 300
  )
    return null;
  if (!input.secret.startsWith('whsec_')) return null;
  const encoded = input.secret.slice(6),
    key = Buffer.from(encoded, 'base64');
  if (key.length < 24 || key.length > 64 || key.toString('base64') !== encoded) return null;
  const expected = createHmac('sha256', key)
    .update(`${id}.${stamp}.`)
    .update(Buffer.from(input.rawBody, 'base64'))
    .digest();
  for (const part of (input.headers['webhook-signature'] ?? '').split(' ')) {
    if (!signature.safeParse(part).success) continue;
    const supplied = Buffer.from(part.slice(3), 'base64');
    if (supplied.length === expected.length && timingSafeEqual(supplied, expected)) return id;
  }
  return null;
}

/** Reviewed static imports only. A verifier receives no SDK, fetch transport or CRM credential. */
export async function verifyWebhook(input: VerificationInvocation): Promise<VerificationResult> {
  if (input.functionId === WHATSAPP.verifier) {
    const raw = Buffer.from(input.rawBody, 'base64');
    if (!authenticated(raw, input.headers['x-webhook-signature'], input.secret))
      return { status: 'rejected' };
    try {
      const result = webhookObservation(
        JSON.parse(raw.toString('utf8')),
        input.headers['x-webhook-event'],
      );
      if (
        result &&
        result.messageId.length <= 500 &&
        result.accountId.length <= 500 &&
        (result.evidence.origin?.length ?? 0) <= 100
      ) {
        const { evidence } = result;
        return {
          status: 'verified',
          deliveryId: createHash('sha256').update(raw).digest('hex'),
          externalId: result.messageId,
          accountId: result.accountId,
          evidence: {
            direction: evidence.direction,
            ...(evidence.origin && evidence.origin.length <= 100
              ? { origin: evidence.origin }
              : {}),
            ...(evidence.counterparty ? { counterparty: evidence.counterparty } : {}),
            group: evidence.group ?? false,
            failed: evidence.failed ?? false,
            ...(evidence.code === undefined ? {} : { code: evidence.code }),
          },
        };
      }
    } catch {
      return { status: 'invalid_payload' };
    }
    return { status: 'invalid_payload' };
  }
  // Deliberately unresponsive development fixture proves host-enforced termination.
  if (input.functionId === FIXTURE_VERIFIER_TIMEOUT_ID) return new Promise(() => {});
  if (![FIXTURE_WEBHOOK_ID, GRANOLA.verifier].includes(input.functionId))
    return { status: 'rejected' };
  const deliveryId = verifyStandardWebhook(input);
  if (!deliveryId) return { status: 'rejected' };
  try {
    if (input.functionId === GRANOLA.verifier) {
      const payload = z
        .object({
          event_id: z.uuid(),
          event_type: z.enum(['note.generated', 'note.edited', 'note.access_granted']),
          note_id: granolaNoteId,
          occurred_at: granolaTime,
        })
        .parse(JSON.parse(Buffer.from(input.rawBody, 'base64').toString('utf8')));
      if (payload.event_id !== deliveryId) return { status: 'rejected' };
      return { status: 'verified', deliveryId, externalId: payload.note_id };
    }
    const payload = z
      .strictObject({ externalId: z.string().min(1).max(500) })
      .parse(JSON.parse(Buffer.from(input.rawBody, 'base64').toString('utf8')));
    return { status: 'verified', deliveryId, externalId: payload.externalId };
  } catch {
    return { status: 'rejected' };
  }
}
