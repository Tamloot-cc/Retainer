import { type CustomerSession, liveInstructions } from '@retainer/shared';

// GPT-Live allows 16,384 initial tokens and 500 per append. Leave room for
// tokenizer differences and the time, zone and record label at answer time.
// Each token represents at least one byte. Keep the vocabulary out of cold
// starts unless a UTF-8 byte count alone cannot prove that the prompt fits.
async function tokenizer() {
  const { countTokens } = await import('gpt-tokenizer/encoding/o200k_base');
  const disallowedSpecial = new Set<string>();
  return (text: string) => countTokens(text, { disallowedSpecial });
}

export async function fitsOutboundPrompt(session: CustomerSession) {
  if (!('greeting' in session.opening)) return false;
  const { greeting } = session.opening;
  const instructions = liveInstructions(session);
  if (Buffer.byteLength(greeting) <= 480 && Buffer.byteLength(instructions) <= 15000) return true;
  const tokens = await tokenizer();
  return tokens(greeting) <= 480 && tokens(instructions) <= 15000;
}

// Latin, Greek, Cyrillic, Armenian, Hebrew and Arabic prose takes over two characters
// a token. Any other script may take two tokens a character, as Amharic nearly does.
const roughTokens = (text: string) =>
  text.length / 2 + (text.match(/[\u0800-\uffff]/g)?.length ?? 0) * 1.5;

/** Without the vocabulary, for someone who is waiting. It may say no to a prompt that fits. */
export const fitsRoughly = (session: CustomerSession) =>
  roughTokens(liveInstructions(session)) <= 15000;

// Brief entries are ordered by priority, handles first. Never cut JSON or a goal.
// Trims incoming calls too. The hosted deploy's smoke test calls it by this name.
export async function fitOutboundBrief(
  compile: (brief: string) => CustomerSession,
  brief: string,
  /** Someone is waiting for the answer, so count only a prompt that may really be too long. */
  inbound = false,
) {
  const instructions = liveInstructions(compile('[]'));
  if (inbound && roughTokens(instructions + brief) <= 15500) return brief;
  if (Buffer.byteLength(instructions) + Buffer.byteLength(brief) <= 15500) return brief;
  const tokens = await tokenizer();
  const remaining = 15500 - tokens(instructions);
  if (tokens(brief) <= remaining) return brief;
  // One less: the budget charges a comma for every entry, boundedBrief all but the first.
  return boundedBrief(JSON.parse(brief) as unknown[], remaining - 1, tokens);
}

/** The first entries that fit, as JSON. One that does not fit is left out, and smaller ones after it may go in. */
export function boundedBrief(
  entries: unknown[],
  limit: number,
  measure = (json: string) => json.length,
) {
  const result: string[] = [];
  let size = 2;
  for (const entry of entries) {
    const json = JSON.stringify(entry);
    const extra = measure(json) + Number(result.length > 0);
    if (size + extra > limit) continue;
    result.push(json);
    size += extra;
  }
  return `[${result.join(',')}]`;
}
