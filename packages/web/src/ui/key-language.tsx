import { Trans, useLingui } from '@lingui/react/macro';
import { useRef, useState } from 'react';
import { useUiLanguage } from '../locales/context.js';
import { loadUiLocale } from '../locales/i18n.js';
import { saveKeyLanguage, type UiLocale } from '../locales/preference.js';
import { MenuHeading, MenuSeparator, MenuSteps } from './menu.js';

export function KeyLanguageMenu() {
  const { t } = useLingui();
  const { locale, apply } = useUiLanguage();
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);
  async function choose(next: UiLocale) {
    const attempt = ++latest.current;
    setFailed(false);
    try {
      await loadUiLocale(next);
      if (attempt !== latest.current) return;
      saveKeyLanguage(next);
      await apply(next);
    } catch {
      if (attempt === latest.current) setFailed(true);
    }
  }
  return (
    <>
      <MenuHeading>
        <Trans>Language</Trans>
      </MenuHeading>
      <MenuSteps<UiLocale>
        label={t`Language`}
        value={locale}
        options={[
          { value: 'en', label: 'English', lang: 'en' },
          { value: 'he', label: 'עברית', lang: 'he' },
        ]}
        onChange={(next) => {
          void choose(next);
        }}
      />
      {failed ? (
        <p role="alert" className="px-2 py-1 text-sm text-destructive">
          <Trans>Could not change the language. Try again.</Trans>
        </p>
      ) : null}
      <MenuSeparator />
    </>
  );
}
