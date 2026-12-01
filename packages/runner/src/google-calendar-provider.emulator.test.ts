import { assert, expect, it } from 'vitest';
import {
  GOOGLE_CALENDAR_LIST_URL,
  googleCalendarListPage,
  googleCalendarPage,
  googleEventsUrl,
  googleJson,
  normalizeGoogleEvent,
} from './google-calendar-provider.js';
import { useGoogleEmulator } from './google-emulator-test-fixture.js';

// Reads Google Calendar through vercel-labs/emulate's stateful Calendar API, so the
// provider's URLs and response schemas are checked against a server rather than
// hand-written fixtures. Field-level normalization stays in google-calendar-provider.test.ts.
const member = 'member@example.com';
const calendar = '57e47d0c-31da-4f66-b80d-183fd860f7d5';
const window = { from: '2030-03-01T00:00:00Z', to: '2030-04-01T00:00:00Z' };
const signal = new AbortController().signal;
const { transport } = useGoogleEmulator(member, {
  calendars: [
    { id: 'primary', user_email: member, summary: member, primary: true, time_zone: 'UTC' },
  ],
  calendar_events: [
    {
      id: 'kickoff',
      user_email: member,
      calendar_id: 'primary',
      summary: 'Project kickoff',
      start_date_time: '2030-03-10T09:00:00.000Z',
      end_date_time: '2030-03-10T09:30:00.000Z',
      attendees: [{ email: member }, { email: 'dana@example.com' }],
    },
  ],
});

it('lists the primary calendar from the calendar list', async () => {
  const { ok, body } = await googleJson(transport, new URL(GOOGLE_CALENDAR_LIST_URL), signal);
  expect(ok).toBe(true);
  const page = googleCalendarListPage.parse(body);
  expect(page.items).toContainEqual(expect.objectContaining({ id: 'primary', primary: true }));
});

it('reads and normalizes primary calendar events', async () => {
  const url = new URL(googleEventsUrl({ key: 'primary', primary: true }));
  url.searchParams.set('timeMin', window.from);
  url.searchParams.set('timeMax', window.to);
  url.searchParams.set('singleEvents', 'true');
  const { ok, body } = await googleJson(transport, url, signal);
  expect(ok).toBe(true);
  // Real Google returns the calendar's timeZone on events.list; emulate 0.15 omits it.
  const page = googleCalendarPage.parse({ timeZone: 'UTC', ...(body as object) });
  const event = page.items.find((item) => item.id === 'kickoff');
  assert(event, 'seeded event is listed');
  // emulate 0.15 events carry no organizer or iCalUID, which real Google always sends,
  // so the provider safely degrades them to busy-time only. Once emulate adds those
  // fields this should become a full 'entry' with participants.
  expect(normalizeGoogleEvent(event, calendar, page.timeZone, window)).toMatchObject({
    change: 'busy_only',
    calendar,
    sourceItemId: 'kickoff',
    startsAt: '2030-03-10T09:00:00.000Z',
    endsAt: '2030-03-10T09:30:00.000Z',
    showAs: 'busy',
  });
});
