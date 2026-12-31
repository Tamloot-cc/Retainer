import type { Sql } from '../db/client.js';
import type { JobRules } from '../job-runtime/types.js';
import { twilioDialer } from '../voice-agent-runtime/twilio.js';
import { OutboundCalls } from './outbound.js';
import type { VoiceAgents } from './service.js';

/** Calls for this deployment, or undefined until it has a voice runtime, a dialer and public origins. */
export function outboundCalls(
  sql: Sql,
  agents: VoiceAgents,
  publicOrigin: string | undefined,
  rules: JobRules,
) {
  const { dialer, twilio, voice } = agents.options;
  const place = dialer ?? (twilio && twilioDialer(twilio.accountSid, twilio.authToken));
  if (!place || !voice?.origin.startsWith('https://') || !publicOrigin) return undefined;
  return new OutboundCalls(sql, agents, { dialer: place, publicOrigin, rules });
}
