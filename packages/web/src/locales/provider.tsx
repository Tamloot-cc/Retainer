import { I18nProvider } from '@lingui/react';
import { DirectionProvider } from '@radix-ui/react-direction';
import { type ReactNode, useCallback, useRef, useState } from 'react';
import { UiLanguageContext } from './context.js';
import { createUiI18n } from './i18n.js';
import { previewEnabled, resolveLocale, type UiLocale } from './preference.js';

const directionOf = (locale: UiLocale) => (locale === 'he' ? 'rtl' : 'ltr');

function setDocumentLanguage(locale: UiLocale) {
  document.documentElement.lang = locale;
  document.documentElement.dir = directionOf(locale);
}

/** The same providers stay mounted for the lifetime of the page. */
export function UiLanguageProvider({ children }: { children: ReactNode }) {
  const [preview] = useState(previewEnabled);
  const [locale, setLocale] = useState(() => {
    const initial = resolveLocale(preview);
    // Until release, leave the legacy document language alone outside preview.
    if (preview) setDocumentLanguage(initial);
    return initial;
  });
  const [i18n] = useState(() => createUiI18n(locale));
  const lastApplied = useRef(-1);
  const apply = useCallback(
    (preference?: UiLocale | null, readStartedAt = performance.now()) => {
      if (!preview || readStartedAt < lastApplied.current) return;
      lastApplied.current = readStartedAt;
      const next = resolveLocale(preview, preference);
      setDocumentLanguage(next);
      if (i18n.locale !== next) i18n.activate(next);
      setLocale(next);
    },
    [i18n, preview],
  );
  return (
    <UiLanguageContext.Provider value={{ preview, locale, apply }}>
      <I18nProvider i18n={i18n}>
        <DirectionProvider dir={directionOf(locale)}>{children}</DirectionProvider>
      </I18nProvider>
    </UiLanguageContext.Provider>
  );
}
