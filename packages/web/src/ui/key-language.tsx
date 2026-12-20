import { Trans, useLingui } from '@lingui/react/macro';
import { useUiLanguage } from '../locales/context.js';
import { saveKeyLanguage, type UiLocale } from '../locales/preference.js';
import { MenuHeading, MenuSeparator, MenuSteps } from './menu.js';

export function KeyLanguageMenu() {
  const { preview } = useUiLanguage();
  return preview ? <LanguageSteps /> : null;
}

function LanguageSteps() {
  const { t } = useLingui();
  const { locale, apply } = useUiLanguage();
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
          saveKeyLanguage(next);
          apply(next);
        }}
        onCurrentSelect={() => saveKeyLanguage(locale)}
      />
      <MenuSeparator />
    </>
  );
}
