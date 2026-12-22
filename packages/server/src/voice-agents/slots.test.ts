import { describe, expect, it } from 'vitest';
import { customerTool } from './definition.js';
import { selectCustomerTimes, timePreference } from './slots.js';

const action = {
  kind: 'find_times' as const,
  name: 'times',
  description: 'Find times',
  channels: ['voice' as const],
  accountOwner: 'owner',
  timeZone: 'Europe/London',
  hours: [{ days: [1, 2, 3, 4, 5], start: 540, end: 1020 }],
  durationMinutes: 30,
  stepMinutes: 30,
  noticeMinutes: 0,
  daysAhead: 7,
};
const from = Date.parse('2031-01-06T00:00:00Z');
const to = Date.parse('2031-01-11T00:00:00Z');
const search = (
  preference: Parameters<typeof selectCustomerTimes>[1],
  busy: { start: string; end: string }[] = [],
) =>
  selectCustomerTimes(action, preference, 'Europe/London', from, to, [
    { member: action.accountOwner, calendar: true, busy },
  ]);

describe('customer calendar times', () => {
  it('offers one slot per day when enough days are free', () => {
    const found = search({});
    expect(found.status).toBe('available');
    expect(Object.values(found.slots).map(({ start }) => start.slice(0, 10))).toEqual([
      '2031-01-06',
      '2031-01-07',
      '2031-01-08',
      '2031-01-09',
      '2031-01-10',
    ]);
  });
  it('finds afternoon options on the requested date and skips busy times', () => {
    const found = search({ fromDate: '2031-01-08', toDate: '2031-01-08', timeOfDay: 'afternoon' }, [
      { start: '2031-01-08T12:00:00Z', end: '2031-01-08T13:00:00Z' },
    ]);
    expect(found.status).toBe('available');
    expect(Object.values(found.slots).map(({ start }) => start)).toEqual(
      ['13:00', '13:30', '14:00', '14:30', '15:00'].map((time) => `2031-01-08T${time}:00.000Z`),
    );
  });
  it('uses the first available member at each time in listed order', () => {
    const found = selectCustomerTimes(
      action,
      { fromDate: '2031-01-08', toDate: '2031-01-08', timeOfDay: 'afternoon' },
      'Europe/London',
      from,
      to,
      [
        {
          member: 'first',
          calendar: true,
          busy: [{ start: '2031-01-08T12:00:00Z', end: '2031-01-08T13:00:00Z' }],
        },
        { member: 'second', calendar: false, busy: [] },
      ],
    );
    expect(Object.values(found.slots).map((slot) => slot.accountOwner)).toEqual([
      'second',
      'second',
      'first',
      'first',
      'first',
    ]);
  });
  it('distinguishes a missed preference from a fully busy booking window', () => {
    expect(search({ timeOfDay: 'evening' })).toEqual({ slots: {}, status: 'no_matching_times' });
    expect(
      search({}, [{ start: new Date(from).toISOString(), end: new Date(to).toISOString() }]),
    ).toEqual({ slots: {}, status: 'no_available_times' });
  });
  it('accepts optional preferences and rejects malformed or reversed dates', () => {
    expect(customerTool(action, {}).parameters.required).toEqual([]);
    expect(timePreference.safeParse({}).success).toBe(true);
    expect(timePreference.safeParse({ fromDate: '2031-02-30' }).success).toBe(false);
    expect(timePreference.safeParse({ fromDate: '2031-01-10', toDate: '2031-01-09' }).success).toBe(
      false,
    );
    expect(timePreference.safeParse({ timeOfDay: 'night' }).success).toBe(false);
  });
});
