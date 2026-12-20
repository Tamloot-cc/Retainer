import { describe, expect, it, vi } from 'vitest';
import {
  browserLanguage,
  keyLanguage,
  previewEnabled,
  resolveLocale,
  saveKeyLanguage,
} from './preference.js';

describe('UI language preference', () => {
  it('uses the primary language and honors explicit English', () => {
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('he-IL');
    try {
      expect(browserLanguage()).toBe('he');
      expect(resolveLocale(true, null)).toBe('he');
      expect(resolveLocale(true, 'en')).toBe('en');
      expect(resolveLocale(false, 'he')).toBe('en');
      expect(browserLanguage('en-GB')).toBe('en');
    } finally {
      vi.restoreAllMocks();
    }
  });
  it('fails safely when storage is unavailable and remembers only the key-mode locale', () => {
    const blocked = () => {
      throw new Error('Storage denied');
    };
    expect(previewEnabled(blocked)).toBe(false);
    expect(keyLanguage(blocked)).toBeNull();
    expect(() => saveKeyLanguage('he', blocked)).not.toThrow();
    sessionStorage.clear();
    localStorage.clear();
    expect(previewEnabled()).toBe(false);
    sessionStorage.setItem('retainer:preview:he', '1');
    expect(previewEnabled()).toBe(true);
    saveKeyLanguage('he');
    expect(keyLanguage()).toBe('he');
    expect(localStorage.length).toBe(1);
    sessionStorage.clear();
    localStorage.clear();
  });
});
