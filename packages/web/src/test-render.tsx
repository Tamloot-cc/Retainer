import type { I18n } from '@lingui/core';
import { I18nProvider, useLingui } from '@lingui/react';
import { DirectionProvider } from '@radix-ui/react-direction';
import {
  type RenderOptions,
  type RenderResult,
  render as testingRender,
} from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import { createUiI18n } from './locales/i18n.js';
import type { UiLocale } from './locales/preference.js';

function Direction({ children }: { children: ReactNode }) {
  const { i18n } = useLingui();
  return (
    <DirectionProvider dir={i18n.locale === 'he' ? 'rtl' : 'ltr'}>{children}</DirectionProvider>
  );
}

export function renderLocalized(
  node: ReactElement,
  { locale = 'en', wrapper: Wrapper, ...options }: RenderOptions & { locale?: UiLocale } = {},
): RenderResult & { i18n: I18n } {
  const i18n = createUiI18n(locale);
  // biome-ignore lint/correctness/noComponentHookFactories: each test render gets its own stable provider and Lingui instance.
  function Providers({ children }: { children: ReactNode }) {
    return (
      <I18nProvider i18n={i18n}>
        <Direction>{Wrapper ? <Wrapper>{children}</Wrapper> : children}</Direction>
      </I18nProvider>
    );
  }
  return { ...testingRender(node, { ...options, wrapper: Providers }), i18n };
}

export function isolatedName(value: string) {
  return `\u2068${value}\u2069`;
}
