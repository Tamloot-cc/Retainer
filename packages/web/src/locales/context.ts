import { createContext, useContext } from 'react';
import type { UiLocale } from './preference.js';

type UiLanguage = {
  locale: UiLocale;
  languageUnavailable?: boolean;
  /** A read can carry its start time so a stale prefetch cannot undo a newer choice. */
  apply: (preference?: UiLocale | null, readStartedAt?: number) => void | Promise<void>;
};

export const UiLanguageContext = createContext<UiLanguage>({
  locale: 'en',
  apply: () => {},
});

export function useUiLanguage() {
  return useContext(UiLanguageContext);
}
