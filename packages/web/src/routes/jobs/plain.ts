import { cronFields } from '@retainer/extension';
import {
  type AccessItem,
  type CustomerOutcome,
  JOB_SWEEP_DEFAULT_STARTS,
  type JobActionView,
  type JobCapabilities,
  type JobDetail,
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
import { automationCopy } from '../automations/copy.js';
import { describeFilter } from '../views/settings-summary.js';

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
 * A five-field cron in plain words, such as "Sun–Thu at 9:00". Shapes it
 * cannot say plainly come back as "On a custom schedule", so it never shows code.
 */
export function scheduleText(cron: string) {
  const fallback = 'On a custom schedule';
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
      hours.map((hour) => `${hour}:${pad(minute)}`),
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

/** "1 job", "3 jobs". */
export const count = (value: number, noun: string) => `${value} ${noun}${value === 1 ? '' : 's'}`;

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
export function countOf(objects: JobObjects, objectTypeId: string | undefined, count: number) {
  const view = objectTypeId ? objects.get(objectTypeId)?.view : undefined;
  const one = noun(view);
  const many = view ? view.labelPlural.toLowerCase() : 'records';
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
) {
  const object = objects.get(objectTypeId);
  if (!filter || !Object.keys(filter).length) return null;
  if (!object) return 'a filter on fields this workspace no longer has';
  const text = describeFilter(byName(filter, object.names) as Record<string, unknown>, object.view);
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
) {
  const field = fieldOf(objects, objectTypeId, key);
  const label = field?.settings.options?.find((option) => option.value === value)?.label;
  const shown =
    value === null ? 'empty' : typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value);
  return { field: field?.label ?? 'a field', value: label ?? shown };
}

const days = (count: number) => `${count} day${count === 1 ? '' : 's'}`;

/** Who may get a second job, as the end of a sentence about a sweep. */
export function reenterText(reenter: JobReenter, who: string) {
  if (reenter === 'never') return `never twice for the same ${who}`;
  if (reenter === 'always') return `again for the same ${who} once the last job ends`;
  return `never twice for the same ${who} within ${days(reenter.afterDays)}`;
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const withArticle = (text: string) => `${/^[aeiou]/i.test(text) ? 'an' : 'a'} ${text}`;

/** A cron as a title: "Every Sun–Thu at 9:00". */
export const scheduleTitle = (cron: string) => {
  const text = scheduleText(cron);
  return /^(Every|On) /.test(text) ? text : `Every ${text}`;
};

/**
 * What starts or wakes a job, as a short title and a plain sentence: "Every
 * Sun–Thu at 9:00", "Starts a job for each patient where Status is Consulted."
 */
export function startText(
  source: JobTriggerSource,
  objects: JobObjects,
  mode = 'start',
  keyMode?: 'occurrence' | 'record',
  simple = false,
): { title: string; text: string } {
  if (source.kind === 'inbound_call')
    return {
      title: automationCopy(simple).afterCallTitle,
      text: automationCopy(simple).afterAnsweredCall,
    };
  if (source.kind === 'schedule') {
    const title = scheduleTitle(source.cron);
    const sweep = source.records;
    if (!sweep) return { title, text: 'Starts one job each time.' };
    const matched = objects.get(sweep.objectTypeId)?.view;
    const focus = sweep.focusField
      ? fieldOf(objects, sweep.objectTypeId, sweep.focusField)
      : undefined;
    const target = focus?.settings.targetObject
      ? [...objects.values()].find(({ view }) => view.nameSingular === focus.settings.targetObject)
          ?.view
      : undefined;
    const who = sweep.focusField ? noun(target, focus?.label.toLowerCase()) : noun(matched);
    const filter = filterText(objects, sweep.objectTypeId, sweep.filter);
    const each = `${who}${sweep.focusField ? ` with ${withArticle(noun(matched))}` : ''}${filter ? ` where ${filter}` : ''}`;
    return {
      title,
      text: `Starts a job for each ${each}. Up to ${sweep.maxStarts ?? JOB_SWEEP_DEFAULT_STARTS} at a time; ${reenterText(sweep.reenter, who)}.`,
    };
  }
  const object = objects.get(source.objectTypeId)?.view;
  if (source.kind === 'record_event') {
    const event = noun(object, 'event');
    const title = `A new ${event}`;
    if (!source.focus)
      return {
        title,
        text: mode === 'start' ? 'Each one starts a job.' : 'It wakes the job of its record.',
      };
    const who = noun(objects.get(source.focus.objectTypeId)?.view);
    const filter = filterText(objects, source.focus.objectTypeId, source.focus.filter);
    return {
      title,
      text: `When ${withArticle(who)}${filter ? ` where ${filter}` : ''} has a new ${event}, it ${mode === 'start' ? 'joins their job or starts one' : 'wakes their job'}.`,
    };
  }
  const what = noun(object);
  const filter = filterText(objects, source.objectTypeId, source.filter);
  const entered =
    source.fieldKey && source.enteredValue !== undefined
      ? enteredText(objects, source.objectTypeId, source.fieldKey, source.enteredValue)
      : undefined;
  const title = entered
    ? `${capital(what)} ${entered.field} becomes ${entered.value}`
    : source.operation === 'create'
      ? `A new ${what}`
      : `${capital(withArticle(what))} changes`;
  const does =
    mode !== 'start'
      ? `Wakes the ${what}’s job`
      : keyMode === 'occurrence'
        ? `Starts a new job each time, even while the ${what} has one`
        : `Starts a job for the ${what}`;
  return { title, text: `${does}${filter ? `, if ${filter}` : ''}.` };
}

/** The same in one line: "Every Sun–Thu at 9:00 · Starts a job for each patient …". */
export function triggerText(...args: Parameters<typeof startText>) {
  const { title, text } = startText(...args);
  return `${title} · ${text}`;
}

const hours = (count: number) =>
  count % 24 === 0 ? days(count / 24) : `${count} hour${count === 1 ? '' : 's'}`;

const startWords: Record<string, string> = {
  manual_start: 'started by a person',
  manual_schedule: 'started by Run now',
  record_change: 'started when the record changed',
  record_event: 'started by a new message or event',
};

const wokeWords = {
  reply: 'a reply arrived',
  event: 'a new message or event',
  timer: 'its next look came due',
  answer: 'a person answered its question',
  note: 'a person sent a note',
  action_retry: 'a person authorized a retry',
  whatsapp_failure: 'a WhatsApp message failed to deliver',
  expiry: 'it reached its time limit',
  call: 'a phone call ended',
} as const;

/** What woke a run, in words. */
export function wokeText(
  woke: JobRunView['woke'],
  { sweep = false }: { sweep?: boolean } = {},
): string {
  // A failed run hands its deliveries back for the next one, so it keeps none.
  if (!woke.length) return '';
  const text = joinWords(
    woke.map(({ kind, source }) => {
      if (kind !== 'start') return wokeWords[kind];
      if (source === 'schedule')
        return sweep ? 'started because the record matched' : 'started on schedule';
      return (source && startWords[source]) || 'started';
    }),
    'and',
  );
  return capital(text);
}

const blockedWords: Record<string, string> = {
  line_detached: 'The phone line was removed. Review the current line and enable follow-up again.',
  voice_changed: 'The published voice changed. Review follow-up for its current version.',
  plan_changed: 'The plan changed. Review and enable its follow-up rule again.',
  schema_changed: 'The call or contact type changed. Review and enable a corrected rule.',

  invalid_filter:
    'Its filter no longer fits this workspace’s fields, so it starts nothing. Ask the agent to fix the plan.',
  cursor_expired:
    'It fell too far behind new messages and events, so it stopped listening. Ask the agent to set it up again.',
};

/** Why a trigger is blocked, in words. */
export const blockedText = (code: string | undefined) =>
  (code && blockedWords[code]) ||
  'It is blocked and starts nothing. Ask the agent to fix the plan.';

/** The note on a job's last run when a limit ended it. */
export const lastRunText = (reason: 'time_limit' | 'run_limit' | null) =>
  reason
    ? ` It was the last run: the job reached its ${reason === 'time_limit' ? 'time' : 'run'} limit.`
    : '';

const errorWords: Record<string, string> = {
  whatsapp_line_unavailable: 'The WhatsApp sender is unavailable',
  whatsapp_template_unavailable:
    'The WhatsApp template is unavailable or approval could not be confirmed',
  whatsapp_recipient_changed: 'The sender or recipient has changed',
  whatsapp_no_number: 'The record has no matching phone number',
  whatsapp_number_ambiguous: 'The record has more than one matching phone number',
  whatsapp_invalid_variables: 'The placeholder values do not match the template',
  send_gap: 'Not sent: too soon after the last message',
  stop_rule: 'Not sent: the record matches the stop rule',
  calls_busy: 'Not called: too many calls right now, or the day’s minutes are used up',
  call_too_soon: 'Not called: this person is on a call, or did not answer within the last hour',
  call_prompt_too_long: 'Not called: shorten the opening, goal or voice instructions',
  call_no_number: 'Not called: the record has no such phone number',
  call_number_ambiguous: 'Not called: the record has several phone numbers',
  call_agent_unavailable:
    'Not called: the calling agent is paused, unpublished or may not place calls',
  call_number_unavailable: 'Not called: the number to call from is no longer assigned',
};

/** An action's failure in words. Unknown codes read as a plain failure. */
export function actionErrorText(code: string | null) {
  if (!code) return null;
  return errorWords[code] ?? 'It failed';
}

const callWords: Record<CustomerOutcome, string> = {
  answered: 'Answered',
  abandoned: 'Picked up, said nothing',
  no_answer: 'No answer',
  busy: 'Busy',
  voicemail: 'A mailbox answered',
  canceled: 'Stopped before anyone answered',
  missed: 'Missed',
  failed: 'The call failed',
};

/** How a job's phone call went. Null before Retainer knows a phone rang. */
export function callText({ status, call }: Pick<JobActionView, 'status' | 'call'>) {
  if (!call || status === 'failed') return null;
  if (call.outcome) return callWords[call.outcome];
  return status === 'done' ? 'On the call' : null;
}

const operationWords: Record<string, string> = {
  'calls.place': 'Call a person',
  'whatsapp.send': 'Send a WhatsApp template',
  'records.patch': 'Update a record',
  'records.upsert': 'Save a record',
  'records.remember': 'Remember a fact',
};
const toolWords: Record<ToolRole, string> = {
  email_send: 'Send an email',
  calendar_book: 'Book a calendar entry',
  calendar_move: 'Move a calendar entry',
  calendar_cancel: 'Cancel a calendar entry',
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
) {
  const tool = tools.find(
    ({ operation, registrationId }) =>
      operation === action.operation &&
      (!action.tool || registrationId === action.tool.registrationId),
  );
  const role = action.tool ? action.tool.role : tool?.role;
  if (role) return toolWords[role];
  const known = !action.tool && operationWords[action.operation];
  if (known) return known;
  if (tool) return tool.label;
  return action.effectClass === 'send'
    ? 'Send a message'
    : action.effectClass === 'write'
      ? 'Make a change'
      : 'Ask the model';
}

const pastWords: Record<string, string> = {
  'calls.place': 'Placed a call',
  'whatsapp.send': 'Sent a WhatsApp message',
  'records.patch': 'Updated a record',
  'records.upsert': 'Saved a record',
  'records.remember': 'Saved a fact',
};

function appointmentTime(at: string | null, timeZone?: string) {
  if (!timeZone || !at || !Number.isFinite(Date.parse(at))) return null;
  const date = new Date(at);
  const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone }).format(date);
  return `${weekday} ${new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone }).format(date)}`;
}

const toolPastWords: Record<ToolRole, string> = {
  email_send: 'Sent an email',
  calendar_book: 'Booked a calendar entry',
  // Without its details, an update may have left the time alone.
  calendar_move: 'Updated a calendar entry',
  calendar_cancel: 'Cancelled a calendar entry',
};

function actionDetailText(
  { detail, tool }: Pick<JobActionView, 'detail' | 'tool'>,
  timeZone?: string,
) {
  if (!detail) return tool?.role ? toolPastWords[tool.role] : undefined;
  switch (detail.kind) {
    case 'calendar_book': {
      const start = appointmentTime(detail.start, timeZone);
      return start ? `Booked ${start}` : toolPastWords.calendar_book;
    }
    case 'calendar_move': {
      if (!detail.to || (detail.from && Date.parse(detail.from) === Date.parse(detail.to)))
        return toolPastWords.calendar_move;
      const from = appointmentTime(detail.from, timeZone);
      const to = appointmentTime(detail.to, timeZone);
      return to ? `Moved ${from ? `${from} to ` : 'to '}${to}` : 'Moved a calendar entry';
    }
    case 'calendar_cancel': {
      const start = appointmentTime(detail.start, timeZone);
      return start ? `Cancelled ${start}` : toolPastWords.calendar_cancel;
    }
    case 'email_send':
      return detail.to.length
        ? `Emailed ${detail.to.join(', ')}${detail.subject ? ` · ${detail.subject}` : ''}`
        : toolPastWords.email_send;
    case 'whatsapp':
      return detail.to
        ? `Sent a WhatsApp message to ${detail.to}${detail.template ? ` · ${detail.template}` : ''}`
        : 'Sent a WhatsApp message';
    case 'call':
      return detail.to ? `Called ${detail.to}` : 'Placed a call';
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
): string[] {
  const counts = new Map<string, number>();
  for (const action of actions) {
    if (action.effectClass === 'read') continue;
    const what = actionText(action, tools);
    const step = what.charAt(0).toLowerCase() + what.slice(1);
    const after =
      callText(action) ?? (action.whatsapp?.status === 'failed' ? 'It wasn’t delivered' : null);
    const text =
      action.status === 'failed'
        ? `Didn’t ${step}${/^Not sent(: .+)/.exec(actionErrorText(action.errorCode) ?? '')?.[1] ?? ''}`
        : action.status === 'unknown'
          ? `May have tried to ${step}; it isn’t known whether it went through`
          : action.status === 'pending'
            ? `Started to ${step}`
            : `${actionDetailText(action, timeZone) ?? (!action.tool ? pastWords[action.operation] : undefined) ?? `Done: ${what}`}${after ? ` · ${after}` : ''}`;
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  return [...counts].map(([text, n]) => (n > 1 ? `${text} (${n} times)` : text));
}

/** "Used 2 of 40 runs and 2 of 10 messages. Ends by Jan 30 at the latest." */
export function usageText(
  job: Pick<JobDetail, 'runsStarted' | 'sendCount' | 'limits' | 'calls' | 'endedAt' | 'expiresAt'>,
  now: Date,
  timeZone?: string,
) {
  const sends = job.limits.maxSends
    ? ` and ${job.sendCount} of ${job.limits.maxSends} ${job.calls ? 'messages or calls' : 'messages'}`
    : '';
  const ends = job.endedAt
    ? ''
    : ` Ends by ${dayText(job.expiresAt, now, timeZone)} at the latest.`;
  return `Used ${job.runsStarted} of ${job.limits.maxRuns} runs${sends}.${ends}`;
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

const reasonWords: Record<string, string> = {
  stop_rule: 'Its record matches the plan’s stop rule.',
  person_stopped: 'Stopped on request.',
  discarded_by_admin: 'An admin discarded its held work.',
  focus_deleted: 'Its record was deleted.',
  focus_merged_into_active_job: 'Its record was merged into one that already had a job.',
  paused_plan_closed: 'Its plan was closed while paused.',
  time_limit: 'It reached its time limit.',
  run_limit: 'It reached its run limit.',
  final_window_expired: 'Its last run did not finish in time.',
  job_authority_lost: 'It lost access to an account or record it needs.',
  invalid_job_artifact: 'Its plan needs a new approved version.',
};

/** Why a job is Stuck, Stopped or Expired, in words. The server stores a code. */
export function stateReasonText(job: { state: string; stateReason: string | null }) {
  const reason = job.stateReason;
  if (!reason) return null;
  return (
    reasonWords[reason] ??
    (job.state === 'stuck'
      ? 'Its runs failed twice in a row. Retry it once the cause is fixed.'
      : null)
  );
}

// ---------------------------------------------------------------------------
// The one-automation page: every sentence below is made from plan data alone.

/** "messages", "messages or calls": a send noun in the plural. */
export const plural = (noun: string) =>
  noun
    .split(' or ')
    .map((word) => `${word}s`)
    .join(' or ');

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
export function focusWords(objects: JobObjects, objectTypeId: string | undefined): FocusWords {
  const view = objectTypeId ? objects.get(objectTypeId)?.view : undefined;
  const title = view?.labelPlural ?? 'Records';
  return { one: noun(view), many: title.toLowerCase(), title };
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
export function dayText(at: Date | string, now: Date, timeZone?: string) {
  const when = new Date(at);
  const [a, b] = [dayKey(when, timeZone), dayKey(now, timeZone)].map((key) => {
    const [y = 0, m = 1, d = 1] = key.split('-').map(Number);
    return Date.UTC(y, m - 1, d) / 86_400_000;
  });
  const diff = (a ?? 0) - (b ?? 0);
  if (diff === 0) return 'today';
  if (diff === 1) return 'tomorrow';
  if (diff === -1) return 'yesterday';
  const sameYear = dayKey(when, timeZone).slice(0, 4) === dayKey(now, timeZone).slice(0, 4);
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
    ...(timeZone ? { timeZone } : {}),
  }).format(when);
}

const timeText = (at: Date | string, timeZone?: string) =>
  new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  }).format(new Date(at));

/** "Today, 5:31 PM" or "Wed, Dec 16, 5:31 PM". */
export function whenText(at: Date | string, now: Date, timeZone?: string) {
  return `${weekdayText(at, now, timeZone)}, ${timeText(at, timeZone)}`;
}

/** "Today", "Tomorrow", "Yesterday" or "Mon, Dec 21". */
export function weekdayText(at: Date | string, now: Date, timeZone?: string) {
  const day = dayText(at, now, timeZone);
  if (/^[a-z]/.test(day)) return capital(day);
  const weekday = new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    ...(timeZone ? { timeZone } : {}),
  }).format(new Date(at));
  return `${weekday}, ${day}`;
}

const actsWords = (grant: Pick<JobGrantCeiling, 'tools' | 'calls' | 'messages'>) => {
  const send = sendNoun(grant);
  if (!send) return null;
  if (send === 'email') return 'emails';
  if (send === 'call') return 'phones';
  return send === 'message or call' ? 'messages and phones' : 'messages';
};

/** "It starts Sun–Thu at 9:00 and emails patients from Maya Chen’s account." */
export function turnOnText({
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
}) {
  const [first] = starts;
  const begins = !first
    ? 'It starts by hand'
    : first.source.kind === 'schedule'
      ? `It starts ${scheduleText(first.source.cron).replace(/^(Every|On)/, (word) => word.toLowerCase())}`
      : first.source.kind === 'inbound_call'
        ? 'It starts after each answered call'
        : first.source.kind === 'record_event'
          ? 'It starts on a new event'
          : `It starts when a record ${first.source.operation === 'create' ? 'is created' : 'changes'}`;
  const acts = actsWords(grant);
  return `${begins}${acts ? ` and ${acts} ${focus.many}` : ''}${member ? (acts ? ` from ${member}’s account` : ` and acts for ${member}`) : ''}.`;
}

/** "Up to 10 emails over 45 days." */
export const shortLimitsText = (limits: JobLimits, noun: string | null) =>
  noun && limits.maxSends
    ? `Up to ${count(limits.maxSends, noun)} over ${days(limits.maxDays)}.`
    : `Up to ${count(limits.maxRuns, 'run')} over ${days(limits.maxDays)}.`;

const powerWords = {
  records: ['Reads or changes more kinds of records', 'קוראת או משנה סוגי רשומות נוספים'],
  tools: ['Uses new tools', 'משתמשת בכלים חדשים'],
  model: ['Uses an AI model', 'משתמשת במודל בינה מלאכותית'],
  calendar: ['Reads calendars', 'קוראת יומנים'],
  calls: ['Phones people in a new way', 'מתקשרת לאנשים בדרך חדשה'],
  whatsapp: [
    'Sends WhatsApp messages from a new number or with new text',
    'שולחת הודעות וואטסאפ ממספר חדש או בנוסח חדש',
  ],
  acting_member: ['Acts for a different person or account', 'פועלת בשם אדם או חשבון אחר'],
  fence: ['Changes who it may contact', 'משנה למי מותר לפנות'],
  record_action: [
    'Can be started from a different kind of record',
    'אפשר להפעיל אותה מסוג רשומה אחר',
  ],
  action_kinds: ['Takes new kinds of action', 'מבצעת סוגי פעולות חדשים'],
  input: ['Asks for different details at the start', 'מבקשת פרטים אחרים בהתחלה'],
  stop_rule: ['Changes when it stops early', 'משנה מתי היא נעצרת מוקדם'],
  send_gap: ['Sends messages more often', 'שולחת הודעות בתדירות גבוהה יותר'],
  consent_again: ['Needs its account allowed again', 'זקוקה לאישור מחודש לחשבון'],
  start_rule: [
    'Starts for more records or more often',
    'מופעלת עבור יותר רשומות או בתדירות גבוהה יותר',
  ],
};

/** A new power an edit asks for, in the words a person would use. */
export function powerText(change: JobPowerChange, hebrew = false) {
  if (change.code === 'limit') {
    const unit = {
      maxRuns: ['runs', 'הרצות'],
      maxDays: ['days', 'ימים'],
      maxSends: ['sends', 'שליחות'],
      runSeconds: ['seconds per run', 'שניות להרצה'],
    }[change.key][hebrew ? 1 : 0];
    return hebrew
      ? `מעלה את המגבלה מ-${change.before} ל-${change.after} ${unit}`
      : `Raises the limit from ${change.before} to ${change.after} ${unit}`;
  }
  return powerWords[change.code][hebrew ? 1 : 0];
}

/** What a dry run's report says happened. It holds the steps, not the words of a message. */
export function dryRunText(
  report: Pick<JobPreviewReport, 'status' | 'evidence' | 'problems'>,
  tools: readonly ToolWord[] = [],
) {
  if (report.status === 'queued' || report.status === 'running') return 'Trying it now…';
  if (report.status === 'failed')
    return `It didn’t work: ${report.problems.join(' ') || 'the dry run failed.'}`;
  const steps = [
    ...new Set(
      (report.evidence?.operations ?? [])
        .filter(({ disposition }) => disposition !== 'sample_read')
        .map(({ operation }) => {
          const tool = tools.find((tool) => tool.operation === operation);
          const label = tool?.role
            ? toolWords[tool.role]
            : (operationWords[operation] ?? tool?.label);
          return label ? label.charAt(0).toLowerCase() + label.slice(1) : 'use a connected tool';
        }),
    ),
  ];
  const ending = report.evidence?.ending;
  const then =
    ending === 'finish'
      ? ' Then it would finish.'
      : ending === 'ask'
        ? ' Then it would ask you a question.'
        : ending === 'wait'
          ? ' Then it would wait.'
          : '';
  return `${steps.length ? `Would ${joinWords(steps, 'and')}.` : 'Ran without sending or changing anything.'}${then} Nothing was sent.`;
}

/**
 * The plan page's facts line, after its status badge. An active plan says
 * when it last sent and how much in 30 days; a paused one says what is held.
 */
export function planFacts({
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
}): string[] {
  if (!stats || status === 'draft') return [];
  const live = Object.values(stats.live).reduce((sum, value) => sum + value, 0);
  if (status === 'paused')
    return [
      noun ? `No ${plural(noun)} go out` : 'Nothing runs',
      ...(live ? [`${countFocus(focus, live)} on hold`] : []),
    ];
  if (status === 'archived') return live ? [`${countFocus(focus, live)} still in progress`] : [];
  if (!noun)
    return [live ? `${countFocus(focus, live)} in progress` : `No ${focus.many} in progress`];
  const facts: string[] = [];
  if (stats.lastSendAt) {
    const day = dayText(stats.lastSendAt, now, timeZone);
    facts.push(
      day === 'today' || day === 'yesterday'
        ? `Last ${noun} ${day} at ${timeText(stats.lastSendAt, timeZone)}`
        : `Last ${noun} ${day}`,
    );
  }
  facts.push(
    stats.sendsLast30Days
      ? `${stats.sendsLast30Days === 1 ? `1 ${noun}` : `${stats.sendsLast30Days} ${plural(noun)}`} in the last 30 days`
      : `No ${plural(noun)} in the last 30 days`,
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
): string {
  const what = plural(noun ?? 'message');
  const changes: string[] = [];
  const [oldGap, newGap] = [active.rules?.sendGapHours, draft.rules?.sendGapHours];
  if (oldGap !== newGap)
    changes.push(
      !newGap
        ? `No longer waits between ${what}.`
        : !oldGap
          ? `Waits at least ${hours(newGap)} between ${what}.`
          : `Waits ${hours(newGap)} between ${what} instead of ${hours(oldGap)}.`,
    );
  const limit = (key: 'maxSends' | 'maxRuns' | 'maxDays', word: string) => {
    const [before, after] = [active.limits[key], draft.limits[key]];
    if (before !== after)
      changes.push(`Allows up to ${count(after, word)} per ${focus.one} instead of ${before}.`);
  };
  if (noun) limit('maxSends', noun);
  limit('maxRuns', 'run');
  limit('maxDays', 'day');
  if (!same(active.rules?.stopWhen, draft.rules?.stopWhen))
    changes.push('Changes when it stops early.');
  if (active.completionCriteria !== draft.completionCriteria)
    changes.push('Changes when it is done.');
  if (active.goal !== draft.goal) changes.push('Changes its goal.');
  if (!same(powers(active.grantCeiling), powers(draft.grantCeiling)))
    changes.push('Changes what it can do.');
  if (!same(active.inputSchema, draft.inputSchema))
    changes.push(`Changes what it asks for each ${focus.one}.`);
  if (active.name !== draft.name) changes.push(`Renames it “${draft.name}”.`);
  const shown = changes.slice(0, 2);
  if (changes.length > 2)
    shown.push(`And ${changes.length - 2} more change${changes.length === 3 ? '' : 's'}.`);
  if (!shown.length) {
    if (active.source && draft.source && active.source !== draft.source)
      shown.push('Changes its steps, which the plan code shows.');
    else if (active.description !== draft.description) shown.push('Changes its description.');
    else if (!startRules) shown.push('Changes its settings.');
  }
  if (live)
    shown.push(
      `Applies to the ${countFocus(focus, live)} in progress at ${live === 1 ? 'its' : 'their'} next look.`,
    );
  return shown.join(' ');
}

/** The stop rule as "The patient’s Status is Not proceeding". */
export function stopsWhenText(rules: JobPlanRules | null | undefined, objects: JobObjects) {
  const stop = rules?.stopWhen;
  if (!stop) return null;
  const filter = filterText(objects, stop.objectTypeId, stop.filter);
  const who = noun(objects.get(stop.objectTypeId)?.view);
  if (!filter) return `For every ${who}.`;
  return /[()]/.test(filter) ? `The ${who} matches: ${filter}.` : `The ${who}’s ${filter}.`;
}

/** The gap between a plan's own messages, as a sentence. */
export const paceText = (rules: JobPlanRules | null | undefined, noun: string | null) =>
  rules?.sendGapHours
    ? `At least ${hours(rules.sendGapHours)} between its own ${plural(noun ?? 'message')}. Answers to a reply go out at once.`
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
): string[] {
  const only = focus && grant.fence ? fenceWords(grant, focus) : null;
  const lines = grant.tools
    .filter(({ effectClass, role }) => effectClass === 'send' && !isCalendarRole(role))
    .map(({ operation, role, registrationId }) => {
      if (role === 'email_send') return only ? `Emails only ${only}` : 'Sends email from Gmail';
      const label = tools.find(
        (tool) => tool.operation === operation && tool.registrationId === registrationId,
      )?.label;
      return label ? capital(label) : operation;
    });
  if (grant.messages) {
    const sender = access.find((item) => item.kind === 'whatsapp_sender');
    const limit = only ? `, only to ${only}` : '';
    if (sender?.number)
      lines.push(
        `Sends WhatsApp messages from ${sender.number}${sender.agentName ? ` (${sender.agentName})` : ''}${limit}`,
      );
    else
      lines.push(
        `Sends ${count(grant.messages.templates.length, 'approved WhatsApp template')}${limit}`,
      );
    for (const template of access.filter((item) => item.kind === 'whatsapp_template')) {
      if (!template.name) {
        lines.push('Unavailable WhatsApp template');
        continue;
      }
      lines.push(
        [
          `${template.name} (${template.language})`,
          template.header,
          template.body,
          template.footer,
          template.variables.length
            ? `Placeholders: ${template.variables.map((key) => `{{${key}}}`).join(', ')}`
            : '',
          ...template.buttons.map((button) =>
            button.type === 'url'
              ? `${button.text} → ${button.url}`
              : button.type === 'phone'
                ? `${button.text} → ${button.phone}`
                : `Quick reply: ${button.text}`,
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
        ? `Phones people as ${call.agentName ?? 'a removed agent'}, from ${call.number ?? 'a removed number'}`
        : 'Phones people with the voice agent',
    );
  }
  return [...new Set(lines)];
}

/** What a plan may do in a calendar, or null when it has no calendar access. */
export function calendarText(
  grant: Pick<JobGrantCeiling, 'tools' | 'calendar'>,
  member: string | undefined,
) {
  const roles = grant.tools.map(({ role }) => role);
  const verbs = [
    ...(roles.includes('calendar_book') ? ['books'] : []),
    ...(roles.includes('calendar_move') ? ['moves'] : []),
    ...(roles.includes('calendar_cancel') ? ['cancels'] : []),
  ];
  const whose = member ? `${member}’s calendar` : 'the calendar';
  if (verbs.length) return `${capital(joinWords(verbs, 'and'))} appointments in ${whose}`;
  if (grant.calendar) return `Checks free and busy times in ${whose}`;
  return null;
}

const listWords = (words: string[]) => joinWords([...new Set(words)], 'and');

const fenceWords = (grant: Pick<JobGrantCeiling, 'fence'>, focus: FocusWords) =>
  !grant.fence
    ? null
    : `the ${focus.one} and their ${grant.fence.family.length ? 'family' : 'own records'}`;

/**
 * What a plan may do with records, in plain sentences: "Reads patients and
 * searches tasks. Updates patients and saves facts about them. Only the
 * patient and their family."
 */
export function recordsText(
  grant: Pick<JobGrantCeiling, 'records' | 'fence'>,
  objects: JobObjects,
  focus: FocusWords,
) {
  const many = (id: string) => objects.get(id)?.view.labelPlural.toLowerCase() ?? 'records';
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
    ...(reads.length ? [`reads ${listWords(reads)}`] : []),
    ...(searches.length ? [`searches ${listWords(searches)}`] : []),
  ];
  if (looks.length) sentences.push(`${capital(looks.join(' and '))}.`);
  if (updates.length)
    sentences.push(
      `Updates ${listWords(updates)}${sameFacts ? ' and saves facts about them' : ''}.`,
    );
  if (facts.length && !sameFacts) sentences.push(`Saves facts about ${listWords(facts)}.`);
  const fence = fenceWords(grant, focus);
  if (fence) sentences.push(`Only ${fence}.`);
  return sentences.join(' ') || 'Uses no records.';
}

/** A plan's limits for each job: "Per patient: up to 40 messages, 150 runs and 180 days. Each run up to 10 minutes." */
export function perJobLimitsText(limits: JobLimits, noun: string | null, focus: FocusWords) {
  const parts = [
    ...(noun ? [limits.maxSends ? count(limits.maxSends, noun) : `no ${plural(noun)}`] : []),
    count(limits.maxRuns, 'run'),
    count(limits.maxDays, 'day'),
  ];
  const sentences = [`Per ${focus.one}: up to ${joinWords(parts, 'and')}.`];
  if (limits.runSeconds)
    sentences.push(
      `Each run up to ${limits.runSeconds % 60 === 0 ? count(limits.runSeconds / 60, 'minute') : count(limits.runSeconds, 'second')}.`,
    );
  return sentences.join(' ');
}

/** "proposed by the agent today", or "approved Dec 12 by Maya Chen" once someone approved it. */
export function versionOrigin(
  version: Pick<JobPlanVersion, 'approvedAt' | 'approvedBy' | 'createdAt' | 'createdBy'>,
  now: Date,
  timeZone?: string,
) {
  if (version.approvedAt)
    return `approved ${dayText(version.approvedAt, now, timeZone)}${version.approvedBy ? ` by ${version.approvedBy}` : ''}`;
  if (!version.createdAt) return 'not approved yet';
  const by =
    version.createdBy?.type === 'agent'
      ? ' by the agent'
      : version.createdBy?.name
        ? ` by ${version.createdBy.name}`
        : '';
  return `proposed${by} ${dayText(version.createdAt, now, timeZone)}`;
}

/** "Version 11, approved Dec 17 by Maya Chen". */
export const versionLine = (
  version: Parameters<typeof versionOrigin>[0] & Pick<JobPlanVersion, 'number'>,
  now: Date,
  timeZone?: string,
) =>
  `Version ${version.number}, ${versionOrigin(version, now, timeZone).replace(/^proposed/, 'prepared')}`;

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
): VersionRow[] {
  const grant = version.grantCeiling;
  const send = sendNoun(grant);
  const stops = stopsWhenText(version.rules, objects);
  const pace = paceText(version.rules, send);
  const asks = inputQuestions(version.inputSchema);
  const calendar = calendarText(grant, version.consent?.member);
  const who = version.consent?.member ?? member ?? 'Whoever starts the job';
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
    ...(grant.model ? ['an AI model'] : []),
  ];
  const messages = messageLines(grant, tools, focus, version.access);
  const row = (
    group: VersionRow['group'],
    key: VersionRow['key'],
    label: string,
    lines: string[],
    short?: string,
  ): VersionRow[] => (lines.length ? [{ group, key, label, lines, ...(short && { short }) }] : []);
  return [
    ...row('does', 'goal', 'Goal', [version.goal]),
    ...row('does', 'done', 'Done when', [version.completionCriteria]),
    ...row('does', 'stops', 'Stops when', stops ? [stops] : []),
    ...row('does', 'pace', 'Pace', pace ? [pace] : [], hours(version.rules?.sendGapHours ?? 0)),
    ...row('does', 'asks', `Asks for each ${focus.one}`, asks),
    ...row('can', 'acts', 'Acts for', [from.length ? `${who} (${from.join(', ')})` : who]),
    ...row('can', 'messages', 'Messages', messages.length ? messages : ['Sends no messages']),
    ...row('can', 'calendar', 'Calendar', calendar ? [calendar] : []),
    ...row('can', 'records', 'Records', [recordsText(grant, objects, focus)]),
    ...row('can', 'uses', 'Also uses', uses.length ? [capital(listWords(uses))] : []),
    ...row('can', 'limits', 'Limits', [perJobLimitsText(version.limits, send, focus)]),
  ];
}

/** The rows that differ between two versions, each with its old value ("Nothing" for a new row). */
export function changedRows(before: VersionRow[], after: VersionRow[]) {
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
        was: old ? (old.short ?? old.lines.join(' ')) : 'nothing',
      });
  }
  return changed;
}

/** A live job's row on the plan page: why it waits, in words. */
export function liveJobText(
  job: Pick<JobView, 'state' | 'stateReason' | 'timer' | 'startStatus'>,
  planActive: boolean,
) {
  if (job.state === 'stuck') {
    // A stored cause (such as lost access) says what to fix; otherwise two runs failed.
    const cause = job.stateReason ? reasonWords[job.stateReason] : undefined;
    if (cause) return cause;
    return planActive
      ? 'Two runs failed in a row. Retry once the cause is fixed.'
      : 'Two runs failed in a row.';
  }
  if (job.state === 'needs_you') return 'Waits for your answer to its question';
  if (job.startStatus === 'scheduled') return 'Starts at its scheduled time';
  if (job.startStatus === 'queued') return 'Waits for its turn to start';
  if (job.state === 'running') return 'Working on it now';
  return job.timer?.reason ?? 'Waits for news';
}

/** "Continues tomorrow", or null for a job with no next look or on a paused plan. */
export function continuesText(
  job: Pick<JobView, 'state' | 'timer'>,
  planActive: boolean,
  now: Date,
  timeZone?: string,
) {
  if (!planActive || job.state === 'stuck' || !job.timer) return null;
  return `Continues ${dayText(job.timer.at, now, timeZone)}`;
}

/** How an ended job ended, and when: "All tasks are done", "Finished today". */
export function endedJobText(
  job: Pick<JobView, 'state' | 'stateReason' | 'outcome' | 'endedAt'>,
  now: Date,
  timeZone?: string,
) {
  const verb = job.state === 'done' ? 'Finished' : job.state === 'stopped' ? 'Stopped' : 'Expired';
  const reason =
    job.outcome ??
    (job.state === 'stopped' && job.stateReason === 'stop_rule'
      ? 'Matched a rule that stops the automation'
      : stateReasonText(job)?.replace(/\.$/, '')) ??
    (job.state === 'done'
      ? 'Done'
      : job.state === 'stopped'
        ? 'Stopped'
        : 'Reached its time limit');
  return { reason, when: job.endedAt ? `${verb} ${dayText(job.endedAt, now, timeZone)}` : verb };
}
