import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Sql } from '../db/client.js';
import { inWorkspace } from '../db/tx.js';

/**
 * A speech provider's delivery (recording spec §6.2). It is a hint: the
 * route checks the signature, finds the attempt by the ID Retainer gave the
 * provider, saves the provider's `request_id` when the answer to the start
 * was lost, and marks the recording due. It reads nothing else, and the
 * result itself is always fetched by its ID.
 */

/** A delivery older than this is refused (§6.2). */
const TOLERANCE_SECONDS = 30 * 60;
/** Larger deliveries are refused unread; the result is fetched anyway. */
export const DELIVERY_MAX_BYTES = 16 * 1024 * 1024;

/**
 * `ElevenLabs-Signature: t=<unix seconds>,v0=<hex HMAC-SHA256 of "t.body">`.
 * Every `v0` is tried, so a rotated secret's old signature does no harm.
 */
export function verifySpeechSignature(
  header: string | null,
  body: string | Buffer,
  secret: string,
  now = Date.now(),
): boolean {
  if (!header) return false;
  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const [key, value] = part.trim().split('=', 2);
    if (key === 't' && value && /^\d{1,12}$/.test(value)) timestamp = Number(value);
    if (key === 'v0' && value && /^[a-f0-9]{64}$/i.test(value))
      signatures.push(value.toLowerCase());
  }
  if (timestamp === undefined || signatures.length === 0) return false;
  if (Math.abs(now / 1000 - timestamp) > TOLERANCE_SECONDS) return false;
  const expected = Buffer.from(
    createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex'),
  );
  return signatures.some((signature) => timingSafeEqual(Buffer.from(signature), expected));
}

const metadataSchema = z.object({ attempt: z.uuid() });
const deliverySchema = z.object({
  data: z.object({
    request_id: z.string().min(1).max(200).nullish(),
    // Sent as a JSON string; returned as given or parsed.
    webhook_metadata: z.union([z.string(), z.record(z.string(), z.unknown())]).nullish(),
  }),
});

/** The attempt and request a delivery names, or null when it names none of ours. */
export function readDelivery(body: string): { attempt: string; requestId: string | null } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const delivery = deliverySchema.safeParse(parsed);
  if (!delivery.success) return null;
  let metadata: unknown = delivery.data.data.webhook_metadata;
  if (typeof metadata === 'string')
    try {
      metadata = JSON.parse(metadata);
    } catch {
      return null;
    }
  const named = metadataSchema.safeParse(metadata);
  if (!named.success) return null;
  return { attempt: named.data.attempt, requestId: delivery.data.data.request_id ?? null };
}

/**
 * Applies a delivery. Repeated, late and out-of-order deliveries are safe:
 * each only marks a recording due or queues a delete.
 */
export async function receiveDelivery(
  sql: Sql,
  delivery: { attempt: string; requestId: string | null },
): Promise<'due' | 'stale' | 'unknown'> {
  const [found] = await sql<{ workspace_id: string; recording_id: string }[]>`
    select * from retainer_transcription_attempt(${delivery.attempt})`;
  if (!found) {
    // A workspace whose deletion is scheduled: keep only the provider's
    // reference, so its copy is deleted if the workspace is removed (§11).
    if (delivery.requestId)
      await sql`select retainer_note_transcription_request(${delivery.attempt}::uuid,${delivery.requestId})`;
    return 'unknown';
  }
  return inWorkspace(sql, found.workspace_id, async (tx) => {
    await tx`update transcription_attempts set request_id=coalesce(request_id,${delivery.requestId})
      where id=${delivery.attempt}`;
    const [marked] = await tx<{ id: string }[]>`
      update recordings set due_at=least(due_at,clock_timestamp())
      where id=${found.recording_id} and attempt_id=${delivery.attempt}
        and (status='joined' or (status='done' and transcript='pending'))
      returning id`;
    if (marked) return 'due';
    // No longer the recording's attempt: only its transcript's delete is due.
    await tx`update transcription_attempts set
        state=case when state in ('done','failed','refused') then state else 'abandoned' end,
        finished_at=coalesce(finished_at,clock_timestamp()),
        delete_due_at=coalesce(delete_due_at,clock_timestamp())
      where id=${delivery.attempt} and state<>'done'`;
    return 'stale';
  });
}
