import type { Processor } from '@mastra/core/processors';

type Metadata = Record<string, Record<string, unknown>>;
type BlankText = Required<Pick<Processor, 'id' | 'processOutputStream' | 'processLLMRequest'>>;
type Part = { type: string; text?: string; providerOptions?: Metadata };

const isBlank = (text: string) => text !== '' && !text.trim();

/**
 * Keeps the blank text Sonnet 5.6 writes beside its thinking blocks. The
 * model can put a text block of only newlines between two of them. Mastra
 * leaves blank text out of the prompt (and stores a repeated one only once),
 * and Anthropic then refuses the chat for good: thinking blocks "cannot be
 * modified", which `drop_block` doesn't cover (spec §3.4).
 *
 * As a response streams, each blank is noted on the block after it, which is
 * stored; the prompt gets it back from there. A blank that ends a response is
 * let go: Anthropic accepts the chat without it, and refuses a continuation
 * that ends in whitespace. Built per turn, since it holds the open text.
 */
export function blankTextProcessor(): BlankText {
  let open = '';
  // A thinking block's signature arrives before its end, whose metadata replaces it.
  let thinking: object | undefined;
  let blank = '';
  return {
    id: 'retainer-blank-text',
    async processOutputStream({ part }) {
      switch (part.type) {
        case 'step-start':
          open = blank = '';
          return part;
        case 'text-start':
          open = '';
          return part;
        case 'text-delta':
          open += part.payload.text;
          return part;
        case 'text-end':
          if (isBlank(open)) {
            blank += open;
            return part;
          }
          break;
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
      if (!blank) return part;
      const providerMetadata = {
        ...(part.type === 'reasoning-end' && thinking),
        ...part.payload.providerMetadata,
        retainer: { blankBefore: blank },
      };
      blank = '';
      return { ...part, payload: { ...part.payload, providerMetadata } } as typeof part;
    },
    async processLLMRequest({ prompt }) {
      return {
        prompt: prompt.map((message) =>
          message.role === 'assistant'
            ? { ...message, content: withBlanks(message.content as Part[]) as never }
            : message,
        ),
      };
    },
  };
}

function withBlanks(content: Part[]): Part[] {
  return content.flatMap((part) => {
    const text = part.providerOptions?.retainer?.blankBefore;
    return typeof text === 'string' ? [{ type: 'text', text }, part] : [part];
  });
}
