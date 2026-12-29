import type { PinnedTool } from '@retainer/agent';
import { z } from 'zod';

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

export const reactionInput = z.strictObject({
  emoji: z.string().min(1).max(40),
  message: z.number().int().min(1).optional(),
});

export const reactionTool: PinnedTool = {
  kind: 'retainer',
  name: REACT_TOOL,
  description:
    'Put an emoji reaction on a WhatsApp message the person just sent, as people do in a chat. It shows on their message at once and sends no text. A second reaction to the same message replaces the first.',
  inputSchema: {
    type: 'object',
    properties: {
      emoji: { type: 'string', description: 'One emoji, such as 👍.' },
      message: {
        type: 'integer',
        minimum: 1,
        description:
          'Which message, when the person sent several since your last answer: 1 is the first. Defaults to the latest.',
      },
    },
    required: ['emoji'],
    additionalProperties: false,
  },
};
