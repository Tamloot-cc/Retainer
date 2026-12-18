import { type CustomerSession, liveInstructions } from '@retainer/shared';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';

// GPT-Live allows 16,384 initial tokens and 500 per append. Leave room for
// tokenizer differences and the time, zone and record label at answer time.
const tokens = (text: string) => countTokens(text, { disallowedSpecial: new Set<string>() });

export function fitsOutboundPrompt(session: CustomerSession) {
  return (
    'greeting' in session.opening &&
    tokens(session.opening.greeting) <= 480 &&
    tokens(liveInstructions(session)) <= 15000
  );
}

// Brief entries are ordered by priority, handles first. Never cut JSON or a goal.
export function fitOutboundBrief(compile: (brief: string) => CustomerSession, brief: string) {
  const remaining = 15500 - tokens(liveInstructions(compile('[]')));
  if (tokens(brief) <= remaining) return brief;
  const kept: unknown[] = [];
  let left = remaining - 2;
  for (const entry of JSON.parse(brief) as unknown[]) {
    const cost = tokens(JSON.stringify(entry)) + 1;
    if (cost > left) continue;
    left -= cost;
    kept.push(entry);
  }
  return JSON.stringify(kept);
}
