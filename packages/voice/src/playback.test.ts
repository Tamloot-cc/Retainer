import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Playback } from './playback.js';

beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => void vi.useRealTimers());
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

it('reports a reply the person talked over once, with what they heard', () => {
  const playback = new Playback();
  playback.add(2000, 'reply');
  playback.add(1000, 'reply');
  pass(1200);
  expect(playback.clear()).toEqual({ item: 'reply', playedMs: 1200 });
  expect(playback.clear()).toBeUndefined();
});

it('reports nothing when the reply was heard, or all but its last moment', () => {
  const playback = new Playback();
  playback.add(3000, 'reply');
  pass(5000);
  expect(playback.clear()).toBeUndefined();
  playback.add(3000, 'next');
  pass(2600);
  expect(playback.clear()).toBeUndefined();
});

it('starts a queued reply after the one before it', () => {
  const playback = new Playback();
  playback.add(1000, 'first');
  playback.add(2000, 'second');
  pass(1500);
  expect(playback.clear()).toEqual({ item: 'second', playedMs: 500 });
});
