import { describe, expect, it } from 'vitest';
import { failedToLoad } from './state.js';

describe('failedToLoad', () => {
  const error = new Error('Bad gateway');

  it('is true only when a query failed with nothing to show', () => {
    expect(failedToLoad({ error, data: undefined })).toBe(true);
    // A failed refetch keeps what was loaded.
    expect(failedToLoad({ error, data: { id: 'run-7' } })).toBe(false);
    expect(failedToLoad({ error: null, data: undefined })).toBe(false);
    expect(failedToLoad({ error: null, data: { id: 'run-7' } })).toBe(false);
  });

  it('counts a loaded empty value as something to show', () => {
    expect(failedToLoad({ error, data: null })).toBe(false);
    expect(failedToLoad({ error, data: [] })).toBe(false);
  });
});
