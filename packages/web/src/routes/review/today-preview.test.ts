import { describe, expect, it } from 'vitest';
import type { Meeting } from '../calendars/calendar-model.js';
import { upcomingToday } from './today-preview.js';

const date = '2026-12-20';
const zone = 'Asia/Jerusalem';
const now = new Date('2026-12-20T10:00:00+02:00');
const meeting = (key: string, from: string, to: string, extra: Partial<Meeting> = {}): Meeting => ({
  key,
  label: key,
  calendars: [],
  from,
  to,
  ...extra,
});

describe('upcomingToday', () => {
  it('keeps all-day and overlapping meetings, omits completed and tomorrow, and caps the preview', () => {
    const items = [
      meeting('all day', '2026-12-19T00:00:00Z', '2026-12-21T00:00:00Z', {
        allDay: true,
        dates: ['2026-12-19', '2026-12-21'],
      }),
      meeting('yesterday', '2026-12-19T10:00:00+02:00', '2026-12-19T11:00:00+02:00'),
      meeting('completed', '2026-12-20T08:00:00+02:00', '2026-12-20T09:00:00+02:00'),
      meeting('ongoing', '2026-12-20T09:00:00+02:00', '2026-12-20T11:00:00+02:00'),
      ...[12, 13, 14, 15].map((hour) =>
        meeting(String(hour), `2026-12-20T${hour}:00:00+02:00`, `2026-12-20T${hour}:30:00+02:00`),
      ),
      meeting('tomorrow', '2026-12-21T00:00:00+02:00', '2026-12-21T01:00:00+02:00'),
    ];
    expect(upcomingToday(items, date, now, zone).map((item) => item.key)).toEqual([
      'all day',
      'ongoing',
      '12',
      '13',
      '14',
    ]);
    expect(
      upcomingToday(items, '2026-12-21', new Date('2026-12-21T00:00:00+02:00'), zone).map(
        (item) => item.key,
      ),
    ).toEqual(['tomorrow']);
  });
});
