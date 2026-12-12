import type { Tx } from '../db/tx.js';

const format = (time: Date, timeZone: string, options: Intl.DateTimeFormatOptions) =>
  Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', ...options })
      .formatToParts(time)
      .map(({ type, value }) => [type, value]),
  );

/**
 * A moment as an agent should say it, such as "Tuesday 2027-01-12 14:00". A model
 * given a UTC time reads its hour out, so it never sees one.
 */
export function localTime(value: string | Date, timeZone: string) {
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) return String(value);
  const { weekday, year, month, day, hour, minute } = format(time, timeZone, {
    weekday: 'long',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  return `${weekday} ${year}-${month}-${day} ${hour}:${minute}`;
}

/** What the agent needs to know about time: now, and the zone of every time it is given. */
export function timeContext(now: Date, timeZone: string) {
  const { timeZoneName } = format(now, timeZone, { timeZoneName: 'longOffset' });
  return `It is now ${localTime(now, timeZone)}. Every time you are given is local time in ${timeZone} (${timeZoneName}). Say hours as given and never convert them.`;
}

export async function workspaceZone(tx: Tx, workspaceId: string) {
  const [row] = await tx<{ zone: string }[]>`
    select coalesce(settings->>'timeZone','UTC') as zone from workspaces where id = ${workspaceId}`;
  return row?.zone ?? 'UTC';
}
