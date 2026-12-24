import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg, plural, t } from '@lingui/core/macro';
import type { AutomationChannel, AutomationChannelView, AutomationContact } from '@retainer/shared';
import { type LucideIcon, Mail, MessageCircle, Phone } from 'lucide-react';
import { isolate } from '../../locales/format.js';
import { englishI18n } from '../../locales/i18n.js';
import { minutesText, secondsText } from '../voice-agents/words.js';

export const channelIcons: Record<AutomationChannel, LucideIcon> = {
  email: Mail,
  whatsapp: MessageCircle,
  phone: Phone,
};

export const channelNames: Record<AutomationChannel, MessageDescriptor> = {
  email: msg`Email`,
  whatsapp: msg`WhatsApp`,
  phone: msg`Phone`,
};

/** What it does in a channel: "Writes and answers". */
export function channelDoes(
  { kind, on, starts, answers }: AutomationChannelView,
  i18n: I18n = englishI18n(),
) {
  if (!on) return t(i18n)`Off`;
  if (!starts) return t(i18n)`Answers`;
  if (kind === 'phone') return answers ? t(i18n)`Calls and answers` : t(i18n)`Calls`;
  return answers ? t(i18n)`Writes and answers` : t(i18n)`Writes first`;
}

const lengthText = (seconds: number, i18n: I18n) =>
  seconds < 60 ? secondsText(seconds, i18n) : minutesText(Math.round(seconds / 60), i18n);

/** Enough of a name to say who wrote, beside the full one. */
export const firstName = (name: string | null | undefined) => name?.trim().split(/\s+/)[0] ?? null;

const unanswered: Record<string, MessageDescriptor> = {
  no_answer: msg`It called, no answer`,
  busy: msg`It called, the line was busy`,
  voicemail: msg`It called and reached voicemail`,
  canceled: msg`Its call was cancelled`,
  abandoned: msg`The caller hung up early`,
  missed: msg`Missed call`,
  failed: msg`The call failed`,
};

/** One contact in a few words: "Email from Omer", "WhatsApp, 4 messages", "Called in, 3 minutes". */
export function contactText(
  {
    channel,
    direction,
    seconds,
    messages,
    outcome,
  }: Pick<AutomationContact, 'channel' | 'direction'> &
    Partial<Pick<AutomationContact, 'seconds' | 'messages' | 'outcome'>>,
  person: string | null | undefined,
  i18n: I18n = englishI18n(),
) {
  const who = person ? isolate(person) : null;
  const inbound = direction === 'inbound';
  if (channel === 'email') {
    if (!who) return inbound ? t(i18n)`Email received` : t(i18n)`Email sent`;
    return inbound ? t(i18n)`Email from ${who}` : t(i18n)`Email to ${who}`;
  }
  if (channel === 'whatsapp') {
    if (messages)
      return i18n._(msg`WhatsApp, ${plural(messages, { one: '# message', other: '# messages' })}`);
    if (!who) return inbound ? t(i18n)`WhatsApp received` : t(i18n)`WhatsApp sent`;
    return inbound ? t(i18n)`WhatsApp from ${who}` : t(i18n)`WhatsApp to ${who}`;
  }
  const missed = outcome ? unanswered[outcome] : undefined;
  if (missed) return i18n._(missed);
  if (seconds) {
    const length = lengthText(seconds, i18n);
    return inbound ? t(i18n)`Called in, ${length}` : t(i18n)`It called, ${length}`;
  }
  if (!who) return inbound ? t(i18n)`Called in` : t(i18n)`It called`;
  return inbound ? t(i18n)`Call from ${who}` : t(i18n)`Call to ${who}`;
}
