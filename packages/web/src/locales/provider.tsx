import { I18nProvider } from '@lingui/react';
import { DirectionProvider } from '@radix-ui/react-direction';
import { type ReactNode, useCallback, useRef, useState } from 'react';
import { UiLanguageContext } from './context.js';
import { createUiI18n, loadedUiLocale, loadUiLocale } from './i18n.js';
import { resolveLocale, type UiLocale } from './preference.js';

const directionOf = (locale: UiLocale) => (locale === 'he' ? 'rtl' : 'ltr');

function setDocumentLanguage(locale: UiLocale) {
  document.documentElement.lang = locale;
  document.documentElement.dir = directionOf(locale);
}

/** The same providers stay mounted for the lifetime of the page. */
export function UiLanguageProvider({
  children,
  initialLocale = resolveLocale(),
  initialLanguageUnavailable = false,
}: {
  children: ReactNode;
  initialLocale?: UiLocale;
  initialLanguageUnavailable?: boolean;
}) {
  const [locale, setLocale] = useState(() => {
    const initial = initialLocale;
    setDocumentLanguage(initial);
    return initial;
  });
  const [i18n] = useState(() => createUiI18n(locale));
  const [languageUnavailable, setLanguageUnavailable] = useState(initialLanguageUnavailable);
  const lastApplied = useRef(-1);
  const apply = useCallback(
    (preference?: UiLocale | null, readStartedAt = performance.now()) => {
      if (readStartedAt < lastApplied.current) return;
      lastApplied.current = readStartedAt;
      const next = resolveLocale(preference);
      if (i18n.locale === next) {
        setLanguageUnavailable(false);
        return;
      }
      function activate(messages: NonNullable<ReturnType<typeof loadedUiLocale>>) {
        // A slow catalog read must not undo a newer language choice.
        if (readStartedAt !== lastApplied.current) return;
        setLanguageUnavailable(false);
        i18n.load(next, messages);
        setDocumentLanguage(next);
        if (i18n.locale !== next) i18n.activate(next);
        setLocale(next);
      }
      const loaded = loadedUiLocale(next);
      if (loaded) activate(loaded);
      else
        return loadUiLocale(next).then(activate, () => {
          if (readStartedAt === lastApplied.current) setLanguageUnavailable(true);
        });
    },
    [i18n],
  );
  return (
    <UiLanguageContext.Provider value={{ locale, apply, languageUnavailable }}>
      <I18nProvider i18n={i18n}>
        <DirectionProvider dir={directionOf(locale)}>{children}</DirectionProvider>
      </I18nProvider>
    </UiLanguageContext.Provider>
  );
}
