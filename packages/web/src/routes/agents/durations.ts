import type { I18n } from '@lingui/core';
import { msg, plural, t } from '@lingui/core/macro';
import type { CustomerAction, VoiceAgentDefinition } from '@retainer/shared';
import { englishI18n } from '../../locales/i18n.js';

export const secondsText = (seconds: number, i18n: I18n) =>
  i18n._(msg`${plural(seconds, { one: '# second', other: '# seconds' })}`);
export const minutesText = (minutes: number, i18n: I18n) =>
  i18n._(msg`${plural(minutes, { one: '# minute', other: '# minutes' })}`);

/** "Up to 10 minutes" from a limit in seconds. */
export const callLengthText = (seconds: number, i18n: I18n = englishI18n()) => {
  const length = seconds % 60 === 0 ? minutesText(seconds / 60, i18n) : secondsText(seconds, i18n);
  return t(i18n)`Up to ${length}`;
};

/** "Up to 10 minutes each. Recorded when the line allows it." */
export const callsText = (
  { maxSeconds, record }: VoiceAgentDefinition['voice'],
  i18n: I18n = englishI18n(),
) => {
  const length = callLengthText(maxSeconds, i18n);
  return record
    ? t(i18n)`${length} each. Recorded when the line allows it.`
    : t(i18n)`${length} each. Not recorded.`;
};

/** A language's name in the active interface, from a code such as "he" or a name already. */
export function languageText(language: string, i18n: I18n = englishI18n()) {
  if (!/^[a-z]{2,3}(-[a-z0-9]+)*$/i.test(language)) return language;
  try {
    return new Intl.DisplayNames([i18n.locale], { type: 'language' }).of(language) ?? language;
  } catch {
    return language;
  }
}

/** What an agent may do beyond talking, one sentence each. */
export const actionSentences = (actions: readonly Pick<CustomerAction, 'description'>[]) =>
  actions.map(({ description }) => (/[.!?]$/.test(description) ? description : `${description}.`));
