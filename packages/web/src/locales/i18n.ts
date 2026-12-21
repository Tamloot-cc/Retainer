import { type I18n, type Messages, setupI18n } from '@lingui/core';
import type { UiLocale } from './preference.js';

const catalogs = import.meta.glob<{ messages: Messages }>('./*/en/messages.po', { eager: true });
const englishMessages: Messages = Object.assign(
  {},
  ...Object.values(catalogs).map(({ messages }) => messages),
);
const messages: Partial<Record<UiLocale, Messages>> = { en: englishMessages };
let loadingHebrew: Promise<Messages> | undefined;

/** Load the Hebrew catalog only when someone actually needs that UI language. */
export function loadUiLocale(locale: UiLocale): Promise<Messages> {
  if (locale === 'en') return Promise.resolve(englishMessages);
  loadingHebrew ??= import('./he-catalog.js')
    .then(({ hebrewMessages }) => {
      messages.he = hebrewMessages;
      return hebrewMessages;
    })
    .catch((error: unknown) => {
      loadingHebrew = undefined;
      throw error;
    });
  return loadingHebrew;
}

export function loadedUiLocale(locale: UiLocale) {
  return messages[locale];
}

export function createUiI18n(locale: UiLocale = 'en'): I18n {
  // Catalog conflicts are rejected by the build before these messages are bundled.
  if (!messages[locale]) throw new Error(`UI catalog not loaded: ${locale}`);
  return setupI18n({ locale, messages });
}

/** Pure display helpers retain an English default for callers outside the UI. */
let english: I18n | undefined;
export function englishI18n() {
  english ??= createUiI18n('en');
  return english;
}
