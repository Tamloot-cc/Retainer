import { RetainerApiError } from '@retainer/sdk';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { retryRead } from './read-errors.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const unavailable = () => new RetainerApiError(503, 'request_failed', 'Unavailable');

test('tries a briefly unavailable read again', async () => {
  const read = vi
    .fn()
    .mockRejectedValueOnce(unavailable())
    .mockRejectedValueOnce(unavailable())
    .mockResolvedValue('ok');
  const result = retryRead(read);
  await vi.runAllTimersAsync();
  await expect(result).resolves.toBe('ok');
  expect(read).toHaveBeenCalledTimes(3);
});

test('reports a read that stays unavailable', async () => {
  const read = vi.fn().mockImplementation(() => Promise.reject(unavailable()));
  const result = expect(retryRead(read)).rejects.toMatchObject({ status: 503 });
  await vi.runAllTimersAsync();
  await result;
  expect(read).toHaveBeenCalledTimes(3);
});

test('does not repeat a definite answer', async () => {
  const signedOut = new RetainerApiError(401, 'unauthorized', 'Sign in');
  const read = vi.fn().mockRejectedValue(signedOut);
  await expect(retryRead(read)).rejects.toBe(signedOut);
  expect(read).toHaveBeenCalledTimes(1);
});

test('stops when the caller leaves', async () => {
  const controller = new AbortController();
  const read = vi.fn().mockRejectedValue(unavailable());
  const result = expect(retryRead(read, controller.signal)).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(100);
  controller.abort();
  await result;
  expect(read).toHaveBeenCalledTimes(1);
});
