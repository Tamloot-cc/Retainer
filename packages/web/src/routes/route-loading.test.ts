import { beforeEach, expect, test } from 'vitest';
import { loadModule } from './route-loading.js';

beforeEach(() => sessionStorage.clear());

test('preserves the original failure and marks Safari import errors for recovery', async () => {
  const cause = new TypeError('Importing a module script failed.');
  await expect(loadModule('home', () => Promise.reject(cause))).rejects.toMatchObject({
    cause,
    retryKey: 'retainer:module-reload:home',
  });
});

test('preserves other errors from imported code', async () => {
  const cause = new TypeError('Invalid record');
  await expect(loadModule('home', () => Promise.reject(cause))).rejects.toBe(cause);
});

test('rearms recovery for the loaded module and leaves other failed imports alone', async () => {
  sessionStorage.setItem('retainer:module-reload:home', '1');
  sessionStorage.setItem('retainer:module-reload:calendar', '1');
  const module = {};
  await expect(loadModule('home', () => Promise.resolve(module))).resolves.toBe(module);
  expect(sessionStorage.getItem('retainer:module-reload:home')).toBeNull();
  expect(sessionStorage.getItem('retainer:module-reload:calendar')).toBe('1');
});
