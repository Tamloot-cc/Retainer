import { describe, expect, it } from 'vitest';
import { actionSentences, callLengthText, callsText, languageText } from './words.js';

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
  });
});
