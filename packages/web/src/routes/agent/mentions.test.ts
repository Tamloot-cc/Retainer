import { expect, it } from 'vitest';
import { mentionQuery, messageWithMentions, updateMentions } from './mentions.js';

it('finds a mention at the caret without consuming the rest of the message', () => {
  expect(mentionQuery('Ask @Dana Lee tomorrow', 13, [])).toEqual({
    query: 'Dana Lee',
    start: 4,
    end: 13,
  });
  expect(mentionQuery('Is dana@example.com right?', 15, [])).toBeUndefined();
});

it('keeps the correct record when the first of two identical mentions is deleted', () => {
  const original = '@Dana @Dana';
  const items = [
    { id: 'one', start: 0, end: 5 },
    { id: 'two', start: 6, end: 11 },
  ];
  const remaining = '@Dana';
  expect(messageWithMentions(remaining, updateMentions(items, original, remaining, 0))).toBe(
    '@Dana [record ID: two]',
  );
  const edited = '@Dani @Dana';
  expect(messageWithMentions(edited, updateMentions(items, original, edited, 5))).toBe(
    '@Dani @Dana [record ID: two]',
  );
});

it('ignores operators inside a selection and clears the reference if its name is extended', () => {
  const text = '@Dana @ Acme';
  const items = [{ id: 'one', start: 0, end: text.length }];
  expect(mentionQuery(text, text.length, items)).toBeUndefined();
  const edited = '@Dana @ Acmes';
  expect(updateMentions(items, text, edited, edited.length)).toEqual([]);
});
