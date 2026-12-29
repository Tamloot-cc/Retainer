import type { PinnedTool, ToolAnswer } from '@retainer/agent';
import { z } from 'zod';
import { admitAgentTurn, type VerifiedTurn } from '../agent-runtime/turns.js';
import { lockWhatsAppLink, turnMessageIds } from '../agent-runtime/whatsapp.js';
import type { Sql } from '../db/client.js';
import { inWorkspace } from '../db/tx.js';
import type { WhatsAppTransport } from './whatsapp-provider.js';

/** The WhatsApp chat's own tool: MCP has no message to react to. */
export const REACT_TOOL = 'react_to_message';

// Built from strings: the compile target refuses a literal with the `v` flag.
const unicodeSets = 'v';
const EMOJI = new RegExp('^\\p{RGI_Emoji}$', unicodeSets);

/** One emoji as WhatsApp shows it, or undefined. A bare "❤" gets its emoji form. */
export function reactionEmoji(value: string) {
  const emoji = value.trim();
  return [emoji, `${emoji}\uFE0F`].find((form) => EMOJI.test(form));
}

const reactionInput = z.strictObject({
  emoji: z.string().min(1).max(40).describe('One emoji, such as 👍.'),
  message: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      'Which message, when the person sent several since your last answer: 1 is the first. Defaults to the latest.',
    ),
});
const { $schema: _draft, ...inputSchema } = z.toJSONSchema(reactionInput);

export const reactionTool: PinnedTool = {
  kind: 'retainer',
  name: REACT_TOOL,
  description:
    'Put an emoji reaction on a WhatsApp message the person just sent, as people do in a chat. It shows on their message at once and sends no text. A second reaction to the same message replaces the first.',
  inputSchema: inputSchema as Extract<PinnedTool, { kind: 'retainer' }>['inputSchema'],
};

const refused = (code: string, message: string): ToolAnswer => ({
  ok: false,
  error: { code, message },
});

/** Reacts to one of the WhatsApp messages the turn answers. */
export async function reactToMessage(
  sql: Sql,
  provider: WhatsAppTransport,
  { workspaceId, access, turn, binding }: VerifiedTurn,
  body: unknown,
): Promise<ToolAnswer> {
  if (access.kind !== 'whatsapp')
    return refused(
      'tool_not_available',
      'reactions work only while answering a message sent from WhatsApp',
    );
  const input = reactionInput.safeParse(body);
  const emoji = input.success ? reactionEmoji(input.data.emoji) : undefined;
  if (!input.success || !emoji)
    return refused(
      'invalid_input',
      'send one emoji, and optionally message as a number from 1, such as { "emoji": "👍" }',
    );
  const { message } = input.data;
  return inWorkspace(sql, workspaceId, async (tx) => {
    // Both held while sending: a disconnect, workspace switch or stop waits,
    // then nothing more goes out.
    const link = await lockWhatsAppLink(tx, access.linkId);
    await admitAgentTurn(tx, binding);
    const ids = await turnMessageIds(tx, turn.id);
    const target = ids.at(message ? message - 1 : -1);
    if (link?.generation !== access.generation || !target)
      return refused(
        'message_not_found',
        `this turn answers ${ids.length} message(s); leave message out for the latest`,
      );
    try {
      await provider.react(
        { phone: link.phone, sender: link.sender_id ?? undefined },
        target,
        emoji,
      );
    } catch {
      return refused(
        'reaction_failed',
        'WhatsApp did not confirm the reaction. Answer in text instead.',
      );
    }
    return { ok: true, output: { reacted: emoji } };
  });
}
