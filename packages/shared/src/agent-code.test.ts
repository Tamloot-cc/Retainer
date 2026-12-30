import { expect, it } from 'vitest';
import { cutText } from './agent-code.js';

it('cuts text without leaving half an emoji', () => {
  expect(cutText('Thanks 😀', 8)).toBe('Thanks ');
  expect(cutText('Thanks 😀', 9)).toBe('Thanks 😀');
  expect(cutText('Thanks', 100)).toBe('Thanks');
});
