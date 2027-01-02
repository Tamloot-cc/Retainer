/**
 * What a model answer costs, for an assignment's `modelUsd` limit
 * (agents-rebuild-step-1 §4). US dollars per million tokens.
 */
type Price = { input: number; output: number; cacheRead: number };

const PRICES: Record<string, Price> = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
  'claude-opus-5-6': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-sonnet-5-6': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01 },
};
/** A model this table does not know is priced as the dearest, so the limit errs toward stopping. */
const UNKNOWN: Price = { input: 8, output: 40, cacheRead: 0.8 };
const LONG_HAIKU: Price = { input: 0.5, output: 2.5, cacheRead: 0.05 };

export type ModelUsage = {
  model?: string | undefined;
  webSearches?: number | undefined;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  cacheReadTokens?: number | undefined;
  cacheWriteTokens?: number | undefined;
  /** Subset of cacheWriteTokens billed at the one-hour rate. */
  cacheWrite1hTokens?: number | undefined;
};

/** `inputTokens` counts the tokens that were neither read from nor written to the cache. */
export function modelUsd(usage: ModelUsage | undefined, fallbackModel: string): number {
  if (!usage) return 0;
  const name = (usage.model ?? fallbackModel).split('/').at(-1) ?? '';
  const writes = usage.cacheWriteTokens ?? 0;
  const hour = Math.min(writes, usage.cacheWrite1hTokens ?? 0);
  const prompt = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + writes;
  const price =
    name === 'claude-haiku-5-5' && prompt > 100_000 ? LONG_HAIKU : (PRICES[name] ?? UNKNOWN);
  const usd =
    (usage.webSearches ?? 0) * 0.01 +
    ((usage.inputTokens ?? 0) * price.input +
      (usage.outputTokens ?? 0) * price.output +
      (usage.cacheReadTokens ?? 0) * price.cacheRead +
      ((writes - hour) * 1.25 + hour * 2) * price.input) /
      1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}
