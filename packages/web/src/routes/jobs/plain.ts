import type { JobGrantCeiling, JobLimits } from '@retainer/shared';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY_NAMES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const MONTH_NAMES = [
  'JAN',
  'FEB',
  'MAR',
  'APR',
  'MAY',
  'JUN',
  'JUL',
  'AUG',
  'SEP',
  'OCT',
  'NOV',
  'DEC',
];

/** The values a cron field allows, or null when it is not a plain list, range or step. */
function expand(raw: string, min: number, max: number, names: string[] = []) {
  const text = raw.toUpperCase().replace(/[A-Z]+/g, (name) => {
    const index = names.indexOf(name);
    return index < 0 ? 'x' : String(index + min);
  });
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const match = /^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!match?.[1]) return null;
    const step = match[2] === undefined ? 1 : Number(match[2]);
    const [start = min, end = match[2] === undefined ? start : max] =
      match[1] === '*' ? [min, max] : match[1].split('-').map(Number);
    if (step < 1 || start < min || end > max || end < start) return null;
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return [...values].sort((a, b) => a - b);
}

const pad = (value: number) => String(value).padStart(2, '0');
const list = (items: string[]) =>
  items.length <= 1
    ? (items[0] ?? '')
    : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

/** Weekdays as runs: [0..4] reads "Sun–Thu", [1, 3] reads "Mon, Wed". */
function weekdays(days: number[]) {
  const runs: number[][] = [];
  for (const day of days) {
    const run = runs[runs.length - 1];
    if (run && run[run.length - 1] === day - 1) run.push(day);
    else runs.push([day]);
  }
  return runs
    .flatMap((run) =>
      run.length >= 3
        ? [`${DAYS[run[0] ?? 0]}–${DAYS[run[run.length - 1] ?? 0]}`]
        : run.map((day) => DAYS[day] ?? ''),
    )
    .join(', ');
}

/**
 * A five-field cron in plain words, such as "Sun–Thu at 09:00". Shapes it
 * cannot say plainly come back as "Schedule <cron>".
 */
export function scheduleText(cron: string) {
  const fallback = `Schedule ${cron}`;
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return fallback;
  const [minuteText = '', hourText = '', dayText = '', monthText = '', weekdayText = ''] = fields;
  const minutes = expand(minuteText, 0, 59);
  const hours = expand(hourText, 0, 23);
  const days = expand(dayText, 1, 31);
  const weekdayValues = expand(weekdayText, 0, 7, DAY_NAMES);
  if (!minutes || !hours || !days || !weekdayValues || !expand(monthText, 1, 12, MONTH_NAMES))
    return fallback;
  if (monthText !== '*') return fallback;
  const weekdaySet = [...new Set(weekdayValues.map((day) => day % 7))].sort((a, b) => a - b);

  let when: string;
  if (dayText === '*' && (weekdayText === '*' || weekdaySet.length === 7)) when = 'Every day';
  else if (dayText === '*') when = weekdays(weekdaySet);
  else if (weekdayText === '*')
    when = `On day${days.length > 1 ? 's' : ''} ${list(days.map(String))} of each month`;
  else return fallback;

  let time: string;
  if (minutes.length === 1 && hourText !== '*' && hours.length <= 4)
    time = `at ${list(hours.map((hour) => `${pad(hour)}:${pad(minutes[0] ?? 0)}`))}`;
  else if (hourText === '*' && minutes.length === 1)
    time = minutes[0] === 0 ? 'every hour' : `every hour at :${pad(minutes[0] ?? 0)}`;
  else if (
    hourText === '*' &&
    /^\*\/\d{1,2}$/.test(minuteText) &&
    60 % Number(minuteText.slice(2)) === 0
  )
    // A step that does not divide the hour leaves an uneven gap at the hour, so it stays raw.
    time = `every ${minuteText.slice(2)} minutes`;
  else return fallback;

  if (time.startsWith('at ')) return `${when} ${time}`;
  const capitalized = `${time[0]?.toUpperCase()}${time.slice(1)}`;
  return when === 'Every day' ? capitalized : `${capitalized}, ${when}`;
}

const count = (value: number, noun: string) => `${value} ${noun}${value === 1 ? '' : 's'}`;

/** What a send is called on this plan: an email when every send tool is Gmail. */
export function sendNoun(grant: Pick<JobGrantCeiling, 'tools'>) {
  const sends = grant.tools.filter(({ effectClass }) => effectClass === 'send');
  if (!sends.length) return null;
  return sends.every(({ operation }) => operation === 'gmail_send_email') ? 'email' : 'message';
}

/** A version's limits in plain words, such as "Up to 300 emails, 40 runs, 120 days". */
export function limitsText(limits: JobLimits, noun: string | null = 'send') {
  const parts = [
    ...(noun && limits.maxSends > 0 ? [count(limits.maxSends, noun)] : []),
    count(limits.maxRuns, 'run'),
    count(limits.maxDays, 'day'),
  ];
  const perRun = limits.runSeconds
    ? `, ${
        limits.runSeconds % 60 === 0
          ? count(limits.runSeconds / 60, 'minute')
          : count(limits.runSeconds, 'second')
      } per run`
    : '';
  const silent = noun && limits.maxSends === 0 ? `No ${noun}s. ` : '';
  return `${silent}Up to ${parts.join(', ')}${perRun}`;
}
