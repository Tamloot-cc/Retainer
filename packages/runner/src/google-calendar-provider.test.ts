import { calendarDayStart } from '@retainer/shared';
import { expect, it } from 'vitest';
import { googleCalendarManifest } from './google-calendar-contract.js';
import { normalizeGoogleEvent } from './google-calendar-provider.js';

const calendar = '57e47d0c-31da-4f66-b80d-183fd860f7d5';
const window = { from: '2030-03-01T00:00:00Z', to: '2030-04-01T00:00:00Z' };
const event = {
  id: 'event1',
  iCalUID: 'event@example.com',
  summary: 'Private title',
  description: '<p>Hello &amp; goodbye</p>',
  start: { date: '2030-03-10' },
  end: { date: '2030-03-11' },
  organizer: { email: 'dana@example.com', self: true },
  attendees: [{ email: 'guest@example.com', responseStatus: 'needsAction' }],
};
it('publishes a member connection and sync schedules without CRM bindings', () => {
  const manifest = googleCalendarManifest({
    version: '1.0.0',
    serverRange: '>=0.1.0 <0.2.0',
    handlerDigest: 'a'.repeat(64),
    packageDigest: 'a'.repeat(64),
  });
  expect(manifest).toMatchObject({
    name: 'google-calendar',
    connection: 'member',
    calendar: { qualify: 'guests' },
  });
  expect(manifest.bindings).toBeUndefined();
});

it('normalizes all-day recurrence through the daylight-saving offset change', () => {
  expect(calendarDayStart('2030-03-10', 'America/New_York')).toBe('2030-03-10T05:00:00.000Z');
  const copy = normalizeGoogleEvent(
    { ...event, originalStartTime: event.start },
    calendar,
    'America/New_York',
    window,
  );
  expect(copy).toMatchObject({
    change: 'entry',
    key: { occurrence: '2030-03-10' },
    entry: {
      startsAt: '2030-03-10T05:00:00.000Z',
      endsAt: '2030-03-11T04:00:00.000Z',
      allDay: true,
      summary: 'Hello & goodbye',
      participants: [
        { email: 'dana@example.com' },
        { email: 'guest@example.com', response: 'needs_action' },
      ],
    },
  });
});

it('shares private and guestless events like any other, and addresses sparse cancellations by ID', () => {
  const copy = normalizeGoogleEvent(
    { ...event, visibility: 'private', attendees: undefined } as typeof event,
    calendar,
    'UTC',
    window,
  );
  expect(copy).toMatchObject({
    change: 'entry',
    sourceItemId: 'event1',
    entry: {
      title: 'Private title',
      participants: [{ email: 'dana@example.com', role: 'organizer' }],
    },
  });
  expect(
    normalizeGoogleEvent({ id: 'event1', status: 'cancelled' }, calendar, 'UTC', window),
  ).toMatchObject({ change: 'cancel', sourceItemId: 'event1' });
});

it('keeps a human guest when the invitation exceeds the copy limit', () => {
  const attendees = Array.from({ length: 205 }, (_, i) => ({
    email: `room-${i}@example.test`,
    resource: true,
  }));
  const guest = { email: 'late-in-list@example.test' };
  const copy = normalizeGoogleEvent(
    { ...event, attendees: [...attendees, guest] },
    calendar,
    'UTC',
    window,
  );
  expect(copy.change).toBe('entry');
  if (copy.change !== 'entry') throw new Error('expected a meeting copy');
  expect(copy.entry.participants).toHaveLength(200);
  expect(copy.entry.participants[1]).toMatchObject(guest);
});
