import type { VoiceAgentDefinition } from '@retainer/shared';
import { requestHash } from '../idempotency.js';

/** Keep instructions and tool descriptions because they determine purpose and tool use. */
function voiceUse(definition: VoiceAgentDefinition) {
  const { name: _name, voice, ...use } = definition;
  const {
    greeting: _greeting,
    outboundGreeting,
    voice: _voice,
    maxSeconds: _maxSeconds,
    ...settings
  } = voice;
  return {
    ...use,
    voice: { ...settings, outbound: !!outboundGreeting },
  };
}

export function voiceAccessScope(
  definition: VoiceAgentDefinition,
  contracts: unknown,
  accounts: unknown,
  uses: unknown,
) {
  return requestHash({ definition: voiceUse(definition), contracts, accounts, uses });
}

type AccountUse = {
  definition: VoiceAgentDefinition;
  contracts: {
    tools: unknown;
    owners: Record<
      string,
      {
        id: string;
        sourceAccountId: string;
        installationId: string;
      }
    >;
  };
};

/** Live calls through a reviewed plan retain the reviewed capabilities and accounts. */
export function sameVoiceAccountUse(left: AccountUse, right: AccountUse) {
  const digest = ({ definition, contracts }: AccountUse) =>
    requestHash({
      use: voiceUse(definition),
      tools: contracts.tools,
      owners: Object.fromEntries(
        Object.entries(contracts.owners).map(([name, { id, sourceAccountId, installationId }]) => [
          name,
          { id, sourceAccountId, installationId },
        ]),
      ),
    });
  return (
    digest(left) === digest(right) &&
    right.definition.voice.maxSeconds <= left.definition.voice.maxSeconds
  );
}
