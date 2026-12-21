import { LinguiContext } from '@lingui/react';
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

/**
 * Lingui for a shared component's own defaults, only when its caller opts in
 * and the preview is on; null keeps today's English.
 */
export function useLocalizedI18n(localized: boolean) {
  const lingui = useContext(LinguiContext);
  const { preview } = useUiLanguage();
  return localized && preview && lingui ? lingui.i18n : null;
}
