import { expect, it } from 'vitest';
import { approvalExit } from './wait.js';

it('waits on pending and returns timeout only after its local deadline', () => {
  expect(approvalExit('pending', false)).toBeUndefined();
  expect(approvalExit('pending', true)).toBe(5);
  expect(approvalExit('expired', false)).toBe(5);
  expect(approvalExit('approved', true)).toBe(0);
});
