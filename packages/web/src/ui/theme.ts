import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useSyncExternalStore } from 'react';

export type Theme = 'light' | 'system' | 'dark';
export const themeOptions: { value: Theme; label: MessageDescriptor }[] = [
  { value: 'light', label: msg`Light` },
  { value: 'system', label: msg`System` },
  { value: 'dark', label: msg`Dark` },
];
const key = 'retainer:theme';
function readTheme(): Theme {
  try {
    const saved = localStorage.getItem(key);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Site storage can be disabled.
  }
  return 'system';
}
let preference = readTheme();
const listeners = new Set<() => void>();
function apply() {
  const dark =
    preference === 'dark' ||
    (preference === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', dark);
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute(
      'content',
      getComputedStyle(document.documentElement).getPropertyValue('--background').trim(),
    );
  for (const listener of listeners) listener();
}
export function watchTheme() {
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  function storage(event: StorageEvent) {
    if (event.storageArea !== localStorage || (event.key !== key && event.key !== null)) return;
    preference = readTheme();
    apply();
  }
  preference = readTheme();
  apply();
  media.addEventListener('change', apply);
  window.addEventListener('storage', storage);
  return () => {
    media.removeEventListener('change', apply);
    window.removeEventListener('storage', storage);
  };
}
export function setTheme(next: Theme) {
  preference = next;
  try {
    if (next === 'system') localStorage.removeItem(key);
    else localStorage.setItem(key, next);
  } catch {
    // The preference still applies for this visit.
  }
  apply();
}
export function cycleTheme() {
  const current = themeOptions.findIndex((option) => option.value === preference);
  const next = themeOptions[(current + 1) % themeOptions.length];
  if (next) setTheme(next.value);
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export const useTheme = () => useSyncExternalStore(subscribe, () => preference);
