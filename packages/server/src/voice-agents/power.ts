import type { VoiceAgentDefinition } from '@retainer/shared';
import { requestHash } from '../idempotency.js';

export const same = (a: unknown, b: unknown) => requestHash(a ?? null) === requestHash(b ?? null);

const subset = (before: string[], after: string[]) => after.every((item) => before.includes(item));

const power = ({ description: _, ...rest }: VoiceAgentDefinition['actions'][number]) => rest;

/** Whether an edit lets a voice agent do, read or record more than the version before it. */
export function addsVoicePower(before: VoiceAgentDefinition, after: VoiceAgentDefinition) {
  return (
    after.actions.some(
      (action) => !before.actions.some((prior) => same(power(action), power(prior))),
    ) ||
    !subset(before.records.match, after.records.match) ||
    !subset(before.records.links, after.records.links) ||
    !subset(before.records.brief, after.records.brief) ||
    before.event !== after.event ||
    !same(before.handOver, after.handOver) ||
    after.voice.maxSeconds > before.voice.maxSeconds ||
    after.voice.silenceSeconds > before.voice.silenceSeconds ||
    (after.voice.record && !before.voice.record) ||
    (!!after.voice.outboundGreeting && !before.voice.outboundGreeting)
  );
}
