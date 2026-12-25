import { Trans, useLingui } from '@lingui/react/macro';
import { useState } from 'react';
import { account } from '../api/account.js';
import { useUiLanguage } from '../locales/context.js';
import { loadUiLocale } from '../locales/i18n.js';
import type { UiLocale } from '../locales/preference.js';
import { Button, Notice } from '../ui/index.js';
import { commonMessages } from '../ui/messages.js';
import { SettingsSection } from '../ui/settings-section.js';

/** Each language is shown under its own name in every UI language. */
const LANGUAGES = [
  ['en', 'English'],
  ['he', 'עברית'],
] as const;

export function AccountLanguage() {
  const { t, i18n } = useLingui();
  const { locale, apply } = useUiLanguage();
  const [pending, setPending] = useState<UiLocale | null>(null);
  const [failed, setFailed] = useState<UiLocale | null>(null);

  async function save(next: UiLocale) {
    setPending(next);
    setFailed(null);
    try {
      await loadUiLocale(next);
      const saved = await account.setUiLanguage(next);
      await apply(saved.uiLanguage);
    } catch {
      setFailed(next);
    } finally {
      setPending(null);
    }
  }

  return (
    <SettingsSection title={t`Language`}>
      <fieldset className="flex flex-wrap gap-2 border-0 p-0">
        <legend className="sr-only">
          <Trans>Language</Trans>
        </legend>
        {LANGUAGES.map(([value, label]) => (
          <Button
            key={value}
            touch
            lang={value}
            aria-pressed={locale === value}
            variant={locale === value ? 'primary' : 'outline'}
            disabled={pending !== null}
            onClick={() => void save(value)}
          >
            {label}
          </Button>
        ))}
      </fieldset>
      {pending ? (
        <p role="status">
          <Trans>Saving language…</Trans>
        </p>
      ) : null}
      {failed ? (
        <Notice error>
          <p>
            <Trans>Couldn’t save your language. Try again.</Trans>
          </p>
          <Button size="small" onClick={() => void save(failed)}>
            {i18n._(commonMessages.tryAgain)}
          </Button>
        </Notice>
      ) : null}
    </SettingsSection>
  );
}
