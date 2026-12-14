import { z } from 'zod';
import { isIanaTimeZone } from './calendars.js';

export const JOB_START_WINDOW_MINUTES = 60;

function offsetAt(instant: Date, timeZone: string) {
  const label = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'longOffset' })
    .formatToParts(instant)
    .find((part) => part.type === 'timeZoneName')?.value;
  return label === 'GMT' ? '+00:00' : label?.slice(3);
}

export const jobStartAt = z
  .strictObject({
    at: z.iso.datetime({ offset: true }).refine((value) => !/\.\d{4}/.test(value), {
      message: 'Use millisecond precision or coarser.',
    }),
    timeZone: z.string().min(1).max(100),
  })
  .refine(
    ({ at, timeZone }) => {
      if (!isIanaTimeZone(timeZone)) return false;
      try {
        const offset = at.endsWith('Z') ? '+00:00' : at.slice(-6);
        return offsetAt(new Date(at), timeZone) === offset;
      } catch {
        return false;
      }
    },
    { message: 'Use an IANA time zone and its offset at that date and time.', path: ['at'] },
  )
  .describe('One-off start time with an explicit offset matching the IANA time zone.');

export type JobStartAt = z.infer<typeof jobStartAt>;

/** Rebuild the zoned representation of the stored instant for Start review. */
export function jobStartAtForInstant(instant: Date, timeZone: string): JobStartAt {
  const offset = offsetAt(instant, timeZone);
  if (!offset) throw new Error('start time zone has no offset');
  const wall = new Date(instant.getTime() - Date.parse(`1970-01-01T00:00:00${offset}`));
  return { at: wall.toISOString().replace(/Z$/, offset), timeZone };
}

export function jobStartDeadline(at: Date | string): Date {
  return new Date(new Date(at).getTime() + JOB_START_WINDOW_MINUTES * 60_000);
}
