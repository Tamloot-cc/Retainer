import { act, renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import { useUiLanguage } from './context.js';
import { UiLanguageProvider } from './provider.js';

it('does not let a stale account read undo a newer saved choice', () => {
  sessionStorage.setItem('retainer:preview:he', '1');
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
    sessionStorage.removeItem('retainer:preview:he');
    document.documentElement.lang = 'en';
    document.documentElement.dir = 'ltr';
  }
});
