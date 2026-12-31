import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import { cronFields } from '@retainer/extension';
import {
  JOB_SWEEP_DEFAULT_STARTS,
  type JobPlanRules,
  type JobRecordFilter,
  type JobReenter,
  type JobTriggerSource,
  type ObjectView,
  type SchemaDescription,
} from '@retainer/shared';
import { joinWords } from '../../fields/common.js';
import { formatFor } from '../../locales/format.js';
import { englishI18n } from '../records/words.js';
import { describeFilter } from '../views/settings-summary.js';

const display = (i18n: I18n, descriptor: MessageDescriptor | undefined) =>
  descriptor ? i18n._(descriptor) : undefined;

const weekdayName = (day: number, i18n: I18n) =>
  formatFor(i18n).date(new Date(Date.UTC(2026, 0, 4 + day)), {
    weekday: 'short',
    timeZone: 'UTC',
  });
const pad = (value: number) => String(value).padStart(2, '0');

/** Weekdays as runs: [0..4] reads "Sun–Thu", [1, 3] reads "Mon, Wed". */
function weekdays(days: number[], i18n = englishI18n()) {
  const runs: number[][] = [];
  for (const day of days) {
    const run = runs[runs.length - 1];
    if (run && run[run.length - 1] === day - 1) run.push(day);
    else runs.push([day]);
  }
  return runs
    .flatMap((run) =>
      run.length >= 3
        ? [`${weekdayName(run[0] ?? 0, i18n)}–${weekdayName(run[run.length - 1] ?? 0, i18n)}`]
        : run.map((day) => weekdayName(day, i18n)),
    )
    .join(', ');
}

/**
 * A five-field cron in plain words, such as "Sun–Thu at 9:00". Shapes it
 * cannot say plainly come back as "On a custom schedule", so it never shows code.
 */
export function scheduleText(
  cron: string,
  i18n = englishI18n(),
  style: 'standalone' | 'title' | 'inline' = 'standalone',
) {
  const inline = style === 'inline';
  const fallback = inline ? t(i18n)`on a custom schedule` : t(i18n)`On a custom schedule`;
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
  const inlineWhen = inline && hourText !== '*';

  let when: string;
  if (dayText === '*')
    when =
      fields.weekdays.length === 7
        ? inlineWhen
          ? t(i18n)`every day`
          : t(i18n)`Every day`
        : weekdays(fields.weekdays, i18n);
  // Only days every month has: the 31st skips five months, the 29th one most years.
  else if (weekdayText === '*' && days.every((day) => day <= 28)) {
    const dates = joinWords(
      days.map(String),
      'and',
      i18n.locale === 'en' ? undefined : i18n.locale,
    );
    when =
      days.length > 1
        ? inlineWhen
          ? t(i18n)`on days ${dates} of each month`
          : t(i18n)`On days ${dates} of each month`
        : inlineWhen
          ? t(i18n)`on day ${days[0]} of each month`
          : t(i18n)`On day ${days[0]} of each month`;
  } else return fallback;

  const [minute = 0] = minutes;
  if (minutes.length === 1 && hourText !== '*' && hours.length <= 4)
    return t(
      i18n,
    )`${style === 'title' && fields.weekdays.length !== 7 && dayText === '*' ? t(i18n)`Every ${when}` : when} at ${joinWords(
      hours.map((hour) => `${hour}:${pad(minute)}`),
      'and',
      i18n.locale === 'en' ? undefined : i18n.locale,
    )}`;
  const step = /^\*\/(\d{1,2})$/.exec(minuteText)?.[1];
  const often =
    hourText !== '*'
      ? undefined
      : minutes.length === 1
        ? minute === 0
          ? inline
            ? t(i18n)`every hour`
            : t(i18n)`Every hour`
          : inline
            ? t(i18n)`every hour at :${pad(minute)}`
            : t(i18n)`Every hour at :${pad(minute)}`
        : // A step that does not divide the hour leaves an uneven gap, so it stays raw.
          step && 60 % Number(step) === 0
          ? inline
            ? t(i18n)`every ${step} minutes`
            : t(i18n)`Every ${step} minutes`
          : undefined;
  if (!often) return fallback;
  return dayText === '*' && fields.weekdays.length === 7 ? often : `${often}, ${when}`;
}

/** "1 run", "3 runs". */
const nounWords: Record<string, readonly [MessageDescriptor, MessageDescriptor]> = {
  run: [msg`run`, msg`runs`],
  day: [msg`day`, msg`days`],
  hour: [msg`hour`, msg`hours`],
  minute: [msg`minute`, msg`minutes`],
  second: [msg`second`, msg`seconds`],
  message: [msg`message`, msg({ message: 'messages', context: 'Message count noun' })],
  call: [msg`call`, msg`calls`],
  email: [msg`email`, msg({ message: 'emails', context: 'Email count noun' })],
  'message or call': [msg`message or call`, msg`messages or calls`],
  'WhatsApp message': [msg`WhatsApp message`, msg`WhatsApp messages`],
  'approved WhatsApp template': [msg`approved WhatsApp template`, msg`approved WhatsApp templates`],
  change: [msg`change`, msg`changes`],
  start: [msg`start`, msg`starts`],
  record: [msg`record`, msg`records`],
};
function nounLabel(noun: string, many: boolean, i18n = englishI18n()) {
  const words = nounWords[noun];
  return words ? i18n._(words[many ? 1 : 0]) : many ? `${noun}s` : noun;
}
export const count = (value: number, noun: string, i18n = englishI18n()) =>
  `${value.toLocaleString()} ${nounLabel(noun, value !== 1, i18n)}`;

/** The objects a plan names, by ID: the schema's view of each, and its field keys by name. */
export type JobObjects = ReadonlyMap<
  string,
  { view: ObjectView; names: ReadonlyMap<string, string> }
>;

/** Joins the capabilities' IDs and field keys to the schema's labels and options. */
export function jobObjects(
  capabilities:
    | {
        objects: readonly {
          id: string;
          name: string;
          event?: boolean;
          fields: readonly { key: string; name: string; type?: string }[];
        }[];
      }
    | undefined,
  schema: Pick<SchemaDescription, 'objects'>,
): JobObjects {
  const result = new Map<string, { view: ObjectView; names: Map<string, string> }>();
  for (const object of capabilities?.objects ?? []) {
    const view = schema.objects.find(({ nameSingular }) => nameSingular === object.name);
    if (view)
      result.set(object.id, {
        view,
        names: new Map(object.fields.map(({ key, name }) => [key, name])),
      });
  }
  return result;
}

const noun = (view: ObjectView | undefined, fallback = 'record') =>
  (view?.labelSingular ?? fallback).toLowerCase();

/** A filter keyed by field key, rekeyed by field name so the views' words can read it. */
function byName(filter: unknown, names: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(filter)) return filter.map((part) => byName(part, names));
  if (!filter || typeof filter !== 'object') return filter;
  return Object.fromEntries(
    Object.entries(filter).map(([key, value]) =>
      key === 'and' || key === 'or' || key === 'not'
        ? [key, byName(value, names)]
        : [names.get(key) ?? key, value],
    ),
  );
}

/** A record filter in plain words, such as "Status is Consulted". */
export function filterText(
  objects: JobObjects,
  objectTypeId: string,
  filter: JobRecordFilter | undefined,
  i18n = englishI18n(),
) {
  const object = objects.get(objectTypeId);
  if (!filter || !Object.keys(filter).length) return null;
  if (!object) return t(i18n)`a filter on fields this workspace no longer has`;
  const text = describeFilter(
    byName(filter, object.names) as Record<string, unknown>,
    object.view,
    undefined,
    i18n,
  );
  // The outer group needs no brackets on its own.
  return /^\([^()]*\)$/.test(text) ? text.slice(1, -1) : text;
}

const fieldOf = (objects: JobObjects, objectTypeId: string, key: string | undefined) => {
  const object = objects.get(objectTypeId);
  const name = key ? object?.names.get(key) : undefined;
  return object?.view.fields.find((field) => field.name === name);
};

function enteredText(
  objects: JobObjects,
  objectTypeId: string,
  key: string,
  value: string | number | boolean | null,
  i18n = englishI18n(),
) {
  const field = fieldOf(objects, objectTypeId, key);
  const label = field?.settings.options?.find((option) => option.value === value)?.label;
  const shown =
    value === null
      ? t(i18n)`empty`
      : typeof value === 'boolean'
        ? value
          ? t(i18n)`Yes`
          : t(i18n)`No`
        : String(value);
  return { field: field?.label ?? t(i18n)`a field`, value: label ?? shown };
}

const days = (n: number, i18n = englishI18n()) => count(n, 'day', i18n);

/** Who may get a second job, as the end of a sentence about a sweep. */
export function reenterText(reenter: JobReenter, who: string, i18n = englishI18n()) {
  if (reenter === 'never') return t(i18n)`never twice for the same ${who}`;
  if (reenter === 'always') return t(i18n)`again for the same ${who} once the last one ends`;
  return t(i18n)`never twice for the same ${who} within ${days(reenter.afterDays, i18n)}`;
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
export const withArticle = (text: string, i18n = englishI18n()) =>
  /^[aeiou]/i.test(text) ? t(i18n)`an ${text}` : t(i18n)`a ${text}`;

/** A cron as a title: "Every Sun–Thu at 9:00". */
export const scheduleTitle = (cron: string, i18n = englishI18n()) =>
  scheduleText(cron, i18n, 'title');

/**
 * What starts or wakes a job, as a short title and a plain sentence: "Every
 * Sun–Thu at 9:00", "Starts a job for each patient where Status is Consulted."
 */
export function startText(
  source: JobTriggerSource,
  objects: JobObjects,
  mode = 'start',
  keyMode?: 'occurrence' | 'record',
  i18n = englishI18n(),
): { title: string; text: string } {
  if (source.kind === 'inbound_call')
    return {
      title: t(i18n)`After an answered call`,
      text: t(i18n)`On this line, when the caller matches one record.`,
    };
  if (source.kind === 'schedule') {
    const title = scheduleTitle(source.cron, i18n);
    const sweep = source.records;
    if (!sweep) return { title, text: t(i18n)`Starts once each time.` };
    const matched = objects.get(sweep.objectTypeId)?.view;
    const focus = sweep.focusField
      ? fieldOf(objects, sweep.objectTypeId, sweep.focusField)
      : undefined;
    const target = focus?.settings.targetObject
      ? [...objects.values()].find(({ view }) => view.nameSingular === focus.settings.targetObject)
          ?.view
      : undefined;
    const who = sweep.focusField ? noun(target, focus?.label.toLowerCase()) : noun(matched);
    const filter = filterText(objects, sweep.objectTypeId, sweep.filter, i18n);
    const each = `${who}${sweep.focusField ? t(i18n)` with ${withArticle(noun(matched), i18n)}` : ''}${filter ? t(i18n)` where ${filter}` : ''}`;
    return {
      title,
      text: t(
        i18n,
      )`Starts for each ${each}. Up to ${sweep.maxStarts ?? JOB_SWEEP_DEFAULT_STARTS} at a time; ${reenterText(sweep.reenter, who, i18n)}.`,
    };
  }
  const object = objects.get(source.objectTypeId)?.view;
  if (source.kind === 'record_event') {
    const event = noun(object, 'event');
    const title = t(i18n)`A new ${event}`;
    if (!source.focus)
      return {
        title,
        text:
          mode === 'start'
            ? t(i18n)`It starts for each one.`
            : t(i18n)`It continues the work on that record.`,
      };
    const who = noun(objects.get(source.focus.objectTypeId)?.view);
    const filter = filterText(objects, source.focus.objectTypeId, source.focus.filter, i18n);
    return {
      title,
      text: t(
        i18n,
      )`When ${withArticle(who, i18n)}${filter ? t(i18n)` where ${filter}` : ''} has a new ${event}, it ${mode === 'start' ? t(i18n)`continues with them, or starts` : t(i18n)`continues with them`}.`,
    };
  }
  const what = noun(object);
  const filter = filterText(objects, source.objectTypeId, source.filter, i18n);
  const entered =
    source.fieldKey && source.enteredValue !== undefined
      ? enteredText(objects, source.objectTypeId, source.fieldKey, source.enteredValue, i18n)
      : undefined;
  const title = entered
    ? t(i18n)`${capital(what)} ${entered.field} becomes ${entered.value}`
    : source.operation === 'create'
      ? t(i18n)`A new ${what}`
      : t(i18n)`${capital(withArticle(what, i18n))} changes`;
  const does =
    mode !== 'start'
      ? t(i18n)`Continues the work on the ${what}`
      : keyMode === 'occurrence'
        ? t(i18n)`Starts again each time, even while the ${what} is in progress`
        : t(i18n)`Starts for the ${what}`;
  return { title, text: `${does}${filter ? t(i18n)`, if ${filter}` : ''}.` };
}

const _hours = (n: number, i18n = englishI18n()) =>
  n % 24 === 0 ? days(n / 24, i18n) : count(n, 'hour', i18n);

const errorWords: Record<string, MessageDescriptor> = {
  whatsapp_line_unavailable: msg`The WhatsApp sender is unavailable`,
  whatsapp_template_unavailable: msg`The WhatsApp template is unavailable or approval could not be confirmed`,
  whatsapp_recipient_changed: msg`The sender or recipient has changed`,
  whatsapp_no_number: msg`The record has no matching phone number`,
  whatsapp_number_ambiguous: msg`The record has more than one matching phone number`,
  whatsapp_invalid_variables: msg`The placeholder values do not match the template`,
  whatsapp_no_consent: msg`Not sent: WhatsApp consent is missing or was withdrawn`,
  whatsapp_booking_changed: msg`Not sent: the booking is no longer confirmed for this person`,
  send_gap: msg`Not sent: too soon after the last message`,
  stop_rule: msg`Not sent: the record matches the stop rule`,
  calls_busy: msg`Not called: too many calls right now, or the day’s minutes are used up`,
  call_too_soon: msg`Not called: this person is on a call, or did not answer within the last hour`,
  call_prompt_too_long: msg`Not called: shorten the opening, goal or voice instructions`,
  call_no_number: msg`Not called: the record has no such phone number`,
  call_number_ambiguous: msg`Not called: the record has several phone numbers`,
  call_agent_unavailable: msg`Not called: the calling agent is paused, unpublished or may not place calls`,
  channel_off: msg`Not sent: this channel is turned off`,
  call_number_unavailable: msg`Not called: the number to call from is no longer assigned`,
};

/** An action's failure in words. Unknown codes read as a plain failure. */
export function actionErrorText(code: string | null, i18n = englishI18n()) {
  if (!code) return null;
  return display(i18n, errorWords[code]) ?? t(i18n)`It failed`;
}

/** A question's own line, and what the agent wrote around it. */
export function questionParts(question: string): { ask: string; context: string | null } {
  const text = question.trim();
  const [first = '', ...rest] = text.split(/\n+/);
  if (rest.length) return { ask: first.trim(), context: rest.join('\n').trim() };
  // "Dana hasn’t answered. Should I call her?" asks with its last sentence.
  const last = /^(.+[.!])\s+([^.!?]+\?)$/s.exec(text);
  if (last?.[1] && last[2]) return { ask: last[2], context: last[1] };
  const lead = /^([^.!?]+\?)\s+(.+)$/s.exec(text);
  if (lead?.[1] && lead[2]) return { ask: lead[1], context: lead[2] };
  return { ask: text, context: null };
}

const dayKey = (at: Date, timeZone?: string) =>
  new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  }).format(at);

/** "today", "tomorrow", "yesterday" or "Dec 19" ("Dec 19, 2025" in another year). */
export function dayText(at: Date | string, now: Date, timeZone?: string, i18n = englishI18n()) {
  const when = new Date(at);
  const [a, b] = [dayKey(when, timeZone), dayKey(now, timeZone)].map((key) => {
    const [y = 0, m = 1, d = 1] = key.split('-').map(Number);
    return Date.UTC(y, m - 1, d) / 86_400_000;
  });
  const diff = (a ?? 0) - (b ?? 0);
  if (diff === 0) return t(i18n)`today`;
  if (diff === 1) return t(i18n)`tomorrow`;
  if (diff === -1) return t(i18n)`yesterday`;
  const sameYear = dayKey(when, timeZone).slice(0, 4) === dayKey(now, timeZone).slice(0, 4);
  return formatFor(i18n).date(when, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
    ...(timeZone ? { timeZone } : {}),
  });
}

/** "5:31 PM". */
export const timeText = (at: Date | string, timeZone?: string) =>
  new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  }).format(new Date(at));

/** "Today, 5:31 PM" or "Wed, Dec 16, 5:31 PM". */
export function whenText(
  at: Date | string,
  now: Date,
  timeZone?: string,
  i18n = englishI18n(),
  sentenceStart = true,
) {
  return `${weekdayText(at, now, timeZone, i18n, sentenceStart)}, ${timeText(at, timeZone)}`;
}

/** "Today", "Tomorrow", "Yesterday" or "Mon, Dec 21". */
export function weekdayText(
  at: Date | string,
  now: Date,
  timeZone?: string,
  i18n = englishI18n(),
  sentenceStart = true,
) {
  const day = dayText(at, now, timeZone, i18n);
  if (
    [0, 1, -1].some(
      (offset) =>
        dayKey(new Date(now.getTime() + offset * 86400000), timeZone) ===
        dayKey(new Date(at), timeZone),
    )
  )
    return sentenceStart ? capital(day) : day;
  const weekday = formatFor(i18n).date(new Date(at), {
    weekday: 'short',
    ...(timeZone ? { timeZone } : {}),
  });
  return `${weekday}, ${day}`;
}

/** A list in time order, in groups of one day each. */
export function byDay<T extends { at: string }>(
  items: readonly T[],
  now: Date,
  timeZone?: string,
  i18n = englishI18n(),
) {
  const days: { day: string; items: T[] }[] = [];
  for (const item of items) {
    const day = weekdayText(item.at, now, timeZone, i18n);
    const last = days.at(-1);
    if (last?.day === day) last.items.push(item);
    else days.push({ day, items: [item] });
  }
  return days;
}

/** A value as text that doesn't depend on the order its keys or grants came in. */
const canonical = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canonical).sort().join()}]`
    : value && typeof value === 'object'
      ? `{${Object.entries(value)
          .filter(([, entry]) => entry !== undefined)
          .map(([key, entry]) => `${key}:${canonical(entry)}`)
          .sort()
          .join()}}`
      : JSON.stringify(value ?? null);
const _same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

/** The stop rule as "The patient’s Status is Not proceeding". */
export function stopsWhenText(
  rules: JobPlanRules | null | undefined,
  objects: JobObjects,
  i18n = englishI18n(),
) {
  const stop = rules?.stopWhen;
  if (!stop) return null;
  const filter = filterText(objects, stop.objectTypeId, stop.filter, i18n);
  const who = noun(objects.get(stop.objectTypeId)?.view);
  if (!filter) return t(i18n)`For every ${who}.`;
  return /[()]/.test(filter)
    ? t(i18n)`The ${who} matches: ${filter}.`
    : t(i18n)`The ${who}’s ${filter}.`;
}
