import { Trans, useLingui } from '@lingui/react/macro';
import { useState } from 'react';
import { account } from '../api/account.js';
import { useUiLanguage } from '../locales/context.js';
import type { UiLocale } from '../locales/preference.js';
import { Button, Notice, Panel } from '../ui/index.js';
import { commonMessages } from '../ui/messages.js';

export function AccountLanguage() {
  const { preview } = useUiLanguage();
  return preview ? <LanguagePreference /> : null;
}

function LanguagePreference() {
  const { t, i18n } = useLingui();
  const { locale, apply } = useUiLanguage();
  const [pending, setPending] = useState<UiLocale | null>(null);
  const [failed, setFailed] = useState<UiLocale | null>(null);

  async function save(next: UiLocale) {
    setPending(next);
    setFailed(null);
    try {
      const saved = await account.setUiLanguage(next);
      apply(saved.uiLanguage);
    } catch {
      setFailed(next);
    } finally {
      setPending(null);
    }
  }

  return (
    <Panel title={t`Language`}>
      <fieldset className="flex flex-wrap gap-2 border-0 p-0">
        <legend className="sr-only">
          <Trans>Language</Trans>
        </legend>
        <Button
          touch
          lang="en"
          aria-pressed={locale === 'en'}
          variant={locale === 'en' ? 'primary' : 'outline'}
          disabled={pending !== null}
          onClick={() => void save('en')}
        >
          {/* i18n-lint-ignore: display the language’s autonym in every UI language */}
          English
        </Button>
        <Button
          touch
          lang="he"
          aria-pressed={locale === 'he'}
          variant={locale === 'he' ? 'primary' : 'outline'}
          disabled={pending !== null}
          onClick={() => void save('he')}
        >
          {/* i18n-lint-ignore: display the language’s autonym in every UI language */}
          עברית
        </Button>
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
    </Panel>
  );
}
