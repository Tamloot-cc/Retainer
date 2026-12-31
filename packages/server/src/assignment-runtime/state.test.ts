import { describe, expect, it } from 'vitest';
import { failureBackoff } from './state.js';

describe('failureBackoff', () => {
  const minutes = (failed: number) => {
    const { retryMs, newsMs } = failureBackoff(failed);
    return [retryMs / 60_000, newsMs / 60_000];
  };

  it('doubles the wait after each failed run, up to six hours', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9].map((failed) => minutes(failed)[0])).toEqual([
      5, 10, 20, 40, 80, 160, 320, 360, 360,
    ]);
  });

  it('lets news in sooner, and never waits longer for it than for the plain retry', () => {
    expect([1, 2, 3, 4, 5, 6].map((failed) => minutes(failed)[1])).toEqual([1, 2, 4, 8, 15, 15]);
    for (const failed of [1, 5, 50, 5_000]) {
      const [retry = 0, news = 0] = minutes(failed);
      expect(news).toBeLessThanOrEqual(retry);
    }
    expect(minutes(5_000)).toEqual([360, 15]);
  });
});
