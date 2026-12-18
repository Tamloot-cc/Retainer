import type { CustomerConversationItem } from '@retainer/sdk';
import type { CustomerAction, VoiceAgentDefinition } from '@retainer/shared';
import { count } from '../jobs/plain.js';

/** "Up to 10 minutes" from a limit in seconds. */
export const callLengthText = (seconds: number) =>
  `Up to ${seconds % 60 === 0 ? count(seconds / 60, 'minute') : count(seconds, 'second')}`;

/** "Up to 10 minutes each. Recorded when the line allows it." */
export const callsText = ({ maxSeconds, record }: VoiceAgentDefinition['voice']) =>
  `${callLengthText(maxSeconds)} each. ${record ? 'Recorded when the line allows it.' : 'Not recorded.'}`;

/** A language's own name in English, from a code such as "he" or a name already. */
export function languageText(language: string) {
  if (!/^[a-z]{2,3}(-[a-z0-9]+)*$/i.test(language)) return language;
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(language) ?? language;
  } catch {
    return language;
  }
}

/** What an agent may do beyond talking, one sentence each. */
export const actionSentences = (actions: readonly Pick<CustomerAction, 'description'>[]) =>
  actions.map(({ description }) => (/[.!?]$/.test(description) ? description : `${description}.`));

const outcomeText: Record<string, string> = {
  abandoned: 'The caller hung up early',
  missed: 'Missed',
  failed: 'The call failed',
  no_answer: 'No answer',
  busy: 'The line was busy',
  voicemail: 'Reached voicemail',
  canceled: 'Cancelled before it connected',
};

const lengthText = (from: string, to: string) => {
  const seconds = Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
  return seconds < 60 ? count(seconds, 'second') : count(Math.round(seconds / 60), 'minute');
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
) {
  const { channel, direction, line, outcome, started_at, ended_at, actions = {}, messages } = item;
  const kind =
    channel !== 'voice'
      ? `WhatsApp messages, ${messages?.sent ?? 0} sent`
      : direction === 'outbound'
        ? 'Call the agent placed'
        : line === 'web'
          ? 'Call from the web link'
          : 'Phone call';
  const length =
    channel === 'voice' && started_at && ended_at && (outcome === 'answered' || outcome === null)
      ? `, ${lengthText(started_at, ended_at)}`
      : '';
  const { done = 0, refused = 0, pending = 0 } = actions;
  const did = [
    done ? `${count(done, 'action')} done` : null,
    refused ? `${refused} refused` : null,
    pending ? `${pending} still running` : null,
  ].filter(Boolean);
  return [
    `${kind}${length}`,
    outcome ? (outcomeText[outcome] ?? null) : null,
    did.length ? did.join(', ') : null,
  ]
    .filter(Boolean)
    .map((sentence) => `${sentence}.`)
    .join(' ');
}

/** "1 call in the last 30 days", or conversations where messages are answered too. */
export const recentText = (n: number, messages: boolean) =>
  n
    ? `${count(n, messages ? 'conversation' : 'call')} in the last 30 days`
    : `No ${messages ? 'conversations' : 'calls'} in the last 30 days`;
