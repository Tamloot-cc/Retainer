import type { I18n } from '@lingui/core';
import { msg, t as translate } from '@lingui/core/macro';
import type { SchemaDescription, WhatsAppChat, WhatsAppChatMessage } from '@retainer/shared';
import { isToday, isYesterday } from 'date-fns';
import { formatFor, isolate } from '../../locales/format.js';
import { whatsAppPlain } from '../../ui/whatsapp-text.js';
import { objectLabel } from '../state.js';

/** The names of the people a chat is with, or null when there is only a number or nothing. */
export function contactName({ records, contact }: WhatsAppChat, i18n: I18n): string | null {
  if (records.length)
    return records.map(({ label }) => label || i18n._(msg`Untitled record`)).join(', ');
  return contact.name;
}

export function chatTitle(chat: WhatsAppChat, i18n: I18n): string {
  const name = contactName(chat, i18n);
  // As WhatsApp marks a name that people gave themselves.
  if (name) return chat.records.length ? name : `~${name}`;
  return chat.contact.phone ?? i18n._(msg`Hidden number`);
}

/** The objects of the people a chat is with, each once. */
export const chatObjects = ({ records }: WhatsAppChat, schema: SchemaDescription) =>
  [...new Set(records.map(({ object }) => object))].map((name) => ({
    name,
    label: objectLabel(schema, name),
  }));

export function attachmentLabel(type: string | null, i18n: I18n): string {
  if (type?.startsWith('image/')) return i18n._(msg`Photo`);
  if (type?.startsWith('video/')) return i18n._(msg`Video`);
  if (type?.startsWith('audio/')) return i18n._(msg`Voice message`);
  if (type === 'application/pdf') return i18n._(msg`PDF`);
  if (type?.includes('vcard')) return i18n._(msg`Contact`);
  return i18n._(msg`File`);
}

/** A message on one line, for the list. */
export function messageSummary({ text, attachment }: WhatsAppChatMessage, i18n: I18n): string {
  const words = whatsAppPlain(text ?? '');
  if (!attachment) return words;
  const label = attachmentLabel(attachment.type, i18n);
  return words ? `${label} · ${words}` : label;
}

/** Only what went wrong: a sent message has nothing to add. */
export function messageTrouble({ status }: WhatsAppChatMessage, i18n: I18n) {
  if (status === 'failed') return { kind: status, label: i18n._(msg`Not sent`) };
  if (status === 'uncertain') return { kind: status, label: i18n._(msg`May not have been sent`) };
  return undefined;
}

export const messageTime = (at: string, i18n: I18n) =>
  formatFor(i18n).time(new Date(at), { hour: 'numeric', minute: '2-digit' });

export function messageDay(at: string, i18n: I18n): string {
  const date = new Date(at);
  if (isToday(date)) return i18n._(msg`Today`);
  if (isYesterday(date)) return i18n._(msg`Yesterday`);
  return formatFor(i18n).date(date, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}),
  });
}

/** The time today, else the day, short enough for a row. */
export function rowTime(at: string, i18n: I18n): string {
  const date = new Date(at);
  if (isToday(date)) return messageTime(at, i18n);
  if (isYesterday(date)) return i18n._(msg`Yesterday`);
  return formatFor(i18n).date(date, { dateStyle: 'short' });
}

export const unsavedLabel = (count: number, i18n: I18n) => {
  const shown = isolate(formatFor(i18n).number(count));
  return count === 1
    ? i18n._(msg`About 1 message wasn’t saved`)
    : translate(i18n)`About ${shown} messages weren’t saved`;
};
