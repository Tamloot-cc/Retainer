import { type CustomerSession, liveInstructions } from '@retainer/shared';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { boundedBrief } from './scope.js';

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
  // One less: the budget charges a comma for every entry, boundedBrief all but the first.
  return boundedBrief(JSON.parse(brief) as unknown[], remaining - 1, tokens);
}
