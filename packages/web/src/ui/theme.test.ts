import { afterEach, expect, it, vi } from 'vitest';
import { setTheme, watchTheme } from './theme.js';

afterEach(() => {
  localStorage.clear();
  document.documentElement.classList.remove('dark');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('syncs the preference across tabs, including clearing storage', () => {
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', () => media);
  const stop = watchTheme();
  localStorage.setItem('retainer:theme', 'dark');
  window.dispatchEvent(
    new StorageEvent('storage', { storageArea: localStorage, key: 'retainer:theme' }),
  );
  expect(document.documentElement.classList.contains('dark')).toBe(true);
  localStorage.clear();
  window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage, key: null }));
  expect(document.documentElement.classList.contains('dark')).toBe(false);
  stop();
});

it('keeps a manual light theme when storage is blocked and the device is dark', () => {
  const media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal('matchMedia', () => media);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('Blocked');
  });
  const stop = watchTheme();
  setTheme('light');
  media.dispatchEvent(new Event('change'));
  expect(document.documentElement.classList.contains('dark')).toBe(false);
  stop();
});
