import { expect, it } from 'vitest';
import { localTime, timeContext } from './times.js';

it('gives an agent local times with their weekday, across a day and daylight saving time', () => {
  expect(localTime('2027-01-12T12:00:00.000Z', 'Asia/Jerusalem')).toBe('Tuesday 2027-01-12 14:00');
  expect(localTime('2027-07-12T21:30:00.000Z', 'Asia/Jerusalem')).toBe('Tuesday 2027-07-13 00:30');
  expect(localTime('not a time', 'UTC')).toBe('not a time');
});

it('tells an agent the current time and the zone of its times', () => {
  const context = timeContext(new Date('2026-12-12T20:00:00Z'), 'Asia/Jerusalem');
  expect(context).toContain('It is now Saturday 2026-12-12 22:00.');
  expect(context).toContain('Asia/Jerusalem (GMT+02:00)');
});
