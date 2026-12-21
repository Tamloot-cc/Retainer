import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg, plural, t } from '@lingui/core/macro';
import type { CustomerConversationItem } from '@retainer/sdk';
import type { CustomerAction, VoiceAgentDefinition } from '@retainer/shared';
import { createUiI18n } from '../../locales/i18n.js';

const english = createUiI18n();

const secondsText = (seconds: number, i18n: I18n) =>
  i18n._(msg`${plural(seconds, { one: '# second', other: '# seconds' })}`);
const minutesText = (minutes: number, i18n: I18n) =>
  i18n._(msg`${plural(minutes, { one: '# minute', other: '# minutes' })}`);

/** "Up to 10 minutes" from a limit in seconds. */
export const callLengthText = (seconds: number, i18n: I18n = english) => {
  const length = seconds % 60 === 0 ? minutesText(seconds / 60, i18n) : secondsText(seconds, i18n);
  return t(i18n)`Up to ${length}`;
};

/** "Up to 10 minutes each. Recorded when the line allows it." */
export const callsText = (
  { maxSeconds, record }: VoiceAgentDefinition['voice'],
  i18n: I18n = english,
) => {
  const length = callLengthText(maxSeconds, i18n);
  return record
    ? t(i18n)`${length} each. Recorded when the line allows it.`
    : t(i18n)`${length} each. Not recorded.`;
};

/** A language's name in the active interface, from a code such as "he" or a name already. */
export function languageText(language: string, i18n: I18n = english) {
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

const outcomeText: Record<string, MessageDescriptor> = {
  abandoned: msg`The caller hung up early`,
  missed: msg`Missed`,
  failed: msg`The call failed`,
  no_answer: msg`No answer`,
  busy: msg`The line was busy`,
  voicemail: msg`Reached voicemail`,
  canceled: msg`Cancelled before it connected`,
};

const lengthText = (from: string, to: string, i18n: I18n) => {
  const seconds = Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
  return seconds < 60 ? secondsText(seconds, i18n) : minutesText(Math.round(seconds / 60), i18n);
};

/** One conversation in a sentence or two: "Phone call, 3 minutes. 2 actions done." */
export function conversationText(
  item: Pick<
    CustomerConversationItem,
    | 'channel'
    | 'direction'
    | 'line'
    | 'outcome'
    | 'started_at'
    | 'ended_at'
    | 'actions'
    | 'messages'
  >,
  i18n: I18n = english,
) {
  const { channel, direction, line, outcome, started_at, ended_at, actions = {}, messages } = item;
  const sent = messages?.sent ?? 0;
  const kind =
    channel !== 'voice'
      ? t(i18n)`WhatsApp messages, ${sent} sent`
      : direction === 'outbound'
        ? t(i18n)`Call the agent placed`
        : line === 'web'
          ? t(i18n)`Call from the web link`
          : t(i18n)`Phone call`;
  const length =
    channel === 'voice' && started_at && ended_at && (outcome === 'answered' || outcome === null)
      ? lengthText(started_at, ended_at, i18n)
      : null;
  const { done = 0, refused = 0, pending = 0 } = actions;
  const did = [
    done ? i18n._(msg`${plural(done, { one: '# action done', other: '# actions done' })}`) : null,
    refused ? t(i18n)`${refused} refused` : null,
    pending ? t(i18n)`${pending} still running` : null,
  ].filter((sentence): sentence is string => !!sentence);
  return [
    length ? t(i18n)`${kind}, ${length}` : kind,
    outcome && outcomeText[outcome] ? i18n._(outcomeText[outcome]) : null,
    did.length ? did.join(', ') : null,
  ]
    .filter(Boolean)
    .map((sentence) => `${sentence}.`)
    .join(' ');
}

/** "1 call in the last 30 days", or conversations where messages are answered too. */
export const recentText = (n: number, messages: boolean, i18n: I18n = english) => {
  if (!n)
    return messages
      ? t(i18n)`No conversations in the last 30 days`
      : t(i18n)`No calls in the last 30 days`;
  return messages
    ? i18n._(
        msg`${plural(n, { one: '# conversation in the last 30 days', other: '# conversations in the last 30 days' })}`,
      )
    : i18n._(
        msg`${plural(n, { one: '# call in the last 30 days', other: '# calls in the last 30 days' })}`,
      );
};
