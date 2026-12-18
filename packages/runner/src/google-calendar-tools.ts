import { createHash } from 'node:crypto';
import { RetryLater } from '@retainer/extension';
import { RetainerApiError, type RetainerClient } from '@retainer/sdk';
import { isIanaTimeZone, normalizeEmail } from '@retainer/shared';
import { z } from 'zod';
import { GOOGLE_CALENDAR } from './google-calendar-ids.js';
import {
  CalendarProviderError,
  GOOGLE_EVENTS_URL as events,
  googleEventSchema,
  normalizeGoogleEvent,
} from './google-calendar-provider.js';

const guest = z.union([z.strictObject({ person: z.uuid() }), z.strictObject({ email: z.email() })]);
const timestamp = z.iso.datetime({ offset: true });
const notify = z.enum(['all', 'externalOnly', 'none']).default('all');
const changes = {
  title: z.string().trim().min(1).max(500),
  start: timestamp,
  end: timestamp,
  timeZone: z.string().min(1).max(100),
  description: z.string().max(8000).optional(),
  location: z.string().max(500).optional(),
};
export const calendarCreateInput = z.strictObject({
  ...changes,
  guests: z.array(guest).max(50),
  addMeet: z.boolean().default(true),
  notify,
});
export const calendarUpdateInput = z.strictObject({
  ...(Object.fromEntries(
    Object.entries(changes).map(([key, value]) => [key, value.optional()]),
  ) as {
    [K in keyof typeof changes]: z.ZodOptional<(typeof changes)[K]>;
  }),
  entry: z.uuid(),
  notify,
  addGuests: z.array(guest).max(50).optional(),
  removeGuests: z.array(guest).max(50).optional(),
});
export const calendarCancelInput = z.strictObject({ entry: z.uuid(), notify });
type Guest = z.infer<typeof guest>;
type Request = (
  url: URL,
  init?: RequestInit,
) => Promise<{ status: number; ok: boolean; body: unknown }>;
type Calendar = { calendar: string; generation: number; timeZone: string };

async function resolveGuests(sdk: RetainerClient, guests: Guest[]) {
  const records = guests.flatMap((item) => ('person' in item ? [item.person] : []));
  const resolved = records.length ? (await sdk.calendarGuestEmails(records)).emails : [];
  let index = 0;
  return [
    ...new Set(
      guests.map((item) =>
        normalizeEmail('email' in item ? item.email : (resolved[index++] as string)),
      ),
    ),
  ];
}

function checkTimes(start: string, end: string, timeZone: string) {
  if (!isIanaTimeZone(timeZone)) throw new CalendarProviderError('invalid_time_zone');
  const duration = Date.parse(end) - Date.parse(start);
  if (duration <= 0 || duration > 14 * 86400_000)
    throw new CalendarProviderError('invalid_event_interval');
}

/** Google accepts base32hex IDs. The durable extension job is the idempotency key. */
export function googleEventId(job: string) {
  const hex = createHash('sha256').update(job).digest('hex');
  const bits = BigInt(`0x${hex}`).toString(2).padStart(256, '0').padEnd(260, '0');
  return Array.from({ length: bits.length / 5 }, (_, index) =>
    Number.parseInt(bits.slice(index * 5, index * 5 + 5), 2).toString(32),
  ).join('');
}

function calendarRejection(status: number, legacyCode: string, retainReceipt: boolean) {
  if (!retainReceipt) return new CalendarProviderError(legacyCode);
  return new CalendarProviderError(
    [400, 401, 403, 404, 410, 412, 422].includes(status)
      ? 'provider_calendar_rejected'
      : 'provider_event_unconfirmed',
  );
}

function resultEvent(result: Awaited<ReturnType<Request>>, retainReceipt = false) {
  if (!result.ok)
    throw calendarRejection(
      result.status,
      result.status === 404 || result.status === 410
        ? 'not_on_calendar'
        : 'provider_calendar_refused',
      retainReceipt,
    );
  return googleEventSchema.parse(result.body);
}

function patchEvent(url: URL, method: string, body: object, etag?: string): [URL, RequestInit] {
  return [
    url,
    {
      method,
      body: JSON.stringify(body),
      headers: {
        'content-type': 'application/json',
        ...(etag ? { 'if-match': etag } : {}),
      },
    },
  ];
}

export async function scheduleGoogleEvent(
  sdk: RetainerClient,
  request: Request,
  calendar: Calendar,
  functionId: string,
  job: string,
  input: unknown,
  retainReceipt = false,
) {
  if (functionId === GOOGLE_CALENDAR.create) {
    const parsed = calendarCreateInput.safeParse(input);
    if (!parsed.success) throw new CalendarProviderError('invalid_input');
    const create = parsed.data;
    checkTimes(create.start, create.end, create.timeZone);
    const emails = await resolveGuests(sdk, create.guests);
    const clock = await sdk.beginCalendarObservation({
      calendar: calendar.calendar,
      generation: calendar.generation,
    });
    const id = googleEventId(job);
    const url = new URL(events);
    url.searchParams.set('sendUpdates', create.notify);
    url.searchParams.set('conferenceDataVersion', '1');
    const result = await request(
      ...patchEvent(url, 'POST', {
        id,
        summary: create.title,
        description: create.description,
        location: create.location,
        start: { dateTime: create.start, timeZone: create.timeZone },
        end: { dateTime: create.end, timeZone: create.timeZone },
        attendees: emails.map((email) => ({ email })),
        ...(create.addMeet
          ? {
              conferenceData: {
                createRequest: { requestId: id, conferenceSolutionKey: { type: 'hangoutsMeet' } },
              },
            }
          : {}),
      }),
    );
    const receipt = result.status === 409 ? await request(new URL(`${events}/${id}`)) : result;
    if (retainReceipt && result.status === 409 && !receipt.ok)
      throw new CalendarProviderError('provider_event_unconfirmed');
    return publish(sdk, calendar, clock, resultEvent(receipt, retainReceipt), retainReceipt);
  }
  const update = functionId === GOOGLE_CALENDAR.cancel ? null : calendarUpdateInput.parse(input);
  const args = update ?? calendarCancelInput.parse(input);
  const own = await sdk.ownCalendarCopy(args.entry, !update).catch((error: unknown) => {
    if (retainReceipt && error instanceof RetainerApiError && error.code === 'not_on_calendar')
      throw new CalendarProviderError('calendar_entry_missing');
    throw error;
  });
  const clock = await sdk.beginCalendarObservation({
    calendar: own.calendar,
    generation: own.generation,
  });
  const url = new URL(`${events}/${encodeURIComponent(own.sourceItemId)}`);
  if (!update) {
    url.searchParams.set('sendUpdates', args.notify);
    const result = await request(url, { method: 'DELETE' });
    if (!result.ok && ![404, 410].includes(result.status))
      throw calendarRejection(result.status, 'provider_calendar_refused', retainReceipt);
    await publishCopies(sdk, retainReceipt, {
      ...clock,
      copies: [{ calendar: own.calendar, sourceItemId: own.sourceItemId, change: 'cancel' }],
    });
    return { entry: args.entry, eventId: own.sourceItemId, cancelled: true };
  }
  const [add, remove] = await Promise.all([
    resolveGuests(sdk, update.addGuests ?? []),
    resolveGuests(sdk, update.removeGuests ?? []),
  ]);
  const existing = resultEvent(await request(url), retainReceipt);
  if (!existing.organizer?.self) throw new CalendarProviderError('not_organizer');
  // The provider may have newer guests than Retainer's last calendar sync.
  if (
    own.familyEmails &&
    (existing.attendees ?? []).some(
      (person) =>
        !person.organizer &&
        (!person.email || !own.familyEmails?.includes(normalizeEmail(person.email))),
    )
  )
    throw new CalendarProviderError('job_family_fence');
  const changed: Record<string, unknown> = {};
  const fields = [
    ['summary', update.title],
    ['description', update.description],
    ['location', update.location],
  ] as const;
  for (const [field, value] of fields)
    if (value !== undefined && value !== existing[field]) changed[field] = value;
  if (update.start || update.end || update.timeZone) {
    const start = update.start ?? existing.start?.dateTime;
    const end = update.end ?? existing.end?.dateTime;
    const timeZone = update.timeZone ?? existing.start?.timeZone ?? calendar.timeZone;
    if (!start || !end) throw new CalendarProviderError('invalid_event_interval');
    checkTimes(start, end, timeZone);
    if (
      Date.parse(start) !== Date.parse(existing.start?.dateTime ?? '') ||
      (update.timeZone && existing.start?.timeZone !== timeZone)
    )
      changed.start = { dateTime: start, timeZone };
    if (
      Date.parse(end) !== Date.parse(existing.end?.dateTime ?? '') ||
      (update.timeZone && existing.end?.timeZone !== timeZone)
    )
      changed.end = { dateTime: end, timeZone };
  }
  if (add.length || remove.length) {
    const attendees = (existing.attendees ?? []).flatMap((person) =>
      person.email ? [[normalizeEmail(person.email), person] as const] : [],
    );
    const original = new Map(attendees);
    const revised = new Map(original);
    for (const email of remove) {
      if (revised.get(email)?.organizer) throw new CalendarProviderError('cannot_remove_organizer');
      revised.delete(email);
    }
    for (const email of add) if (!revised.has(email)) revised.set(email, { email });
    if (
      revised.size !== original.size ||
      [...revised.keys()].some((email) => !original.has(email))
    ) {
      changed.attendees = [...revised.values()];
    }
  }
  if (!Object.keys(changed).length) return publish(sdk, calendar, clock, existing, retainReceipt);
  url.searchParams.set('sendUpdates', args.notify);
  const result = await request(...patchEvent(url, 'PATCH', changed, existing.etag));
  if (result.status === 412) throw new RetryLater({ code: 'provider_event_changed' });
  return publish(sdk, calendar, clock, resultEvent(result, retainReceipt), retainReceipt);
}

async function publish(
  sdk: RetainerClient,
  calendar: Calendar,
  clock: { token: number; generation: number },
  event: z.infer<typeof googleEventSchema>,
  retainReceipt: boolean,
) {
  const copy = normalizeGoogleEvent(event, calendar.calendar, calendar.timeZone, {
    from: '1900-01-01T00:00:00Z',
    to: '9999-01-01T00:00:00Z',
  });
  const saved = await publishCopies(sdk, retainReceipt, { ...clock, copies: [copy] });
  return {
    entry: saved?.entries[event.id] ?? null,
    eventId: event.id,
    googleLink: event.htmlLink ?? '',
    meetingLink:
      event.hangoutLink ??
      event.conferenceData?.entryPoints?.find((entry) => entry.entryPointType === 'video')?.uri ??
      null,
  };
}

async function publishCopies(
  sdk: RetainerClient,
  retainReceipt: boolean,
  input: Parameters<RetainerClient['syncCalendarCopies']>[0],
) {
  try {
    return await sdk.syncCalendarCopies(input);
  } catch (error) {
    // Google already returned a receipt. A fenced or unavailable CRM copy can
    // sync later; it cannot invalidate the provider result or trigger another send.
    if (!retainReceipt) throw error;
    return null;
  }
}
