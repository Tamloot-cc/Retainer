import { type Messages, setupI18n } from '@lingui/core';
import type { UiLocale } from './preference.js';

const catalogs = import.meta.glob<{ messages: Messages }>('./*/{en,he}/messages.po', {
  eager: true,
});

function mergedMessages(locale: UiLocale): Messages {
  return Object.assign(
    {},
    ...Object.entries(catalogs)
      .filter(([path]) => path.includes(`/${locale}/`))
      .map(([, catalog]) => catalog.messages),
  );
}

const messages = { en: mergedMessages('en'), he: mergedMessages('he') };

export function createUiI18n(locale: UiLocale = 'en') {
  // Catalog conflicts are rejected by the build before these messages are bundled.
  return setupI18n({ locale, messages });
}
