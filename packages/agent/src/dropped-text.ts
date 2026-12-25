import type { Processor } from '@mastra/core/processors';
import { MARKER_NAMESPACE } from './parts.js';

type Metadata = Record<string, Record<string, unknown>>;
type DroppedText = Required<Pick<Processor, 'id' | 'processOutputStream' | 'processLLMRequest'>>;
type Part = { type: string; text?: string; providerOptions?: Metadata };

/**
 * Keeps the text Mastra drops from a turn: blank text, which it leaves out of
 * the prompt, and text repeated in a later step ("Let me check."), which it
 * stores once. Sonnet 5.6 writes blank text between its thinking blocks, and
 * without it Anthropic refuses the chat for good: thinking blocks "cannot be
 * modified", which `drop_block` doesn't cover (spec §3.4).
 *
 * As a response streams, such text is noted on the block after it, which is
 * stored; the prompt gets it back from there. Text that ends a response is
 * let go: Anthropic accepts the chat without it, and refuses a continuation
 * that ends in whitespace. Built per turn, since it holds the turn's text.
 */
export function droppedTextProcessor(): DroppedText {
  const seen = new Set<string>();
  let open = '';
  // A thinking block's signature arrives before its end, whose metadata replaces it.
  let thinking: object | undefined;
  let textBefore: string[] = [];
  return {
    id: 'retainer-dropped-text',
    async processOutputStream({ part }) {
      switch (part.type) {
        case 'step-start':
          textBefore = [];
          return part;
        case 'text-start':
          open = '';
          return part;
        case 'text-delta':
          open += part.payload.text;
          return part;
        case 'text-end':
          if (open && (!open.trim() || seen.has(open))) textBefore.push(open);
          seen.add(open);
          return part;
        case 'reasoning-start':
          thinking = part.payload.providerMetadata;
          return part;
        case 'reasoning-delta':
          thinking = part.payload.providerMetadata ?? thinking;
          return part;
        case 'reasoning-end':
        case 'tool-call':
          break;
        default:
          return part;
      }
      if (!textBefore.length) return part;
      const providerMetadata = {
        ...(part.type === 'reasoning-end' && thinking),
        ...part.payload.providerMetadata,
        [MARKER_NAMESPACE]: { textBefore },
      };
      textBefore = [];
      return { ...part, payload: { ...part.payload, providerMetadata } } as typeof part;
    },
    async processLLMRequest({ prompt }) {
      return {
        prompt: prompt.map((message) =>
          message.role === 'assistant'
            ? { ...message, content: withDroppedText(message.content as Part[]) as never }
            : message,
        ),
      };
    },
  };
}

function withDroppedText(content: Part[]): Part[] {
  const restored: Part[] = [];
  for (const part of content) {
    const noted = part.providerOptions?.[MARKER_NAMESPACE]?.textBefore;
    const texts = Array.isArray(noted) ? (noted as string[]) : [];
    // Mastra keeps some repeats, such as two in one step.
    const kept = new Set(trailingTexts(restored));
    restored.push(...texts.filter((t) => !kept.has(t)).map((text) => ({ type: 'text', text })));
    restored.push(part);
  }
  return restored;
}

/** The text parts that end the list. */
function trailingTexts(parts: Part[]): (string | undefined)[] {
  const last = parts.findLastIndex((part) => part.type !== 'text');
  return parts.slice(last + 1).map((part) => part.text);
}
