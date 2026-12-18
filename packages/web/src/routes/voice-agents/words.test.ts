import { describe, expect, it } from 'vitest';
import {
  actionSentences,
  callLengthText,
  callsText,
  conversationText,
  languageText,
  recentText,
} from './words.js';

const call = {
  channel: 'voice',
  direction: 'inbound',
  line: 'phone',
  outcome: 'answered',
  started_at: '2026-12-16T12:00:00Z',
  ended_at: '2026-12-16T12:03:10Z',
} as unknown as Parameters<typeof conversationText>[0];
const text = (extra: object) => conversationText({ ...call, ...extra } as typeof call);

describe('conversationText', () => {
  it('says what kind of call it was, how long and what was done', () => {
    expect(text({})).toBe('Phone call, 3 minutes.');
    expect(text({ line: 'web', ended_at: '2026-12-16T12:00:20Z' })).toBe(
      'Call from the web link, 20 seconds.',
    );
    expect(text({ actions: { done: 2, refused: 1 } })).toBe(
      'Phone call, 3 minutes. 2 actions done, 1 refused.',
    );
  });

  it('says how a call that nobody took ended, without a length', () => {
    expect(text({ direction: 'outbound', outcome: 'no_answer' })).toBe(
      'Call the agent placed. No answer.',
    );
    expect(text({ outcome: 'failed' })).toBe('Phone call. The call failed.');
  });

  it('counts the messages of a WhatsApp conversation', () => {
    expect(text({ channel: 'text', messages: { sent: 2 } })).toBe('WhatsApp messages, 2 sent.');
  });
});

describe('a phone agent in words', () => {
  it('says its limits, language and actions plainly', () => {
    expect(callLengthText(600)).toBe('Up to 10 minutes');
    expect(callLengthText(90)).toBe('Up to 90 seconds');
    expect(callsText({ maxSeconds: 600, record: true } as never)).toBe(
      'Up to 10 minutes each. Recorded when the line allows it.',
    );
    expect(callsText({ maxSeconds: 60, record: false } as never)).toBe(
      'Up to 1 minute each. Not recorded.',
    );
    expect(languageText('he')).toBe('Hebrew');
    expect(languageText('Hebrew')).toBe('Hebrew');
    expect(actionSentences([{ description: 'Books a visit' }, { description: 'Ask.' }])).toEqual([
      'Books a visit.',
      'Ask.',
    ]);
    expect(recentText(0, false)).toBe('No calls in the last 30 days');
    expect(recentText(1, true)).toBe('1 conversation in the last 30 days');
  });
});
