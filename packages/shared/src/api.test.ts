import { expect, it } from 'vitest';
import { aggregateOps } from './api.js';
import { sourceEventCorrectionSchema } from './sources.js';
import { MAX_TEXT } from './values.js';

it('allows distinct counts on money fields', () => {
  expect(aggregateOps({ type: 'money', settings: {} })).toContain('countUnique');
});

it('accepts source corrections up to the text limit and preserves an explicit restore', () => {
  const summary = 'a'.repeat(MAX_TEXT);
  expect(sourceEventCorrectionSchema.parse({ title: null, summary })).toEqual({
    title: null,
    summary,
  });
  expect(sourceEventCorrectionSchema.safeParse({ summary: `${summary}a` }).success).toBe(false);
  expect(sourceEventCorrectionSchema.safeParse({}).success).toBe(false);
});
