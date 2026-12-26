import type { AutomationPreviewResult, VoiceAgentDefinition } from '@retainer/shared';
import type { Caller } from '../caller.js';
import { AppError } from '../errors.js';
import { CustomerConversations } from './conversation.js';
import type { VoiceAgents } from './service.js';

/** What the text runtime returns for one typed turn. */
type Reply = {
  status: 'reply_ready' | 'no_answer' | 'failed' | 'uncertain' | 'expired';
  text?: string;
  reason?: string;
  actions?: { name: string; result: { outcome: string; reason?: string; example?: true } }[];
};

/** Callers wait at most 29 seconds. A turn started later than this could outlive the request. */
const START_WITHIN_MS = 12_000;

/** One message to a voice agent that is only being tried: nothing it does is sent or saved. */
export async function previewMessage(
  agents: VoiceAgents,
  caller: Caller,
  definition: VoiceAgentDefinition,
  input: { text: string; number?: string | undefined; conversationId?: string | undefined },
) {
  const preview = agents.options.text?.preview;
  if (!preview)
    throw new AppError(503, 'customer_runtime_unavailable', 'The text runtime is unavailable');
  const { text, number, conversationId } = input;
  const admission = await new CustomerConversations(agents).preview(caller, definition, 'text', {
    ...(number && { number }),
    ...(conversationId && { conversationId }),
  });
  const reply = await preview({
    conversationId: admission.id,
    admission: admission.admission,
    text,
  });
  if (!reply.ok)
    throw reply.reason === 'unavailable'
      ? new AppError(503, 'customer_runtime_unavailable', 'The text runtime is unavailable')
      : new AppError(503, 'customer_preview_failed', 'The agent could not complete the preview');
  return { ...(reply.result as Reply), conversationId: admission.id };
}

/** Plays a caller's messages in order and returns each answer. */
export async function testVoiceAgent(
  agents: VoiceAgents,
  caller: Caller,
  definition: VoiceAgentDefinition,
  {
    messages,
    callerNumber,
    conversationId: resumed,
  }: {
    messages: string[];
    callerNumber?: string | undefined;
    conversationId?: string | undefined;
  },
): Promise<AutomationPreviewResult> {
  const startBy = Date.now() + START_WITHIN_MS;
  const turns: NonNullable<AutomationPreviewResult['turns']> = [];
  let conversationId = resumed;
  for (const text of messages) {
    if (Date.now() > startBy) break;
    const reply = await previewMessage(agents, caller, definition, {
      text,
      number: callerNumber,
      conversationId,
    });
    conversationId = reply.conversationId;
    turns.push({
      message: text,
      reply: reply.status === 'reply_ready' ? (reply.text ?? '') : '',
      ...(reply.status === 'no_answer' && { noAnswer: reply.reason ?? '' }),
      actions: (reply.actions ?? []).map(({ name, result }) => ({
        name,
        summary: result.reason ? `${result.outcome}: ${result.reason}` : result.outcome,
      })),
    });
    if (reply.status !== 'reply_ready' && reply.status !== 'no_answer') break;
  }
  const last = turns.at(-1);
  const left = messages.length - turns.length;
  return {
    component: 'voice_agent',
    state: 'available',
    explanation:
      !last?.reply && last?.noAnswer === undefined
        ? 'The agent could not answer the last message. Change the draft or try again.'
        : left
          ? `Time ran out after ${turns.length} of ${messages.length} messages. Send the rest with this conversationId.`
          : 'Nothing was sent, called or saved.',
    turns,
    ...(conversationId && { conversationId }),
  };
}
