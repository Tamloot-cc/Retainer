import { RetryLater } from '@retainer/extension';
import {
  type CalendarCopy,
  calendarCopySchema,
  calendarDayStart,
  calendarResponseSchema,
} from '@retainer/shared';
import { convert } from 'html-to-text';
import { z } from 'zod';
import { retryAfterSeconds } from './outcome.js';

/** The connected member's primary calendar, where scheduling tools write. */
export const GOOGLE_EVENTS_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
export const GOOGLE_CALENDAR_LIST_URL =
  'https://www.googleapis.com/calendar/v3/users/me/calendarList';

/** The events of one of the member's calendars; the primary by its alias. */
export function googleEventsUrl(source: { key: string; primary: boolean }) {
  return source.primary
    ? GOOGLE_EVENTS_URL
    : `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(source.key)}/events`;
}

export const googleCalendarListPage = z.object({
  items: z
    .array(
      z.object({
        id: z.string().min(1).max(1024),
        summary: z.string().optional(),
        summaryOverride: z.string().optional(),
        primary: z.boolean().optional(),
        hidden: z.boolean().optional(),
        deleted: z.boolean().optional(),
      }),
    )
    .default([]),
  nextPageToken: z.string().optional(),
});

export class CalendarProviderError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export async function googleJson(
  transport: typeof fetch,
  url: URL,
  signal: AbortSignal,
  init: RequestInit = {},
) {
  let response: Response;
  try {
    response = await transport(url, { ...init, redirect: 'error', signal });
  } catch {
    throw new RetryLater({ code: 'provider_unavailable' });
  }
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 4 * 1024 * 1024) throw new CalendarProviderError('provider_response_too_large');
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }
  if (
    response.status === 429 ||
    response.status >= 500 ||
    (response.status === 403 && /"(rateLimitExceeded|userRateLimitExceeded)"/.test(text))
  ) {
    throw new RetryLater({
      code: 'provider_rate_limited',
      retryAfterSeconds: retryAfterSeconds(response.headers),
    });
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, ok: response.ok, body };
}

const person = z.object({
  email: z.string().optional(),
  displayName: z.string().optional(),
  organizer: z.boolean().optional(),
  self: z.boolean().optional(),
  resource: z.boolean().optional(),
  responseStatus: z.string().optional(),
  optional: z.boolean().optional(),
  comment: z.string().optional(),
  additionalGuests: z.number().int().nonnegative().optional(),
});
const time = z.object({
  date: z.iso.date().optional(),
  dateTime: z.iso.datetime({ offset: true }).optional(),
  timeZone: z.string().optional(),
});
export const googleEventSchema = z.object({
  etag: z.string().optional(),
  id: z.string().min(1).max(1024),
  status: z.string().optional(),
  updated: z.iso.datetime({ offset: true }).optional(),
  eventType: z.string().optional(),
  visibility: z.string().optional(),
  transparency: z.string().optional(),
  start: time.optional(),
  end: time.optional(),
  originalStartTime: time.optional(),
  organizer: person.optional(),
  attendees: z.array(person).optional(),
  iCalUID: z.string().optional(),
  summary: z.string().optional(),
  description: z.string().optional(),
  location: z.string().optional(),
  htmlLink: z.string().optional(),
  hangoutLink: z.string().optional(),
  conferenceData: z
    .object({
      entryPoints: z.array(z.object({ entryPointType: z.string(), uri: z.string() })).optional(),
    })
    .optional(),
});
export const googleCalendarPage = z.object({
  timeZone: z.string().min(1),
  items: z.array(googleEventSchema).default([]),
  nextPageToken: z.string().optional(),
  nextSyncToken: z.string().optional(),
});

const response = (status?: string) =>
  calendarResponseSchema.safeParse(status === 'needsAction' ? 'needs_action' : status).data;
const validEmail = (email?: string) => z.email().safeParse(email).data;
const httpLink = (url?: string) =>
  url && /^https?:\/\//i.test(url) && z.url().safeParse(url).success
    ? url.slice(0, 4096)
    : undefined;
const plain = (text?: string) =>
  text === undefined
    ? undefined
    : convert(text, {
        wordwrap: false,
        selectors: [
          { selector: 'a', options: { ignoreHref: true } },
          { selector: 'img', format: 'skip' },
        ],
      }).slice(0, 8000);

function timestamp(value: z.infer<typeof time>, zone: string) {
  return (
    value.dateTime ??
    (value.date ? calendarDayStart(value.date, value.timeZone ?? zone) : undefined)
  );
}

export function normalizeGoogleEvent(
  input: z.infer<typeof googleEventSchema>,
  calendar: string,
  timeZone: string,
  window: { from: string; to: string },
  /** A non-primary calendar's ID, and whether it blocks time only (calendars spec 5.7). */
  origin: { source?: string; busyOnly?: boolean } = {},
): CalendarCopy {
  const identity = {
    calendar,
    sourceItemId: origin.source ? `${origin.source}/${input.id}` : input.id,
    ...(origin.source ? { source: origin.source } : {}),
    updated: input.updated,
  };
  if (input.status === 'cancelled') return { ...identity, change: 'cancel' };
  if (input.eventType === 'workingLocation' || input.eventType === 'birthday') {
    return { ...identity, change: 'withdraw' };
  }
  if (!input.start || !input.end) throw new CalendarProviderError('provider_invalid_event');
  const zone = input.start.timeZone ?? timeZone;
  const startsAt = timestamp(input.start, zone),
    endsAt = timestamp(input.end, zone);
  if (!startsAt || !endsAt) throw new CalendarProviderError('provider_invalid_event');
  if (
    Date.parse(startsAt) >= Date.parse(window.to) ||
    Date.parse(endsAt) <= Date.parse(window.from)
  ) {
    return { ...identity, change: 'withdraw' };
  }
  const self = input.attendees?.find((attendee) => attendee.self);
  const ownResponse = response(self?.responseStatus);
  if (ownResponse === 'declined') return { ...identity, change: 'withdraw' };
  const showAs = input.transparency === 'transparent' ? 'free' : 'busy';
  const organizer = validEmail(input.organizer?.email);
  if (
    origin.busyOnly ||
    ['private', 'confidential'].includes(input.visibility ?? '') ||
    !organizer ||
    !input.iCalUID
  ) {
    return { ...identity, change: 'busy_only', startsAt, endsAt, showAs };
  }
  const organizerAttendee = input.attendees?.find((attendee) => attendee.organizer);
  const ownEmail = origin.source?.toLowerCase() ?? self?.email?.toLowerCase();
  const guests = (input.attendees ?? []).flatMap((attendee) => {
    const email = validEmail(attendee.email);
    return email && email.toLowerCase() !== organizer.toLowerCase()
      ? [
          {
            email,
            name: attendee.displayName?.slice(0, 500),
            role: 'guest' as const,
            response: response(attendee.responseStatus),
            resource: attendee.resource,
          },
        ]
      : [];
  });
  // Rooms and the calendar's own address go last, so the cap drops them first.
  const sortsLast = (guest: (typeof guests)[number]) =>
    Number(!!guest.resource || guest.email.toLowerCase() === ownEmail);
  return calendarCopySchema.parse({
    ...identity,
    change: 'entry',
    key: {
      organizer,
      uid: input.iCalUID,
      occurrence: input.originalStartTime?.date ?? input.originalStartTime?.dateTime,
    },
    self: { organizer: input.organizer?.self === true, response: ownResponse },
    entry: {
      title: (input.summary || '(No title)').slice(0, 10000),
      summary: plain(input.description),
      startsAt,
      endsAt,
      allDay: !!input.start.date,
      timeZone: zone,
      status: input.status === 'tentative' ? 'tentative' : 'confirmed',
      showAs,
      location: input.location?.slice(0, 500),
      sourceLink: httpLink(input.htmlLink),
      conferenceLink: httpLink(
        input.hangoutLink ??
          input.conferenceData?.entryPoints?.find((entry) => entry.entryPointType === 'video')?.uri,
      ),
      participants: [
        {
          email: organizer,
          role: 'organizer',
          response: response(organizerAttendee?.responseStatus),
          resource: input.organizer?.resource ?? organizerAttendee?.resource,
        },
        ...guests.sort((a, b) => sortsLast(a) - sortsLast(b)).slice(0, 199),
      ],
    },
  });
}
