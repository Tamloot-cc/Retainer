import { expect, it } from 'vitest';
import { mentionsTime } from './helpers/clinic-evals/time.js';

it('matches local visit times in both formats without counting a contradictory suffix', () => {
  const time = '2027-01-13T16:15:00-05:00';
  for (const text of ['16:15', '4:15 PM', '4:15 p.m.']) expect(mentionsTime(text, time)).toBe(true);
  for (const text of ['04:15', '4:15 am', '16:15 AM', '16:10', '116:15'])
    expect(mentionsTime(text, time)).toBe(false);
  expect(mentionsTime('09:00', '2027-01-13T09:00:00-05:00')).toBe(true);
  expect(mentionsTime('12 noon', '2027-01-13T12:00:00-05:00')).toBe(false);
});
