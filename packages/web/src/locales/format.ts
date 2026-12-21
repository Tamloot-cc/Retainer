import { useLingui } from '@lingui/react';
import { useUiLanguage } from './context.js';
import type { UiLocale } from './preference.js';
import { weekStartsOn } from './region.js';

export function isolate(text: string) {
  return `\u2068${text}\u2069`;
}

/** Isolates a stored name or value inside translated text, only in the language preview. */
export function useDisplay() {
  const { preview } = useUiLanguage();
  return (value: string) => (preview ? isolate(value) : value);
}

export function wordsLocale(language: UiLocale, regionLocale: string): string {
  try {
    const regional = new Intl.Locale(regionLocale);
    if (regional.language === language) return regional.toString();
    const region = regional.maximize().region;
    return region ? `${language}-${region}` : language;
  } catch {
    return language;
  }
}

export function uiFormat(language: UiLocale, regional?: string) {
  // Intl throws for a malformed tag. Keep every formatter usable in that case.
  try {
    if (regional !== undefined) new Intl.Locale(regional);
  } catch {
    regional = language;
  }
  // Most callers format only numbers and clocks, so resolve this when first needed.
  let resolvedWords: string | undefined;
  const words = () => {
    resolvedWords ??= wordsLocale(
      language,
      new Intl.DateTimeFormat(regional).resolvedOptions().locale,
    );
    return resolvedWords;
  };
  const date = (value: Date | number, options?: Intl.DateTimeFormatOptions) => {
    const named =
      ['long', 'short', 'narrow'].includes(options?.month ?? '') ||
      !!options?.weekday ||
      ['full', 'long', 'medium'].includes(options?.dateStyle ?? '');
    return new Intl.DateTimeFormat(named ? words() : regional, options).format(value);
  };
  const time = (value: Date | number, options?: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(regional, options).format(value);
  return {
    date,
    time,
    dateOnly: (
      value: string,
      options: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'numeric', day: 'numeric' },
    ) => date(new Date(value), { ...options, timeZone: 'UTC' }),
    timestamp: (
      value: Date | number,
      dateOptions?: Intl.DateTimeFormatOptions,
      timeOptions?: Intl.DateTimeFormatOptions,
    ) =>
      dateOptions || timeOptions
        ? `${date(value, dateOptions ?? { dateStyle: 'short' })}, ${time(value, timeOptions ?? { timeStyle: 'medium' })}`
        : new Date(value).toLocaleString(regional),
    number: (value: number, options?: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat(options?.style === 'unit' ? words() : regional, options).format(value),
    money: (value: number, currency: string, options?: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat(regional, { ...options, style: 'currency', currency }).format(value),
    relative: (
      value: number,
      unit: Intl.RelativeTimeFormatUnit,
      options?: Intl.RelativeTimeFormatOptions,
    ) => new Intl.RelativeTimeFormat(words(), options).format(value, unit),
    weekStartsOn: () => weekStartsOn(regional),
  };
}

export function useUiFormat() {
  const { i18n } = useLingui();
  return uiFormat(i18n.locale === 'he' ? 'he' : 'en');
}
