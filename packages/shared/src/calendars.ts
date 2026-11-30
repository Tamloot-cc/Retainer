import { z } from 'zod';
import { isoDateTimeSchema } from './values.js';

export const GOOGLE_CALENDAR_REGISTRATION_ID = '9a57bcb7-ca01-49ba-89b2-0f5971133200';

export const calendarResponseSchema = z.enum(['accepted', 'declined', 'tentative', 'needs_action']);
export type CalendarResponse = z.infer<typeof calendarResponseSchema>;

export const calendarWindowSchema = z.strictObject({
  from: isoDateTimeSchema,
  to: isoDateTimeSchema,
});
export const calendarQuerySchema = calendarWindowSchema
  .extend({
    members: z.array(z.string().min(1).max(200)).max(20).optional(),
    calendars: z.array(z.uuid()).max(20).optional(),
    busyOnly: z.boolean().optional(),
  })
  .refine((input) => (input.members?.length ?? 0) + (input.calendars?.length ?? 0) <= 20);
export type CalendarQuery = z.infer<typeof calendarQuerySchema>;

export type CalendarInterval = { start: string; end: string };
export type CalendarAvailability = {
  kind: 'member' | 'calendar';
  id: string;
} & (
  | { coverage: 'complete' }
  | {
      coverage: 'unknown';
      reason: 'missing' | 'not_ready' | 'stale' | 'outside_window';
    }
);
export type CalendarResult = {
  availability: CalendarAvailability[];
  calendars: {
    id: string;
    kind: 'member' | 'resource';
    owner?: string;
    name: string;
    connected: boolean;
    /** The member's connection failed or lost access; it syncs again only after a reconnect. */
    needsReconnect?: true;
    timeZone: string | null;
    freshness: 'fresh' | 'stale' | 'not_ready';
    syncedAt: string | null;
    coveredFrom: string | null;
    coveredTo: string | null;
    busy: CalendarInterval[];
    busyBlocks?: CalendarInterval[];
    entries?: {
      id: string;
      title: string;
      startsAt: string;
      endsAt: string;
      allDay: boolean;
      timeZone: string | null;
      status: string;
      response?: CalendarResponse;
    }[];
  }[];
};

const showAs = z.enum(['busy', 'free']);
const times = { startsAt: isoDateTimeSchema, endsAt: isoDateTimeSchema };
const identity = {
  calendar: z.uuid(),
  sourceItemId: z.string().min(1).max(1024),
  updated: isoDateTimeSchema.optional(),
};
const email = z.email().max(320);
export const calendarCopySchema = z.discriminatedUnion('change', [
  z.strictObject({
    ...identity,
    change: z.literal('entry'),
    key: z.strictObject({
      organizer: email,
      uid: z.string().min(1).max(1024),
      occurrence: z.union([z.iso.date(), isoDateTimeSchema]).optional(),
    }),
    self: z
      .strictObject({ organizer: z.boolean(), response: calendarResponseSchema.optional() })
      .optional(),
    entry: z.strictObject({
      ...times,
      title: z.string().max(10000),
      summary: z.string().max(8000).optional(),
      allDay: z.boolean(),
      timeZone: z.string().min(1).max(100).optional(),
      status: z.enum(['confirmed', 'tentative']),
      showAs,
      location: z.string().max(500).optional(),
      conferenceLink: z.url().max(4096).optional(),
      sourceLink: z.url().max(4096).optional(),
      participants: z
        .array(
          z.strictObject({
            email,
            name: z.string().max(500).optional(),
            role: z.enum(['organizer', 'guest']),
            response: calendarResponseSchema.optional(),
            resource: z.boolean().optional(),
          }),
        )
        .max(200),
    }),
  }),
  z.strictObject({ ...identity, change: z.literal('busy_only'), ...times, showAs }),
  z.strictObject({ ...identity, change: z.literal('withdraw') }),
  z.strictObject({ ...identity, change: z.literal('cancel') }),
]);
export type CalendarCopy = z.infer<typeof calendarCopySchema>;

export const calendarObservationSchema = z.strictObject({
  calendar: z.uuid(),
  generation: z.number().int().positive(),
});
export const calendarScanSchema = calendarObservationSchema.extend(calendarWindowSchema.shape);
export const calendarTokenSchema = z.strictObject({
  generation: z.number().int().positive(),
  token: z.number().int().positive(),
});
export const calendarCopiesSchema = calendarTokenSchema.extend({
  copies: z.array(calendarCopySchema).min(1).max(50),
});

/** Whether a name is an IANA time zone, such as `Asia/Jerusalem`; fixed offsets are refused. */
export function isIanaTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return !/^[+-]/.test(zone);
  } catch {
    return false;
  }
}

/** The first instant of a civil date in an IANA zone, including offset transitions at midnight. */
export function calendarDayStart(date: string, timeZone: string): string {
  const nominal = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(nominal)) throw new RangeError('invalid calendar date');
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  let low = nominal - 36 * 3600_000;
  let high = nominal + 36 * 3600_000;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (formatter.format(mid) < date) low = mid;
    else high = mid;
  }
  return new Date(high).toISOString();
}
