import type { AgentDefinition } from '@retainer/shared';
import { z } from 'zod';
import type { Json } from '../assignment-runtime/types.js';
import type { Tx } from '../db/tx.js';
import { type Address, refuseOwned, SendRefused } from './addresses.js';
import { type AgentNumber, agentNumber, personTargets } from './whatsapp.js';

/** The phone as an agent sees it (agents-rebuild-step-3 §4.1): its number, and what a call will be. */

export const lostNumber = (id: string) =>
  new SendRefused(
    'channel_unavailable',
    `The phone number of this agent (${id}) no longer belongs to the workspace.`,
    { numberId: id },
  );

/** The number an agent calls from, or the refusal that names it. Never another number. */
async function callingNumber(
  tx: Tx,
  workspaceId: string,
  definition: AgentDefinition,
): Promise<AgentNumber> {
  const id = definition.channels.phone?.numberId;
  if (!id) throw new SendRefused('invalid_input', 'This agent has no phone number.');
  const number = await agentNumber(tx, workspaceId, id);
  if (!number) throw lostNumber(id);
  return number;
}

/** What a call will be, fixed when it is decided and read again when it is placed. */
export const phoneEnvelope = z.object({
  numberId: z.uuid(),
  from: z.string(),
  to: z.string(),
  brief: z.string(),
  opening: z.string(),
});
export type PhoneEnvelope = z.infer<typeof phoneEnvelope>;

export const callAddress = ({
  numberId,
  from,
  to,
}: Pick<PhoneEnvelope, 'numberId' | 'from' | 'to'>): Address => ({
  channel: 'phone',
  numberId,
  number: from,
  person: to,
});

/** Resolves a call of the model. Throws `SendRefused` for one that cannot be placed. */
export async function decidePhoneCall(
  tx: Tx,
  workspaceId: string,
  jobId: string,
  definition: AgentDefinition,
  input: { to: string; brief: string; opening: string },
): Promise<{ input: Json; resolvedInput: PhoneEnvelope; targets: string[] }> {
  const number = await callingNumber(tx, workspaceId, definition);
  const envelope = { numberId: number.id, from: number.number, ...input };
  await refuseOwned(tx, workspaceId, callAddress(envelope), jobId);
  const { targets } = await personTargets(tx, workspaceId, input.to);
  return { input, resolvedInput: envelope, targets };
}
