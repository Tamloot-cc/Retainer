import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import { cronFields } from '@retainer/extension';
import {
  type AccessItem,
  type CustomerOutcome,
  JOB_SWEEP_DEFAULT_STARTS,
  type JobActionView,
  type JobCapabilities,
  type JobDetail,
  type JobError,
  type JobGrantCeiling,
  type JobLimits,
  type JobPlanRules,
  type JobPlanStats,
  type JobPlanVersion,
  type JobPowerChange,
  type JobPreviewReport,
  type JobRecordFilter,
  type JobReenter,
  type JobRunView,
  type JobTriggerSource,
  type JobView,
  type ObjectView,
  type SchemaDescription,
  type ToolRole,
} from '@retainer/shared';
import { joinWords } from '../../fields/common.js';
import { formatFor, isolate } from '../../locales/format.js';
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

/** "1 job", "3 jobs". */
const nounWords: Record<string, readonly [MessageDescriptor, MessageDescriptor]> = {
  job: [msg`job`, msg`jobs`],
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

/** What a send is called on this plan: an email when every send tool is Gmail, a call when it only calls. */
export function sendNoun(grant: Pick<JobGrantCeiling, 'tools' | 'calls' | 'messages'>) {
  const sends = grant.tools.filter(({ effectClass }) => effectClass === 'send');
  if (grant.calls) return sends.length || grant.messages ? 'message or call' : 'call';
  if (grant.messages) return sends.length ? 'message' : 'WhatsApp message';
  if (!sends.length) return null;
  return sends.every(({ role }) => role === 'email_send') ? 'email' : 'message';
}

/** The objects a plan names, by ID: the schema's view of each, and its field keys by name. */
export type JobObjects = ReadonlyMap<
  string,
  { view: ObjectView; names: ReadonlyMap<string, string> }
>;

/** Joins the capabilities' IDs and field keys to the schema's labels and options. */
export function jobObjects(
  capabilities: Pick<JobCapabilities, 'objects'> | undefined,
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

/** "1 task", "60 tasks": a count of an object's records, with the schema's plural. */
export function countOf(
  objects: JobObjects,
  objectTypeId: string | undefined,
  count: number,
  i18n = englishI18n(),
) {
  const view = objectTypeId ? objects.get(objectTypeId)?.view : undefined;
  const one = view ? noun(view) : t(i18n)`record`;
  const many = view ? view.labelPlural.toLowerCase() : t(i18n)`records`;
  return `${count} ${count === 1 ? one : many}`;
}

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
  if (reenter === 'always') return t(i18n)`again for the same ${who} once the last job ends`;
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
    if (!sweep) return { title, text: t(i18n)`Starts one job each time.` };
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
      )`Starts a job for each ${each}. Up to ${sweep.maxStarts ?? JOB_SWEEP_DEFAULT_STARTS} at a time; ${reenterText(sweep.reenter, who, i18n)}.`,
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
            ? t(i18n)`Each one starts a job.`
            : t(i18n)`It wakes the job of its record.`,
      };
    const who = noun(objects.get(source.focus.objectTypeId)?.view);
    const filter = filterText(objects, source.focus.objectTypeId, source.focus.filter, i18n);
    return {
      title,
      text: t(
        i18n,
      )`When ${withArticle(who, i18n)}${filter ? t(i18n)` where ${filter}` : ''} has a new ${event}, it ${mode === 'start' ? t(i18n)`joins their job or starts one` : t(i18n)`wakes their job`}.`,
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
      ? t(i18n)`Wakes the ${what}’s job`
      : keyMode === 'occurrence'
        ? t(i18n)`Starts a new job each time, even while the ${what} has one`
        : t(i18n)`Starts a job for the ${what}`;
  return { title, text: `${does}${filter ? t(i18n)`, if ${filter}` : ''}.` };
}

/** The same in one line: "Every Sun–Thu at 9:00 · Starts a job for each patient …". */
export function triggerText(...args: Parameters<typeof startText>) {
  const { title, text } = startText(...args);
  return `${title} · ${text}`;
}

const hours = (n: number, i18n = englishI18n()) =>
  n % 24 === 0 ? days(n / 24, i18n) : count(n, 'hour', i18n);

const startWords: Record<string, MessageDescriptor> = {
  manual_start: msg`started by a person`,
  manual_schedule: msg`started by Run now`,
  record_change: msg`started when the record changed`,
  record_event: msg`started by a new message or event`,
};

const wokeWords = {
  reply: msg`a reply arrived`,
  event: msg`a new message or event`,
  timer: msg`its next look came due`,
  answer: msg`a person answered its question`,
  note: msg`a person sent a note`,
  action_retry: msg`a person authorized a retry`,
  whatsapp_failure: msg`a WhatsApp message failed to deliver`,
  expiry: msg`it reached its time limit`,
  call: msg`a phone call ended`,
} as const;

/** What woke a run, in words. */
export function wokeText(
  woke: JobRunView['woke'],
  { sweep = false }: { sweep?: boolean } = {},
  i18n = englishI18n(),
): string {
  // A failed run hands its deliveries back for the next one, so it keeps none.
  if (!woke.length) return '';
  const text = joinWords(
    woke.map(({ kind, source }) => {
      if (kind !== 'start') return i18n._(wokeWords[kind]);
      if (source === 'schedule')
        return sweep ? t(i18n)`started because the record matched` : t(i18n)`started on schedule`;
      return (source && display(i18n, startWords[source])) || t(i18n)`started`;
    }),
    'and',
    i18n.locale === 'en' ? undefined : i18n.locale,
  );
  return capital(text);
}

const blockedWords: Record<string, MessageDescriptor> = {
  line_detached: msg`The phone line was removed. Review the current line and enable follow-up again.`,
  voice_changed: msg`The published voice changed. Review follow-up for its current version.`,
  plan_changed: msg`The automation changed. Review and enable its follow-up rule again.`,
  schema_changed: msg`The call or contact type changed. Review and enable a corrected rule.`,

  invalid_filter: msg`Its filter no longer fits this workspace’s fields, so it starts nothing. Ask the agent to fix the automation.`,
  cursor_expired: msg`It fell too far behind new messages and events, so it stopped listening. Ask the agent to set it up again.`,
};

/** Why a trigger is blocked, in words. */
export const blockedText = (code: string | undefined, i18n = englishI18n()) =>
  (code && display(i18n, blockedWords[code])) ||
  t(i18n)`It is blocked and starts nothing. Ask the agent to fix the automation.`;

/** The note on a job's last run when a limit ended it. */
export const lastRunText = (reason: 'time_limit' | 'run_limit' | null, i18n = englishI18n()) =>
  reason
    ? reason === 'time_limit'
      ? t(i18n)` It was the last run: the job reached its time limit.`
      : t(i18n)` It was the last run: the job reached its run limit.`
    : '';

const errorWords: Record<string, MessageDescriptor> = {
  whatsapp_line_unavailable: msg`The WhatsApp sender is unavailable`,
  whatsapp_template_unavailable: msg`The WhatsApp template is unavailable or approval could not be confirmed`,
  whatsapp_recipient_changed: msg`The sender or recipient has changed`,
  whatsapp_no_number: msg`The record has no matching phone number`,
  whatsapp_number_ambiguous: msg`The record has more than one matching phone number`,
  whatsapp_invalid_variables: msg`The placeholder values do not match the template`,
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

const callWords: Record<CustomerOutcome, MessageDescriptor> = {
  answered: msg`Answered`,
  abandoned: msg`Picked up, said nothing`,
  no_answer: msg`No answer`,
  busy: msg`Busy`,
  voicemail: msg`A mailbox answered`,
  canceled: msg`Stopped before anyone answered`,
  missed: msg`Missed`,
  failed: msg`The call failed`,
};

/** How a job's phone call went. Null before Retainer knows a phone rang. */
export function callText(
  { status, call }: Pick<JobActionView, 'status' | 'call'>,
  i18n = englishI18n(),
) {
  if (!call || status === 'failed') return null;
  if (call.outcome) return i18n._(callWords[call.outcome]);
  return status === 'done' ? t(i18n)`On the call` : null;
}

const operationWords: Record<string, MessageDescriptor> = {
  'calls.place': msg`Call a person`,
  'whatsapp.send': msg`Send a WhatsApp template`,
  'pages.link': msg`Make a page link`,
  'records.patch': msg`Update a record`,
  'records.upsert': msg`Save a record`,
  'records.remember': msg`Remember a fact`,
};
const toolWords: Record<ToolRole, MessageDescriptor> = {
  email_send: msg`Send an email`,
  calendar_book: msg`Book a calendar entry`,
  calendar_move: msg`Move a calendar entry`,
  calendar_cancel: msg`Cancel a calendar entry`,
};
type ToolWord = {
  operation: string;
  label: string;
  role?: ToolRole | null;
  registrationId?: string;
};

export function actionText(
  action: Pick<JobActionView, 'operation' | 'effectClass' | 'tool'>,
  tools: readonly ToolWord[] = [],
  i18n = englishI18n(),
) {
  const tool = tools.find(
    ({ operation, registrationId }) =>
      operation === action.operation &&
      (!action.tool || registrationId === action.tool.registrationId),
  );
  const role = action.tool ? action.tool.role : tool?.role;
  if (role) return i18n._(toolWords[role]);
  const known = !action.tool && display(i18n, operationWords[action.operation]);
  if (known) return known;
  if (tool) return tool.label;
  return action.effectClass === 'send'
    ? t(i18n)`Send a message`
    : action.effectClass === 'write'
      ? t(i18n)`Make a change`
      : t(i18n)`Ask the model`;
}

const pastWords: Record<string, MessageDescriptor> = {
  'calls.place': msg`Placed a call`,
  'whatsapp.send': msg`Sent a WhatsApp message`,
  'pages.link': msg`Made a page link`,
  'records.patch': msg`Updated a record`,
  'records.upsert': msg`Saved a record`,
  'records.remember': msg`Saved a fact`,
};

function appointmentTime(at: string | null, timeZone: string | undefined, i18n: I18n) {
  if (!timeZone || !at || !Number.isFinite(Date.parse(at))) return null;
  const date = new Date(at);
  const weekday = formatFor(i18n).date(date, { weekday: 'short', timeZone });
  return `${weekday} ${formatFor(i18n).time(date, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone })}`;
}

const toolPastWords: Record<ToolRole, MessageDescriptor> = {
  email_send: msg`Sent an email`,
  calendar_book: msg`Booked a calendar entry`,
  // Without its details, an update may have left the time alone.
  calendar_move: msg`Updated a calendar entry`,
  calendar_cancel: msg`Cancelled a calendar entry`,
};

function actionDetailText(
  { detail, tool }: Pick<JobActionView, 'detail' | 'tool'>,
  timeZone?: string,
  i18n = englishI18n(),
) {
  if (!detail) return tool?.role ? i18n._(toolPastWords[tool.role]) : undefined;
  switch (detail.kind) {
    case 'calendar_book': {
      const start = appointmentTime(detail.start, timeZone, i18n);
      return start ? t(i18n)`Booked ${start}` : i18n._(toolPastWords.calendar_book);
    }
    case 'calendar_move': {
      if (!detail.to || (detail.from && Date.parse(detail.from) === Date.parse(detail.to)))
        return i18n._(toolPastWords.calendar_move);
      const from = appointmentTime(detail.from, timeZone, i18n);
      const to = appointmentTime(detail.to, timeZone, i18n);
      return to
        ? from
          ? t(i18n)`Moved ${from} to ${to}`
          : t(i18n)`Moved to ${to}`
        : t(i18n)`Moved a calendar entry`;
    }
    case 'calendar_cancel': {
      const start = appointmentTime(detail.start, timeZone, i18n);
      return start ? t(i18n)`Cancelled ${start}` : i18n._(toolPastWords.calendar_cancel);
    }
    case 'email_send':
      return detail.to.length
        ? t(i18n)`Emailed ${detail.to.join(', ')}${detail.subject ? ` · ${detail.subject}` : ''}`
        : i18n._(toolPastWords.email_send);
    case 'whatsapp':
      return detail.to
        ? t(
            i18n,
          )`Sent a WhatsApp message to ${detail.to}${detail.template ? ` · ${detail.template}` : ''}`
        : t(i18n)`Sent a WhatsApp message`;
    case 'call':
      return detail.to ? t(i18n)`Called ${detail.to}` : t(i18n)`Placed a call`;
  }
}

/**
 * What a run did, one bullet per kind of action and how it went. Reading and
 * asking the model change nothing, so only the tool steps show them.
 */
export function didText(
  actions: readonly Pick<
    JobActionView,
    'operation' | 'effectClass' | 'status' | 'call' | 'whatsapp' | 'errorCode' | 'tool' | 'detail'
  >[],
  tools: readonly ToolWord[] = [],
  timeZone?: string,
  i18n = englishI18n(),
): string[] {
  const counts = new Map<string, number>();
  for (const action of actions) {
    if (action.effectClass === 'read') continue;
    const what = actionText(action, tools, i18n);
    const step = what.charAt(0).toLowerCase() + what.slice(1);
    const after =
      callText(action, i18n) ??
      (action.whatsapp?.status === 'failed' ? t(i18n)`It wasn’t delivered` : null);
    const text =
      action.status === 'failed'
        ? action.errorCode === 'send_gap'
          ? t(i18n)`Didn’t ${step}: too soon after the last message`
          : action.errorCode === 'stop_rule'
            ? t(i18n)`Didn’t ${step}: the record matches the stop rule`
            : t(i18n)`Didn’t ${step}`
        : action.status === 'unknown'
          ? t(i18n)`May have tried to ${step}; it isn’t known whether it went through`
          : action.status === 'pending'
            ? t(i18n)`Started to ${step}`
            : `${actionDetailText(action, timeZone, i18n) ?? (!action.tool ? display(i18n, pastWords[action.operation]) : undefined) ?? t(i18n)`Done: ${what}`}${after ? ` · ${after}` : ''}`;
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  return [...counts].map(([text, n]) => (n > 1 ? t(i18n)`${text} (${n} times)` : text));
}

/** "Used 2 of 40 runs and 2 of 10 messages. Ends by Jan 30 at the latest." */
export function usageText(
  job: Pick<JobDetail, 'runsUsed' | 'sendCount' | 'limits' | 'calls' | 'endedAt' | 'expiresAt'>,
  now: Date,
  timeZone?: string,
  i18n = englishI18n(),
) {
  const sends = job.limits.maxSends
    ? t(
        i18n,
      )` and ${job.sendCount} of ${job.limits.maxSends} ${job.calls ? nounLabel('message or call', true, i18n) : nounLabel('message', true, i18n)}`
    : '';
  const ends = job.endedAt
    ? ''
    : t(i18n)` Ends by ${dayText(job.expiresAt, now, timeZone, i18n)} at the latest.`;
  return t(i18n)`Used ${job.runsUsed} of ${job.limits.maxRuns} runs${sends}.${ends}`;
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

const reasonWords: Record<string, MessageDescriptor> = {
  stop_rule: msg`Its record matches the automation’s stop rule.`,
  person_stopped: msg`Stopped on request.`,
  discarded_by_admin: msg`An admin discarded its held work.`,
  focus_deleted: msg`Its record was deleted.`,
  focus_merged_into_active_job: msg`Its record was merged into one that already had a job.`,
  paused_plan_closed: msg`The automation was closed while paused.`,
  time_limit: msg`It reached its time limit.`,
  run_limit: msg`It reached its run limit.`,
  final_window_expired: msg`Its last run did not finish in time.`,
  job_authority_lost: msg`It lost access to an account or record it needs.`,
  job_version_refused: msg`Its automation was changed, and the person it works for hasn’t approved the change.`,
  invalid_job_artifact: msg`The automation needs a new approved version.`,
};

/** Why a job stopped or expired, in words. The server stores a code. */
export function stateReasonText(
  { stateReason }: Pick<JobView, 'stateReason'>,
  i18n = englishI18n(),
) {
  return stateReason ? (display(i18n, reasonWords[stateReason]) ?? null) : null;
}

/** A live job's error as a short label. */
export const jobErrorLabel = ({ code }: Pick<JobError, 'code'>, i18n = englishI18n()) =>
  code === 'job_authority_lost'
    ? t(i18n)`Lost access`
    : code === 'job_version_refused'
      ? t(i18n)`Change not approved`
      : t(i18n)`Last run failed`;

/** What went wrong with a live job, since when, and when it tries again by itself. */
export function jobErrorText(
  error: JobError,
  running: boolean,
  now: Date,
  timeZone?: string,
  i18n = englishI18n(),
) {
  const since = whenText(error.since, now, timeZone, i18n, false);
  if (error.code === 'job_authority_lost')
    return t(
      i18n,
    )`It lost access to an account or record it needs, since ${since}. It continues once access is back.`;
  if (error.code === 'job_version_refused')
    return t(
      i18n,
    )`Its automation was changed, and the person it works for hasn’t approved the change. It continues once they publish a version.`;
  const failed =
    error.failedRuns > 1
      ? t(i18n)`Its last ${error.failedRuns} runs failed, since ${since}.`
      : t(i18n)`Its last run failed ${since}.`;
  const cause = display(i18n, reasonWords[error.code]);
  // A try that is already due waits for its turn, so it has no time to give.
  const next = running
    ? t(i18n)`It is trying again now.`
    : error.nextTryAt && new Date(error.nextTryAt) > now
      ? t(i18n)`It tries again ${whenText(error.nextTryAt, now, timeZone, i18n, false)}.`
      : null;
  return [failed, cause, next].filter(Boolean).join(' ');
}

// ---------------------------------------------------------------------------
// The one-automation page: every sentence below is made from plan data alone.

/** "messages", "messages or calls": a send noun in the plural. */
export const plural = (noun: string, i18n = englishI18n()) => nounLabel(noun, true, i18n);

/** The words for the records a plan's jobs are about: "patient", "patients", "Patients". */
export type FocusWords = { one: string; many: string; title: string };

/**
 * The object each of a plan's jobs is about: its record action's, else the
 * focus its triggers name, else its stop rule's. Undefined when nothing says.
 */
export function planFocus(
  version: Pick<JobPlanVersion, 'recordAction' | 'rules'> | undefined,
  triggers: readonly { source: JobTriggerSource }[],
  objects: JobObjects,
): string | undefined {
  if (version?.recordAction) return version.recordAction.objectTypeId;
  for (const { source } of triggers) {
    if (source.kind === 'record_event' && source.focus) return source.focus.objectTypeId;
    if (source.kind === 'record_change') return source.objectTypeId;
    if (source.kind === 'schedule' && source.records) {
      const { objectTypeId, focusField } = source.records;
      if (!focusField) return objectTypeId;
      const target = fieldOf(objects, objectTypeId, focusField)?.settings.targetObject;
      const found = [...objects.entries()].find(([, { view }]) => view.nameSingular === target);
      if (found) return found[0];
    }
  }
  return version?.rules?.stopWhen?.objectTypeId;
}

/** The plan's focus object in words, falling back to "record". */
export function focusWords(
  objects: JobObjects,
  objectTypeId: string | undefined,
  i18n = englishI18n(),
): FocusWords {
  const view = objectTypeId ? objects.get(objectTypeId)?.view : undefined;
  const title = view?.labelPlural ?? t(i18n)`Records`;
  return { one: view ? noun(view) : t(i18n)`record`, many: title.toLowerCase(), title };
}

/** "1 patient", "4 patients". */
export const countFocus = (words: FocusWords, value: number) =>
  `${value} ${value === 1 ? words.one : words.many}`;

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

const timeText = (at: Date | string, timeZone?: string) =>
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

const actsWords = (
  grant: Pick<JobGrantCeiling, 'tools' | 'calls' | 'messages'>,
  i18n = englishI18n(),
) => {
  const send = sendNoun(grant);
  if (!send) return null;
  if (send === 'email') return t(i18n)`emails`;
  if (send === 'call') return t(i18n)`phones`;
  return send === 'message or call' ? t(i18n)`messages and phones` : t(i18n)`messages`;
};

/** "It starts Sun–Thu at 9:00 and emails patients from Maya Chen’s account." */
export function turnOnText(
  {
    starts,
    grant,
    focus,
    member,
  }: {
    starts: readonly { source: JobTriggerSource }[];
    grant: Pick<JobGrantCeiling, 'tools' | 'calls' | 'messages'>;
    focus: FocusWords;
    /** Whose account it uses; null when it uses none. */
    member: string | null;
  },
  i18n = englishI18n(),
) {
  const [first] = starts;
  const begins = !first
    ? t(i18n)`It starts by hand`
    : first.source.kind === 'schedule'
      ? t(i18n)`It starts ${scheduleText(first.source.cron, i18n, 'inline')}`
      : first.source.kind === 'inbound_call'
        ? t(i18n)`It starts after each answered call`
        : first.source.kind === 'record_event'
          ? t(i18n)`It starts on a new event`
          : t(
              i18n,
            )`It starts when a record ${first.source.operation === 'create' ? t(i18n)`is created` : t(i18n)`changes`}`;
  const acts = actsWords(grant, i18n);
  if (acts) {
    return member
      ? t(i18n)`${begins} and ${acts} ${focus.many} from ${member}’s account.`
      : t(i18n)`${begins} and ${acts} ${focus.many}.`;
  }
  return member ? t(i18n)`${begins} and acts for ${member}.` : t(i18n)`${begins}.`;
}

/** "Up to 10 emails over 45 days." */
export const shortLimitsText = (limits: JobLimits, noun: string | null, i18n = englishI18n()) =>
  noun && limits.maxSends
    ? t(i18n)`Up to ${count(limits.maxSends, noun, i18n)} over ${days(limits.maxDays, i18n)}.`
    : t(i18n)`Up to ${count(limits.maxRuns, 'run', i18n)} over ${days(limits.maxDays, i18n)}.`;

const powerWords = {
  records: msg`Reads or changes more kinds of records`,
  tools: msg`Uses new tools`,
  model: msg`Uses an AI model`,
  calendar: msg`Reads calendars`,
  calls: msg`Phones people in a new way`,
  whatsapp: msg`Sends WhatsApp messages from a new number or with new text`,
  pages: msg`Makes links to more pages`,
  acting_member: msg`Acts for a different person or account`,
  fence: msg`Changes who it may contact`,
  record_action: msg`Can be started from a different kind of record`,
  action_kinds: msg`Takes new kinds of action`,
  input: msg`Asks for different details at the start`,
  stop_rule: msg`Changes when it stops early`,
  send_gap: msg`Sends messages more often`,
  consent_again: msg`Needs its account allowed again`,
  start_rule: msg`Starts for more records or more often`,
};

/** A new power an edit asks for, in the words a person would use. */
export function powerText(change: JobPowerChange, i18n = englishI18n()) {
  if (change.code === 'limit') {
    const unit = {
      maxRuns: msg`runs`,
      maxDays: msg`days`,
      maxSends: msg`sends`,
      runSeconds: msg`seconds per run`,
    }[change.key];
    return t(i18n)`Raises the limit from ${change.before} to ${change.after} ${i18n._(unit)}`;
  }
  return i18n._(powerWords[change.code]);
}

/** What a dry run's report says happened. It holds the steps, not the words of a message. */
export function dryRunText(
  report: Pick<JobPreviewReport, 'status' | 'evidence' | 'problems'>,
  tools: readonly ToolWord[] = [],
  i18n = englishI18n(),
) {
  if (report.status === 'queued' || report.status === 'running') return t(i18n)`Trying it now…`;
  if (report.status === 'failed')
    return t(
      i18n,
    )`It didn’t work: ${t(i18n)`Ask the agent to review the dry run and correct the draft.`}`;
  const steps = [
    ...new Set(
      (report.evidence?.operations ?? [])
        .filter(({ disposition }) => disposition !== 'sample_read')
        .map(({ operation }) => {
          const tool = tools.find((tool) => tool.operation === operation);
          const label = tool?.role
            ? i18n._(toolWords[tool.role])
            : (display(i18n, operationWords[operation]) ?? tool?.label);
          return label
            ? label.charAt(0).toLowerCase() + label.slice(1)
            : t(i18n)`use a connected tool`;
        }),
    ),
  ];
  const ending = report.evidence?.ending;
  const then =
    ending === 'finish'
      ? t(i18n)` Then it would finish.`
      : ending === 'ask'
        ? t(i18n)` Then it would ask you a question.`
        : ending === 'wait'
          ? t(i18n)` Then it would wait.`
          : '';
  return t(
    i18n,
  )`${steps.length ? t(i18n)`Would ${joinWords(steps, 'and', i18n.locale === 'en' ? undefined : i18n.locale)}.` : t(i18n)`Ran without sending or changing anything.`}${then} Nothing was sent.`;
}

/**
 * The plan page's facts line, after its status badge. An active plan says
 * when it last sent and how much in 30 days; a paused one says what is held.
 */
export function planFacts(
  {
    status,
    stats,
    noun,
    focus,
    now,
    timeZone,
  }: {
    status: 'draft' | 'active' | 'paused' | 'archived';
    stats: Pick<JobPlanStats, 'live' | 'sendsLast30Days' | 'lastSendAt'> | undefined;
    noun: string | null;
    focus: FocusWords;
    now: Date;
    timeZone?: string;
  },
  i18n = englishI18n(),
): string[] {
  if (!stats || status === 'draft') return [];
  const live = Object.values(stats.live).reduce((sum, value) => sum + value, 0);
  if (status === 'paused')
    return [
      noun ? t(i18n)`No ${plural(noun, i18n)} go out` : t(i18n)`Nothing runs`,
      ...(live ? [t(i18n)`${countFocus(focus, live)} on hold`] : []),
    ];
  if (status === 'archived')
    return live ? [t(i18n)`${countFocus(focus, live)} still in progress`] : [];
  if (!noun)
    return [
      live
        ? t(i18n)`${countFocus(focus, live)} in progress`
        : t(i18n)`No ${focus.many} in progress`,
    ];
  const facts: string[] = [];
  if (stats.lastSendAt) {
    const day = dayText(stats.lastSendAt, now, timeZone, i18n);
    facts.push(
      dayKey(new Date(stats.lastSendAt), timeZone) === dayKey(now, timeZone) ||
        dayKey(new Date(stats.lastSendAt), timeZone) ===
          dayKey(new Date(now.getTime() - 86400000), timeZone)
        ? t(
            i18n,
          )`Last ${nounLabel(noun, false, i18n)} ${day} at ${timeText(stats.lastSendAt, timeZone)}`
        : t(i18n)`Last ${nounLabel(noun, false, i18n)} ${day}`,
    );
  }
  facts.push(
    stats.sendsLast30Days
      ? t(i18n)`${count(stats.sendsLast30Days, noun, i18n)} in the last 30 days`
      : t(i18n)`No ${plural(noun, i18n)} in the last 30 days`,
  );
  return facts;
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
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
// The account bindings behind a member carry digests that change with every draft.
const powers = ({ triggerMember, ...grant }: JobGrantCeiling) => ({
  ...grant,
  member: triggerMember?.userId,
});

/**
 * What a draft version changes from the active one, in at most two sentences,
 * then how many live jobs it applies to: "Waits 4 days between messages
 * instead of 3 days. Applies to 4 patients in progress."
 */
export function versionChangeText(
  active: JobPlanVersion,
  draft: JobPlanVersion,
  {
    noun,
    focus,
    live,
    startRules = false,
  }: {
    noun: string | null;
    focus: FocusWords;
    live: number;
    /** Its start rules change too, which the caller says. */
    startRules?: boolean;
  },
  i18n = englishI18n(),
): string {
  const what = plural(noun ?? 'message', i18n);
  const changes: string[] = [];
  const [oldGap, newGap] = [active.rules?.sendGapHours, draft.rules?.sendGapHours];
  if (oldGap !== newGap)
    changes.push(
      !newGap
        ? t(i18n)`No longer waits between ${what}.`
        : !oldGap
          ? t(i18n)`Waits at least ${hours(newGap, i18n)} between ${what}.`
          : t(
              i18n,
            )`Waits ${hours(newGap, i18n)} between ${what} instead of ${hours(oldGap, i18n)}.`,
    );
  const limit = (key: 'maxSends' | 'maxRuns' | 'maxDays', word: string) => {
    const [before, after] = [active.limits[key], draft.limits[key]];
    if (before !== after)
      changes.push(
        t(i18n)`Allows up to ${count(after, word, i18n)} per ${focus.one} instead of ${before}.`,
      );
  };
  if (noun) limit('maxSends', noun);
  limit('maxRuns', 'run');
  limit('maxDays', 'day');
  if (!same(active.rules?.stopWhen, draft.rules?.stopWhen))
    changes.push(t(i18n)`Changes when it stops early.`);
  if (active.completionCriteria !== draft.completionCriteria)
    changes.push(t(i18n)`Changes when it is done.`);
  if (active.goal !== draft.goal) changes.push(t(i18n)`Changes its goal.`);
  if (!same(powers(active.grantCeiling), powers(draft.grantCeiling)))
    changes.push(t(i18n)`Changes what it can do.`);
  if (!same(active.inputSchema, draft.inputSchema))
    changes.push(t(i18n)`Changes what it asks for each ${focus.one}.`);
  if (active.name !== draft.name) changes.push(t(i18n)`Renames it “${draft.name}”.`);
  const shown = changes.slice(0, 2);
  const more = changes.length - 2;
  if (more > 0)
    shown.push(more === 1 ? t(i18n)`And 1 more change.` : t(i18n)`And ${more} more changes.`);
  if (!shown.length) {
    if (active.source && draft.source && active.source !== draft.source)
      shown.push(t(i18n)`Changes its steps, which the plan code shows.`);
    else if (active.description !== draft.description)
      shown.push(t(i18n)`Changes its description.`);
    else if (!startRules) shown.push(t(i18n)`Changes its settings.`);
  }
  if (live)
    shown.push(
      live === 1
        ? t(i18n)`Applies to the ${countFocus(focus, live)} in progress at its next look.`
        : t(i18n)`Applies to the ${countFocus(focus, live)} in progress at their next look.`,
    );
  return shown.join(' ');
}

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

/** The gap between a plan's own messages, as a sentence. */
export const paceText = (
  rules: JobPlanRules | null | undefined,
  noun: string | null,
  i18n = englishI18n(),
) =>
  rules?.sendGapHours
    ? t(
        i18n,
      )`At least ${hours(rules.sendGapHours, i18n)} between its own ${plural(noun ?? 'message', i18n)}. Answers to a reply go out at once.`
    : null;

/** What a plan asks for each job, from its input schema's property descriptions or names. */
export function inputQuestions(inputSchema: unknown): string[] {
  const properties =
    inputSchema && typeof inputSchema === 'object' && 'properties' in inputSchema
      ? (inputSchema as { properties?: Record<string, unknown> }).properties
      : undefined;
  if (!properties || typeof properties !== 'object') return [];
  return Object.entries(properties).map(([key, value]) => {
    const property = (value ?? {}) as { description?: unknown; title?: unknown };
    const text =
      typeof property.description === 'string' && property.description.trim()
        ? property.description.trim()
        : typeof property.title === 'string' && property.title.trim()
          ? property.title.trim()
          : key
              .replace(/([a-z])([A-Z])/g, '$1 $2')
              .replace(/[_-]+/g, ' ')
              .toLowerCase();
    return text.charAt(0).toUpperCase() + text.slice(1);
  });
}

const isCalendarRole = (role: ToolRole | null) =>
  role === 'calendar_book' || role === 'calendar_move' || role === 'calendar_cancel';

/** How a plan reaches people: one line per way, from its grant. */
export function messageLines(
  grant: Pick<JobGrantCeiling, 'tools' | 'calls' | 'messages' | 'fence'>,
  tools: readonly {
    operation: string;
    label: string;
    registrationId?: string;
    account?: { provider: string } | null;
  }[] = [],
  focus?: FocusWords,
  access: readonly AccessItem[] = [],
  i18n = englishI18n(),
): string[] {
  const only = focus && grant.fence ? fenceWords(grant, focus, i18n) : null;
  const contacts = grant.fence?.outsideContacts;
  const lines = grant.tools
    .filter(({ effectClass, role }) => effectClass === 'send' && !isCalendarRole(role))
    .map(({ operation, role, registrationId }) => {
      if (role === 'email_send') {
        if (!only) return t(i18n)`Sends email from Gmail`;
        return contacts?.length ? t(i18n)`Emails ${only}` : t(i18n)`Emails only ${only}`;
      }
      const label = tools.find(
        (tool) => tool.operation === operation && tool.registrationId === registrationId,
      )?.label;
      return label ? capital(label) : operation;
    });
  for (const contact of contacts ?? []) {
    const name = isolate(contact.name);
    const email = isolate(contact.email);
    lines.push(t(i18n)`Approved for email only: ${name} (${email})`);
  }
  if (grant.messages) {
    const sender = access.find((item) => item.kind === 'whatsapp_sender');
    const limit = only ? t(i18n)`, only to ${only}` : '';
    if (sender?.number)
      lines.push(
        t(
          i18n,
        )`Sends WhatsApp messages from ${sender.number}${sender.agentName ? ` (${sender.agentName})` : ''}${limit}`,
      );
    else
      lines.push(
        t(
          i18n,
        )`Sends ${count(grant.messages.templates.length, 'approved WhatsApp template', i18n)}${limit}`,
      );
    for (const template of access.filter((item) => item.kind === 'whatsapp_template')) {
      if (!template.name) {
        lines.push(t(i18n)`Unavailable WhatsApp template`);
        continue;
      }
      lines.push(
        [
          `${template.name} (${template.language})`,
          template.header,
          template.body,
          template.footer,
          template.variables.length
            ? t(i18n)`Placeholders: ${template.variables.map((key) => `{{${key}}}`).join(', ')}`
            : '',
          ...template.buttons.map((button) =>
            button.type === 'url'
              ? `${button.text} → ${button.url}`
              : button.type === 'phone'
                ? `${button.text} → ${button.phone}`
                : t(i18n)`Quick reply: ${button.text}`,
          ),
        ]
          .filter(Boolean)
          .join('\n'),
      );
    }
  }
  if (grant.calls) {
    const call = access.find((item) => item.kind === 'call');
    lines.push(
      call
        ? t(
            i18n,
          )`Phones people as ${call.agentName ?? t(i18n)`a removed agent`}, from ${call.number ?? t(i18n)`a removed number`}`
        : t(i18n)`Phones people`,
    );
  }
  return [...new Set(lines)];
}

/** The pages a plan may make links to, one line each. */
const pageLines = (access: readonly AccessItem[] = [], i18n: I18n) =>
  access.flatMap((item) => {
    if (item.kind !== 'page') return [];
    const title = item.title && isolate(item.title);
    return [
      title ? t(i18n)`Makes links to the page ${title}` : t(i18n)`Makes links to a removed page`,
    ];
  });

/** What a plan may do in a calendar, or null when it has no calendar access. */
export function calendarText(
  grant: Pick<JobGrantCeiling, 'tools' | 'calendar'>,
  member: string | undefined,
  i18n = englishI18n(),
) {
  const roles = grant.tools.map(({ role }) => role);
  const verbs = [
    ...(roles.includes('calendar_book') ? [t(i18n)`books`] : []),
    ...(roles.includes('calendar_move') ? [t(i18n)`moves`] : []),
    ...(roles.includes('calendar_cancel') ? [t(i18n)`cancels`] : []),
  ];
  const whose = member ? t(i18n)`${member}’s calendar` : t(i18n)`the calendar`;
  if (verbs.length)
    return t(
      i18n,
    )`${capital(joinWords(verbs, 'and', i18n.locale === 'en' ? undefined : i18n.locale))} appointments in ${whose}`;
  if (grant.calendar) return t(i18n)`Checks free and busy times in ${whose}`;
  return null;
}

const listWords = (words: string[], i18n = englishI18n()) =>
  joinWords([...new Set(words)], 'and', i18n.locale === 'en' ? undefined : i18n.locale);

const fenceWords = (
  grant: Pick<JobGrantCeiling, 'fence'>,
  focus: FocusWords,
  i18n = englishI18n(),
) =>
  !grant.fence
    ? null
    : t(
        i18n,
      )`the ${focus.one} and their ${grant.fence.family.length ? t(i18n)`family` : t(i18n)`own records`}`;

/**
 * What a plan may do with records, in plain sentences: "Reads patients and
 * searches tasks. Updates patients and saves facts about them. Only the
 * patient and their family."
 */
export function recordsText(
  grant: Pick<JobGrantCeiling, 'records' | 'fence'>,
  objects: JobObjects,
  focus: FocusWords,
  i18n = englishI18n(),
) {
  const many = (id: string) => objects.get(id)?.view.labelPlural.toLowerCase() ?? t(i18n)`records`;
  const of = (...operations: string[]) => [
    ...new Set(
      grant.records
        .filter(({ operation }) => operations.includes(operation))
        .map(({ objectTypeId }) => many(objectTypeId)),
    ),
  ];
  const reads = of('records.get');
  const searches = of('records.query').filter((name) => !reads.includes(name));
  const updates = of('records.patch', 'records.upsert');
  const facts = of('records.remember');
  const sameFacts = facts.length > 0 && facts.join() === updates.join();
  const sentences: string[] = [];
  const looks = [
    ...(reads.length ? [t(i18n)`reads ${listWords(reads, i18n)}`] : []),
    ...(searches.length ? [t(i18n)`searches ${listWords(searches, i18n)}`] : []),
  ];
  if (looks.length)
    sentences.push(
      `${capital(joinWords(looks, 'and', i18n.locale === 'en' ? undefined : i18n.locale))}.`,
    );
  if (updates.length)
    sentences.push(
      t(
        i18n,
      )`Updates ${listWords(updates, i18n)}${sameFacts ? t(i18n)` and saves facts about them` : ''}.`,
    );
  if (facts.length && !sameFacts)
    sentences.push(t(i18n)`Saves facts about ${listWords(facts, i18n)}.`);
  const fence = fenceWords(grant, focus, i18n);
  if (fence) sentences.push(t(i18n)`Only ${fence}.`);
  return sentences.join(' ') || t(i18n)`Uses no records.`;
}

/** A plan's limits for each job: "Per patient: up to 40 messages, 150 runs and 180 days. Each run up to 10 minutes." */
export function perJobLimitsText(
  limits: JobLimits,
  noun: string | null,
  focus: FocusWords,
  i18n = englishI18n(),
) {
  const parts = [
    ...(noun
      ? [limits.maxSends ? count(limits.maxSends, noun, i18n) : t(i18n)`no ${plural(noun, i18n)}`]
      : []),
    count(limits.maxRuns, 'run', i18n),
    count(limits.maxDays, 'day', i18n),
  ];
  const sentences = [
    t(
      i18n,
    )`Per ${focus.one}: up to ${joinWords(parts, 'and', i18n.locale === 'en' ? undefined : i18n.locale)}.`,
  ];
  if (limits.runSeconds)
    sentences.push(
      t(
        i18n,
      )`Each run up to ${limits.runSeconds % 60 === 0 ? count(limits.runSeconds / 60, 'minute', i18n) : count(limits.runSeconds, 'second', i18n)}.`,
    );
  return sentences.join(' ');
}

/** "proposed by the agent today", or "approved Dec 12 by Maya Chen" once someone approved it. */
export function versionOrigin(
  version: Pick<JobPlanVersion, 'approvedAt' | 'approvedBy' | 'createdAt' | 'createdBy'>,
  now: Date,
  timeZone?: string,
  i18n = englishI18n(),
  prepared = false,
) {
  if (version.approvedAt) {
    const day = dayText(version.approvedAt, now, timeZone, i18n);
    return version.approvedBy
      ? t(i18n)`approved ${day} by ${isolate(version.approvedBy)}`
      : t(i18n)`approved ${day}`;
  }
  if (!version.createdAt) return t(i18n)`not approved yet`;
  const by =
    version.createdBy?.type === 'agent'
      ? t(i18n)` by the agent`
      : version.createdBy?.name
        ? t(i18n)` by ${version.createdBy.name}`
        : '';
  return prepared
    ? t(i18n)`prepared${by} ${dayText(version.createdAt, now, timeZone, i18n)}`
    : t(i18n)`proposed${by} ${dayText(version.createdAt, now, timeZone, i18n)}`;
}

/** "Version 11, approved Dec 17 by Maya Chen". */
export const versionLine = (
  version: Parameters<typeof versionOrigin>[0] & Pick<JobPlanVersion, 'number'>,
  now: Date,
  timeZone?: string,
  i18n = englishI18n(),
) => t(i18n)`Version ${version.number}, ${versionOrigin(version, now, timeZone, i18n, true)}`;

/** One row of "How it works". `was` is a short form of the old value, where one reads better. */
export type VersionRow = {
  key:
    | 'goal'
    | 'uses'
    | 'done'
    | 'stops'
    | 'pace'
    | 'asks'
    | 'acts'
    | 'messages'
    | 'calendar'
    | 'pages'
    | 'records'
    | 'limits';
  group: 'does' | 'can';
  label: string;
  lines: string[];
  short?: string;
};

/** How a version works, one plain row per question a reader has. */
export function versionRows(
  version: JobPlanVersion,
  {
    objects,
    tools,
    focus,
    member,
    accounts = [],
  }: {
    objects: JobObjects;
    tools: Parameters<typeof messageLines>[1];
    focus: FocusWords;
    /** Who it acts for, when the version itself does not say. */
    member?: string | undefined;
    accounts?: readonly string[] | undefined;
  },
  i18n = englishI18n(),
): VersionRow[] {
  const grant = version.grantCeiling;
  const send = sendNoun(grant);
  const stops = stopsWhenText(version.rules, objects, i18n);
  const pace = paceText(version.rules, send, i18n);
  const asks = inputQuestions(version.inputSchema);
  const calendar = calendarText(grant, version.consent?.member, i18n);
  const who = version.consent?.member ?? member ?? t(i18n)`Whoever starts it`;
  const from = version.consent?.accounts.length ? version.consent.accounts : accounts;
  const uses = [
    ...grant.tools
      .filter(({ effectClass, role }) => effectClass !== 'send' && !isCalendarRole(role))
      .map(
        ({ operation, registrationId }) =>
          tools?.find(
            (tool) => tool.operation === operation && tool.registrationId === registrationId,
          )?.label ?? operation.replaceAll('_', ' '),
      ),
    ...(grant.model ? [t(i18n)`an AI model`] : []),
  ];
  const messages = messageLines(grant, tools, focus, version.access, i18n);
  const row = (
    group: VersionRow['group'],
    key: VersionRow['key'],
    label: string,
    lines: string[],
    short?: string,
  ): VersionRow[] => (lines.length ? [{ group, key, label, lines, ...(short && { short }) }] : []);
  return [
    ...row('does', 'goal', t(i18n)`Goal`, [version.goal]),
    ...row('does', 'done', t(i18n)`Done when`, [version.completionCriteria]),
    ...row('does', 'stops', t(i18n)`Stops when`, stops ? [stops] : []),
    ...row(
      'does',
      'pace',
      t(i18n)`Pace`,
      pace ? [pace] : [],
      hours(version.rules?.sendGapHours ?? 0, i18n),
    ),
    ...row('does', 'asks', t(i18n)`Asks for each ${focus.one}`, asks),
    ...row('can', 'acts', t(i18n)`Acts for`, [from.length ? `${who} (${from.join(', ')})` : who]),
    ...row(
      'can',
      'messages',
      t(i18n)`Messages`,
      messages.length ? messages : [t(i18n)`Sends no messages`],
    ),
    ...row('can', 'calendar', t(i18n)`Calendar`, calendar ? [calendar] : []),
    ...row('can', 'pages', t(i18n)`Pages`, pageLines(version.access, i18n)),
    ...row('can', 'records', t(i18n)`Records`, [recordsText(grant, objects, focus, i18n)]),
    ...row('can', 'uses', t(i18n)`Also uses`, uses.length ? [capital(listWords(uses, i18n))] : []),
    ...row('can', 'limits', t(i18n)`Limits`, [perJobLimitsText(version.limits, send, focus, i18n)]),
  ];
}

/** The rows that differ between two versions, each with its old value ("Nothing" for a new row). */
export function changedRows(before: VersionRow[], after: VersionRow[], i18n = englishI18n()) {
  const changed = new Map<
    VersionRow['key'],
    Pick<VersionRow, 'label' | 'group'> & { was: string }
  >();
  for (const { key, label, group } of [...after, ...before]) {
    const [old, next] = [before, after].map((rows) => rows.find((row) => row.key === key));
    if (!changed.has(key) && old?.lines.join('\n') !== next?.lines.join('\n'))
      changed.set(key, {
        label,
        group,
        was: old ? (old.short ?? old.lines.join(' ')) : t(i18n)`nothing`,
      });
  }
  return changed;
}

/** A live job's row on the plan page: why it waits, in words. */
export function liveJobText(
  job: Pick<JobView, 'state' | 'error' | 'timer' | 'startStatus'>,
  now: Date,
  timeZone?: string,
  i18n = englishI18n(),
) {
  if (job.error) return jobErrorText(job.error, job.state === 'running', now, timeZone, i18n);
  if (job.state === 'needs_you') return t(i18n)`Waits for your answer to its question`;
  if (job.startStatus === 'scheduled') return t(i18n)`Starts at its scheduled time`;
  if (job.startStatus === 'queued') return t(i18n)`Waits for its turn to start`;
  if (job.state === 'running') return t(i18n)`Working on it now`;
  return job.timer?.reason ?? t(i18n)`Waits for news`;
}

/** "Continues tomorrow", or null for a job with no next look or on a paused plan. */
export function continuesText(
  job: Pick<JobView, 'error' | 'timer'>,
  planActive: boolean,
  now: Date,
  timeZone?: string,
  i18n = englishI18n(),
) {
  if (!planActive || job.error || !job.timer) return null;
  return t(i18n)`Continues ${dayText(job.timer.at, now, timeZone, i18n)}`;
}

/** How an ended job ended, and when: "All tasks are done", "Finished today". */
export function endedJobText(
  job: Pick<JobView, 'state' | 'stateReason' | 'outcome' | 'endedAt'>,
  now: Date,
  timeZone?: string,
  i18n = englishI18n(),
) {
  const verb =
    job.state === 'done'
      ? t(i18n)`Finished`
      : job.state === 'stopped'
        ? t(i18n)`Stopped`
        : t(i18n)`Expired`;
  const reason =
    job.outcome ??
    (job.state === 'stopped' && job.stateReason === 'stop_rule'
      ? t(i18n)`Matched a rule that stops the automation`
      : stateReasonText(job, i18n)?.replace(/\.$/, '')) ??
    (job.state === 'done'
      ? t(i18n)`Done`
      : job.state === 'stopped'
        ? t(i18n)`Stopped`
        : t(i18n)`Reached its time limit`);
  return {
    reason,
    verb,
    when: job.endedAt ? `${verb} ${dayText(job.endedAt, now, timeZone, i18n)}` : verb,
  };
}
