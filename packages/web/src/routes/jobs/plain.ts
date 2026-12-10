import { cronFields } from '@retainer/extension';
import type { JobGrantCeiling, JobLimits } from '@retainer/shared';
import { joinWords } from '../../fields/common.js';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const pad = (value: number) => String(value).padStart(2, '0');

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
 * cannot say plainly come back as "Schedule <cron>", so it is never wrong.
 */
export function scheduleText(cron: string) {
  const fallback = `Schedule ${cron}`;
  const [minuteText = '', hourText = '', dayText = '', monthText = '', weekdayText = ''] = cron
    .trim()
    .split(/\s+/);
  let fields: ReturnType<typeof cronFields>;
  try {
    fields = cronFields(cron);
  } catch {
    return fallback;
  }
  if (monthText !== '*') return fallback;
  const { minutes, hours, days } = fields;

  let when: string;
  if (dayText === '*')
    when = fields.weekdays.length === 7 ? 'Every day' : weekdays(fields.weekdays);
  // Only days every month has: the 31st skips five months, the 29th one most years.
  else if (weekdayText === '*' && days.every((day) => day <= 28))
    when = `On day${days.length > 1 ? 's' : ''} ${joinWords(days.map(String), 'and')} of each month`;
  else return fallback;

  const [minute = 0] = minutes;
  if (minutes.length === 1 && hourText !== '*' && hours.length <= 4)
    return `${when} at ${joinWords(
      hours.map((hour) => `${pad(hour)}:${pad(minute)}`),
      'and',
    )}`;
  const step = /^\*\/(\d{1,2})$/.exec(minuteText)?.[1];
  const often =
    hourText !== '*'
      ? undefined
      : minutes.length === 1
        ? minute === 0
          ? 'Every hour'
          : `Every hour at :${pad(minute)}`
        : // A step that does not divide the hour leaves an uneven gap, so it stays raw.
          step && 60 % Number(step) === 0
          ? `Every ${step} minutes`
          : undefined;
  if (!often) return fallback;
  return when === 'Every day' ? often : `${often}, ${when}`;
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
