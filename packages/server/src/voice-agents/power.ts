import type { VoiceAgentDefinition } from '@retainer/shared';
import { sameValue } from '../idempotency.js';

const subset = (before: string[], after: string[]) => after.every((item) => before.includes(item));

type Action = VoiceAgentDefinition['actions'][number];

const power = ({ description: _, channels: __, ...rest }: Action) => rest;

/** The same action, whatever its description says and wherever it works. */
export const sameAction = (a: Action, b: Action) => sameValue(power(a), power(b));

/** Nothing more than before: the same action, in no place it did not already work. */
const within = (prior: Action, { channels }: Action) =>
  !prior.channels || (!!channels && subset(prior.channels, channels));

/** Whether an edit lets a voice agent do, read or record more than the version before it. */
export function addsVoicePower(before: VoiceAgentDefinition, after: VoiceAgentDefinition) {
  return (
    after.actions.some(
      (action) =>
        !before.actions.some((prior) => sameAction(prior, action) && within(prior, action)),
    ) ||
    !subset(before.records.match, after.records.match) ||
    !subset(before.records.links, after.records.links) ||
    !subset(before.records.brief, after.records.brief) ||
    before.event !== after.event ||
    !sameValue(before.handOver, after.handOver) ||
    after.voice.maxSeconds > before.voice.maxSeconds ||
    after.voice.silenceSeconds > before.voice.silenceSeconds ||
    (after.voice.record && !before.voice.record) ||
    (!!after.voice.outboundGreeting && !before.voice.outboundGreeting)
  );
}
