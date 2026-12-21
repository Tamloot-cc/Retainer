import { act, renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import { useUiLanguage } from './context.js';
import { UiLanguageProvider } from './provider.js';

it('applies explicit English to the document language and direction', () => {
  document.documentElement.lang = 'he';
  document.documentElement.dir = 'rtl';
  try {
    const { result } = renderHook(useUiLanguage, { wrapper: UiLanguageProvider });
    act(() => result.current.apply('en'));
    expect(result.current.locale).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    expect(document.documentElement.dir).toBe('ltr');
  } finally {
    document.documentElement.lang = 'en';
    document.documentElement.dir = 'ltr';
  }
});

it('does not let a stale account read undo a newer saved choice', () => {
  try {
    const { result } = renderHook(useUiLanguage, { wrapper: UiLanguageProvider });
    const oldRequest = performance.now();
    act(() => result.current.apply('he'));
    act(() => result.current.apply('en', oldRequest - 1));
    expect(result.current.locale).toBe('he');
    expect(document.documentElement.dir).toBe('rtl');
    act(() => result.current.apply('en', performance.now()));
    expect(result.current.locale).toBe('en');
  } finally {
    document.documentElement.lang = 'en';
    document.documentElement.dir = 'ltr';
  }
});
