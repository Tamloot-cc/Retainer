import { createContext, useContext } from 'react';
import type { UiLocale } from './preference.js';

type UiLanguage = {
  preview: boolean;
  locale: UiLocale;
  /** A read can carry its start time so a stale prefetch cannot undo a newer choice. */
  apply: (preference?: UiLocale | null, readStartedAt?: number) => void;
};

export const UiLanguageContext = createContext<UiLanguage>({
  preview: false,
  locale: 'en',
  apply: () => {},
});

export function useUiLanguage() {
  return useContext(UiLanguageContext);
}
