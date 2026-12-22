import { z } from 'zod';
import type { MatchedParticipant, MemberReferences, UnmatchedParticipant } from './api.js';
import { isoDateTimeSchema } from './values.js';

export const GOOGLE_CALENDAR_REGISTRATION_ID = '9a57bcb7-ca01-49ba-89b2-0f5971133200';

export const calendarResponseSchema = z.enum(['accepted', 'declined', 'tentative', 'needs_action']);
export type CalendarResponse = z.infer<typeof calendarResponseSchema>;

/** Field references are names on the API, universal IDs in storage. */
export const objectCalendarSchema = z.strictObject({
  start: z.string().min(1),
  end: z.string().min(1).optional(),
  duration: z
    .strictObject({ field: z.string().min(1), unit: z.enum(['minutes', 'hours']) })
    .optional(),
  entry: z.string().min(1).optional(),
  blocks: z
    .union([
      z.strictObject({ field: z.string().min(1) }),
      z.strictObject({ member: z.string().min(1) }),
    ])
    .optional(),
  hide: z
    .strictObject({ field: z.string().min(1), values: z.array(z.string().min(1)).min(1) })
    .optional(),
});
export type ObjectCalendar = z.infer<typeof objectCalendarSchema>;

export const calendarWindowSchema = z.strictObject({
  from: isoDateTimeSchema,
  to: isoDateTimeSchema,
});
const calendarSelectionSchema = calendarWindowSchema.extend({
  members: z.array(z.string().min(1).max(200)).max(20).optional(),
  calendars: z.array(z.uuid()).max(20).optional(),
  busyOnly: z.boolean().optional(),
});
const withinSelectorLimit = (input: z.infer<typeof calendarSelectionSchema>) =>
  (input.members?.length ?? 0) + (input.calendars?.length ?? 0) <= 20;
export const calendarQuerySchema = calendarSelectionSchema.refine(withinSelectorLimit);
const calendarDisplaySelectionSchema = calendarSelectionSchema.extend({
  objectTimeZone: z
    .string()
    .refine(isIanaTimeZone)
    .optional()
    .describe(
      'Include configured workspace records in this IANA display time zone. Blocking time uses the workspace time zone.',
    ),
  includeLinkedObjects: z
    .boolean()
    .optional()
    .describe(
      'With objectTimeZone, include records linked to a meeting in the response; linkedEntryId identifies that meeting for display deduplication.',
    ),
});
export const calendarDisplayQuerySchema =
  calendarDisplaySelectionSchema.refine(withinSelectorLimit);
export const calendarRestQuerySchema = calendarDisplaySelectionSchema
  .extend({ details: z.boolean().optional() })
  .refine(withinSelectorLimit);
export type CalendarQuery = z.infer<typeof calendarRestQuerySchema>;

export type CalendarInterval = { start: string; end: string };
export type CalendarAvailability = {
  kind: 'member' | 'calendar';
  id: string;
  busy: CalendarInterval[];
} & (
  | { coverage: 'complete' }
  | {
      coverage: 'unknown';
      reason: 'missing' | 'not_ready' | 'stale' | 'outside_window';
    }
);
export type CalendarScheduleDetails = {
  conferenceLink: string | null;
  location: string | null;
  participants: {
    matched: (MatchedParticipant & { name?: string })[];
    unmatched: (UnmatchedParticipant & { name?: string })[];
  };
  recordingId?: string;
  eventId?: string;
};
export type CalendarObjectItem = {
  id: string;
  title: string;
  objectId: string;
  object: string;
  objectLabel: string;
  startsAt: string;
  endsAt: string;
  dates?: [string, string];
  /** Linked meeting returned in this response, when includeLinkedObjects is true. */
  linkedEntryId?: string;
  /** Current assigned member IDs, independent of length and linked meetings. Omitted for objects without calendar.blocks. */
  assignedMembers?: string[];
  blocks?: string[];
  notBlocking?: 'no_member' | 'member_left' | 'no_length';
};
export type CalendarResult = {
  objectItems?: CalendarObjectItem[];
  members?: MemberReferences;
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
    busyBlocks?: CalendarInterval[];
    entries?: ({
      id: string;
      title: string;
      startsAt: string;
      endsAt: string;
      allDay: boolean;
      timeZone: string | null;
      status: string;
      response?: CalendarResponse;
    } & Partial<CalendarScheduleDetails>)[];
  }[];
};

const showAs = z.enum(['busy', 'free']);
const times = { startsAt: isoDateTimeSchema, endsAt: isoDateTimeSchema };
const sourceKey = z.string().min(1).max(1024);
const identity = {
  calendar: z.uuid(),
  // Up to 2,049: a source's items are `<source>/<item>`, each up to 1,024.
  sourceItemId: z.string().min(1).max(2049),
  /** The source calendar's key (calendars spec 5.7); omitted for the primary. */
  source: sourceKey.optional(),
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
  /** The source revision the provider read; refused once the member changed it. */
  sources: z.number().int().positive().optional(),
});
export const calendarScanSchema = calendarObservationSchema.extend(calendarWindowSchema.shape);
export const calendarTokenSchema = z.strictObject({
  generation: z.number().int().positive(),
  token: z.number().int().positive(),
});
export const calendarCopiesSchema = calendarTokenSchema.extend({
  copies: z.array(calendarCopySchema).min(1).max(50),
});

/** How a member's source calendar syncs (calendars spec 5.7). */
export const calendarSourceModeSchema = z.enum(['import', 'busy', 'off']);
export type CalendarSourceMode = z.infer<typeof calendarSourceModeSchema>;

/** A provider's list of a member's source calendars, replacing the last one. */
export const calendarSourcesReportSchema = z
  .strictObject({
    generation: z.number().int().positive(),
    /** False when the provider could list only the primary calendar. */
    listed: z.boolean(),
    sources: z
      .array(
        z.strictObject({
          key: sourceKey,
          name: z.string().trim().min(1).max(500),
          primary: z.boolean(),
        }),
      )
      .min(1)
      .max(250),
  })
  .refine((input) => input.sources.filter((source) => source.primary).length === 1, {
    message: 'exactly one source must be primary',
  })
  .refine(
    (input) => new Set(input.sources.map((source) => source.key)).size === input.sources.length,
    {
      message: 'source keys must be unique',
    },
  );

/** A member's choices for their own calendar's sources. */
export const calendarSourceChoicesSchema = z.strictObject({
  revision: z.number().int().positive(),
  modes: z.record(sourceKey, calendarSourceModeSchema),
});

export type CalendarSource = {
  key: string;
  name: string;
  primary: boolean;
  mode: CalendarSourceMode;
};
/** The caller's own member calendars and their sources (calendars spec 5.7). */
export type MemberCalendarSources = {
  calendars: Array<{
    id: string;
    name: string;
    installation: string;
    connection: string;
    listed: boolean;
    revision: number;
    sources: CalendarSource[];
  }>;
};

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
