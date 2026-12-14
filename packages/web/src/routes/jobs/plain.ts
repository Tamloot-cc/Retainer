import { cronFields } from '@retainer/extension';
import {
  type CustomerOutcome,
  JOB_SWEEP_DEFAULT_STARTS,
  type JobActionView,
  type JobCapabilities,
  type JobGrantCeiling,
  type JobLimits,
  type JobPlanRules,
  type JobRecordFilter,
  type JobReenter,
  type JobRunView,
  type JobTriggerSource,
  type ObjectView,
  type SchemaDescription,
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
 * A five-field cron in plain words, such as "Sun–Thu at 09:00". Shapes it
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

/** "1 job", "3 jobs". */
export const count = (value: number, noun: string) => `${value} ${noun}${value === 1 ? '' : 's'}`;

/** What a send is called on this plan: an email when every send tool is Gmail, a call when it only calls. */
export function sendNoun(grant: Pick<JobGrantCeiling, 'tools' | 'calls' | 'messages'>) {
  const sends = grant.tools.filter(({ effectClass }) => effectClass === 'send');
  if (grant.calls) return sends.length || grant.messages ? 'message or call' : 'call';
  if (grant.messages) return sends.length ? 'message' : 'WhatsApp message';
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

/** Who may get a second job, in words. */
export function reenterText(reenter: JobReenter, who: string) {
  if (reenter === 'never') return `A ${who} gets one job from this plan, never a second.`;
  if (reenter === 'always') return `A ${who} can get a new job any time after the last one ends.`;
  return `A ${who} can get a new job ${days(reenter.afterDays)} after the last one ended.`;
}

/**
 * A trigger in plain words: when it acts, on which records, and what it
 * does. A sweep reads "For each … that matches", never "sweep".
 */
export function triggerText(
  source: JobTriggerSource,
  objects: JobObjects,
  mode = 'start',
  keyMode?: 'occurrence' | 'record',
) {
  if (source.kind === 'inbound_call') return [automationCopy().afterAnsweredCall];
  if (source.kind === 'schedule') {
    const when = scheduleText(source.cron);
    const sweep = source.records;
    if (!sweep) return [`${when}: starts one job each time.`];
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
    const each = filter
      ? `for each ${noun(matched)} that matches: ${filter}`
      : `for each ${noun(matched)}`;
    const one = sweep.focusField
      ? `one job for the ${noun(matched)}’s ${who}`
      : `one job for each ${who}`;
    return [
      `${when}, ${each}: ${one}.`,
      `It skips a ${who} that already has a live job.`,
      reenterText(sweep.reenter, who),
      `At most ${sweep.maxStarts ?? JOB_SWEEP_DEFAULT_STARTS} new jobs each time.`,
    ];
  }
  const object = objects.get(source.objectTypeId)?.view;
  if (source.kind === 'record_event') {
    const event = noun(object, 'event');
    if (!source.focus)
      return [
        mode === 'start'
          ? `A new ${event} starts a job.`
          : `A new ${event} about a record wakes that record’s live job.`,
      ];
    const who = noun(objects.get(source.focus.objectTypeId)?.view);
    const filter = filterText(objects, source.focus.objectTypeId, source.focus.filter);
    const about = filter ? `a ${who} that matches: ${filter},` : `a ${who}`;
    return [
      mode === 'start'
        ? `A new ${event} about ${about} joins the ${who}’s live job, or starts one.`
        : `A new ${event} about ${about} wakes the ${who}’s live job.`,
    ];
  }
  const what = noun(object);
  const filter = filterText(objects, source.objectTypeId, source.filter);
  let when: string;
  if (source.fieldKey && source.enteredValue !== undefined) {
    const entered = enteredText(objects, source.objectTypeId, source.fieldKey, source.enteredValue);
    when = `When a ${what}’s ${entered.field} becomes ${entered.value}`;
  } else
    when = source.operation === 'create' ? `When a ${what} is created` : `When a ${what} changes`;
  const does =
    mode !== 'start'
      ? `it wakes the ${what}’s live job`
      : keyMode === 'occurrence'
        ? `a new job each time, even while the ${what} has one`
        : `one job for the ${what}`;
  return [`${when}${filter ? ` and matches: ${filter}` : ''}: ${does}.`];
}

const hours = (count: number) =>
  count % 24 === 0 ? days(count / 24) : `${count} hour${count === 1 ? '' : 's'}`;

/** A version's rules in words: when a job stops, and the gap between messages. */
export function rulesText(
  rules: JobPlanRules | null | undefined,
  objects: JobObjects,
  sendNoun: string | null = 'message',
) {
  const lines: string[] = [];
  const stop = rules?.stopWhen;
  if (stop) {
    const who = noun(objects.get(stop.objectTypeId)?.view);
    const filter = filterText(objects, stop.objectTypeId, stop.filter) ?? 'always';
    lines.push(`A job stops, and none starts, when its ${who} matches: ${filter}.`);
  }
  if (rules?.sendGapHours) {
    const what = sendNoun ?? 'message';
    lines.push(
      `At least ${hours(rules.sendGapHours)} between ${what}s it sends on its own. An answer to a reply goes out at once.`,
    );
  }
  return lines;
}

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
  return text.charAt(0).toUpperCase() + text.slice(1);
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
  gmail_send_email: 'Send an email',
  'calls.place': 'Call a person',
  'whatsapp.send': 'Send a WhatsApp template',
  google_calendar_create_event: 'Book a calendar entry',
  'records.patch': 'Update a record',
  'records.upsert': 'Save a record',
  'records.remember': 'Remember a fact',
};

/** What an action asked to do, in words: known operations by name, the rest by their tool's label. */
export function actionText(
  action: Pick<JobActionView, 'operation' | 'effectClass'>,
  tools: readonly { operation: string; label: string }[] = [],
) {
  const known = operationWords[action.operation];
  if (known) return known;
  const tool = tools.find(({ operation }) => operation === action.operation)?.label;
  if (tool) return tool;
  return action.effectClass === 'send'
    ? 'Send a message'
    : action.effectClass === 'write'
      ? 'Make a change'
      : 'Ask the model';
}

const reasonWords: Record<string, string> = {
  stop_rule: 'Its record matches the plan’s stop rule.',
  person_stopped: 'A person stopped it.',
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
