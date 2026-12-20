export type UiLocale = 'en' | 'he';

export const KEY_LANGUAGE = 'retainer:key:ui-language';

export function browserLanguage(language = navigator.language): UiLocale {
  return language.toLowerCase().split('-')[0] === 'he' ? 'he' : 'en';
}

export function previewEnabled(storage = () => sessionStorage): boolean {
  try {
    return storage().getItem('retainer:preview:he') === '1';
  } catch {
    return false;
  }
}

export function keyLanguage(storage = () => localStorage): UiLocale | null {
  try {
    const value = storage().getItem(KEY_LANGUAGE);
    return value === 'en' || value === 'he' ? value : null;
  } catch {
    return null;
  }
}

export function saveKeyLanguage(locale: UiLocale, storage = () => localStorage) {
  try {
    storage().setItem(KEY_LANGUAGE, locale);
  } catch {
    // The choice lasts for the visit when storage is unavailable.
  }
}

export function resolveLocale(preview: boolean, preference?: UiLocale | null): UiLocale {
  return preview ? (preference ?? browserLanguage()) : 'en';
}
