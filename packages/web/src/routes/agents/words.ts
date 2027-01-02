import type { I18n, MessageDescriptor } from '@lingui/core';
import { msg, plural, t } from '@lingui/core/macro';
import {
  AGENT_SEND_TOOLS,
  AGENT_WRITE_TOOLS,
  type AgentCatalogTool,
  type AgentChannel,
  type AgentConversationState,
  type AgentDefinition,
  type AgentTriggerStatus,
  type AssignmentAction,
  type AssignmentRun,
  type AssignmentSummary,
  agentCodeUses,
  assignmentToolInputs,
  type CustomerOutcome,
  type SchemaDescription,
} from '@retainer/shared';
import { formatFor, isolate } from '../../locales/format.js';
import { englishI18n } from '../../locales/i18n.js';
import type { BadgeTone } from '../../ui/index.js';
import { type JobObjects, startText, whenText } from '../jobs/plain.js';

export const isLiveAssignment = ({ state }: Pick<AssignmentSummary, 'state'>) =>
  state === 'running' || state === 'waiting' || state === 'needs_you';

/** Whether someone has to do something before it can go on, or to know what it did. */
export const needsSomeone = ({ flags }: Pick<AssignmentSummary, 'flags'>) =>
  flags.question || flags.unknownResult || flags.failing;

/** What the work is called: the record it is about, else what it was asked to do. */
export const assignmentTitle = (
  { about, goal }: Pick<AssignmentSummary, 'about' | 'goal'>,
  i18n: I18n = englishI18n(),
) => about?.label || goal || t(i18n)`Untitled work`;

export function assignmentState(
  assignment: Pick<AssignmentSummary, 'state' | 'flags' | 'questionsForYou' | 'onCall'>,
  i18n: I18n = englishI18n(),
): { label: string; tone: BadgeTone } {
  const { state, flags } = assignment;
  if (assignment.questionsForYou.length) return { label: t(i18n)`Needs you`, tone: 'pending' };
  if (flags.question) return { label: t(i18n)`Waiting for an answer`, tone: 'pending' };
  if (flags.unknownResult) return { label: t(i18n)`Something to check`, tone: 'pending' };
  if (flags.failing) return { label: t(i18n)`Last run failed`, tone: 'error' };
  if (assignment.onCall) return { label: t(i18n)`On a call`, tone: 'success' };
  if (state === 'running') return { label: t(i18n)`Working`, tone: 'quiet' };
  if (state === 'done') return { label: t(i18n)`Done`, tone: 'quiet' };
  if (state === 'stopped') return { label: t(i18n)`Stopped`, tone: 'neutral' };
  if (state === 'expired') return { label: t(i18n)`Ended early`, tone: 'neutral' };
  return { label: t(i18n)`Waiting`, tone: 'quiet' };
}

const waitWords: Record<string, MessageDescriptor> = {
  reply: msg`Waiting for a reply`,
  answer: msg`Waiting for an answer`,
  watch: msg`Waiting for a record to change`,
  call: msg`Waiting for a call to end`,
  routine: msg`Waiting for its own routine`,
};

/** What moves it on: a time, a reply, an answer. Null when nothing is known to. */
export function nextText(
  assignment: Pick<AssignmentSummary, 'state' | 'nextWake' | 'lastEnding' | 'onCall'>,
  now: Date,
  timeZone?: string,
  i18n: I18n = englishI18n(),
) {
  if (!isLiveAssignment(assignment) || assignment.state === 'running' || assignment.onCall)
    return null;
  const { nextWake, lastEnding } = assignment;
  const wait = waitWords[lastEnding?.waitsFor ?? ''];
  if (!nextWake) return wait ? i18n._(wait) : null;
  const when = whenText(nextWake.at, now, timeZone, i18n, false);
  // A reply can come first, and the time is only for when none does.
  return wait ? `${i18n._(wait)} · ${t(i18n)`Continues ${when}`}` : t(i18n)`Continues ${when}`;
}

const reasonWords: Record<string, MessageDescriptor> = {
  invalid_stop_rule: msg`Fix the agent’s stop rule to resume this work.`,
  model_budget: msg`The model budget ran out. Check the conversation and take over.`,
  stop_rule: msg`Its record matches the stop rule.`,
  person_stopped: msg`Stopped on request.`,
  agent_archived: msg`Its agent was archived.`,
  plan_retired: msg`Its agent was archived.`,
  focus_deleted: msg`Its record was deleted.`,
  focus_merged_into_active_job: msg`Its record was merged into one that already had work in progress.`,
  time_limit: msg`It reached its time limit.`,
  run_limit: msg`It used all its runs.`,
  limit_reached: msg`It reached one of its limits.`,
  final_window_expired: msg`Its last run did not finish in time.`,
  job_authority_lost: msg`It lost access to an account or record it needs.`,
};

/** Why it ended, or what its last run failed with. Codes stay out of it. */
export function reasonText(
  { state, reason }: Pick<AssignmentSummary, 'state' | 'reason'>,
  i18n: I18n = englishI18n(),
) {
  if (reason === 'invalid_stop_rule' && state === 'expired')
    return t(
      i18n,
    )`The work expired while its stop rule was broken. Check the conversation and take over.`;
  const known = reason ? reasonWords[reason] : undefined;
  if (known) return i18n._(known);
  return reason && isLiveAssignment({ state })
    ? t(i18n)`Its last run failed. It tries again.`
    : null;
}

/** The last thing there is to say about it, in its own words where it has them. */
export const lastLine = (assignment: AssignmentSummary, i18n: I18n = englishI18n()) =>
  assignment.outcome || reasonText(assignment, i18n) || assignment.lastEnding?.text;

/** What starts an agent's work, as a title and a sentence, like the Jobs screens say it. */
export function agentTriggerText(
  trigger: Pick<AgentTriggerStatus, 'on' | 'do' | 'key'>,
  objects: JobObjects,
  i18n: I18n = englishI18n(),
): { title: string; text: string | null } {
  const { on, key } = trigger;
  if (on.kind === 'email')
    return {
      title: t(i18n)`An email arrives`,
      text: t(i18n)`Replies go to the work that is already open.`,
    };
  if (on.kind === 'whatsapp')
    return {
      title: t(i18n)`A WhatsApp message arrives`,
      text: t(i18n)`Messages from the same person go to the work that is already open.`,
    };
  if (on.kind === 'phone')
    return {
      title: t(i18n)`Someone calls`,
      text: t(i18n)`Calls from the same person go to the work that is already open.`,
    };
  if (on.kind === 'schedule' && !on.records)
    return {
      ...startText(on, objects, 'start', undefined, i18n),
      ...(key === 'trigger' && { text: t(i18n)`Goes on with the same work each time.` }),
    };
  if (on.kind === 'schedule')
    return startText({ ...on, records: on.records }, objects, 'start', undefined, i18n);
  return startText(on, objects, 'start', key === 'record' ? 'record' : 'occurrence', i18n);
}

const blockedWords: Record<string, MessageDescriptor> = {
  member_access_lost: msg`The person it works for can no longer edit this workspace. Have someone who can save the agent again.`,
};
export const blockedTriggerText = (code: string | undefined, i18n: I18n = englishI18n()) =>
  i18n._(
    blockedWords[code ?? ''] ?? msg`It can’t start work this way. Save the agent again to retry.`,
  );

/** What each tool of a definition lets the agent do. */
export const toolLabels: Record<AgentCatalogTool, MessageDescriptor> = {
  describe_schema: msg`See how records are set up`,
  search: msg`Search the workspace`,
  query_records: msg`Look through records`,
  get_context: msg`Read a record and its history`,
  get_timeline: msg`Read a record’s timeline`,
  get_event_content: msg`Read emails, calls and notes`,
  upsert_record: msg`Add and change records`,
  remember: msg`Save facts`,
  log_event: msg`Log activity`,
  link_event: msg`Link activity to records`,
  email_send: msg`Send emails`,
  email_reply: msg`Reply to emails`,
  whatsapp_send: msg`Send WhatsApp messages`,
  whatsapp_template_send: msg`Send approved WhatsApp templates`,
  phone_call: msg`Make phone calls`,
  page_link: msg`Give links to published pages`,
  get_record: msg`Read a record`,
  aggregate_records: msg`Summarize records`,
  list_members: msg`List workspace members`,
  list_views: msg`List saved views`,
  get_guide: msg`Read a Retainer guide`,
  upsert_records: msg`Save several records`,
  web_search: msg`Search the web`,
  web_fetch: msg`Read a web page`,
  get_calendar: msg`See when people are busy`,
};

/** Whether a tool looks something up, changes the workspace, or reaches people. */
export function toolKind(tool: AgentCatalogTool): 'reads' | 'changes' | 'reaches' {
  const among = (tools: readonly string[]) => tools.includes(tool);
  return among(AGENT_SEND_TOOLS) ? 'reaches' : among(AGENT_WRITE_TOOLS) ? 'changes' : 'reads';
}

/** Whether the agent can use a tool, itself or only through its code. */
const uses = ({ tools, code }: AgentDefinition, tool: AgentCatalogTool) =>
  tools.includes(tool) || agentCodeUses(code, tool);

export const missingAddressText = (channel: AgentChannel, i18n: I18n = englishI18n()) =>
  channel === 'email' ? t(i18n)`Its mailbox is missing` : t(i18n)`Its number is missing`;

/** What it does in a channel: "Writes and answers". Null when it does nothing there. */
export function channelDoes(
  definition: AgentDefinition,
  channel: AgentChannel,
  i18n: I18n = englishI18n(),
) {
  const incoming = !!definition.triggers?.some(({ on }) => on.kind === channel);
  if (channel === 'phone') {
    if (!uses(definition, 'phone_call')) return incoming ? t(i18n)`Answers` : null;
    return incoming
      ? t(i18n)({ message: 'Calls and answers', context: 'An agent in a channel' })
      : t(i18n)({ message: 'Calls', context: 'An agent in a channel' });
  }
  // On WhatsApp only a template can open a conversation. Free text is for answering one.
  const first = uses(definition, channel === 'email' ? 'email_send' : 'whatsapp_template_send');
  const answers = uses(definition, channel === 'email' ? 'email_reply' : 'whatsapp_send');
  if (first)
    return answers || incoming
      ? t(i18n)({ message: 'Writes and answers', context: 'An agent in a channel' })
      : t(i18n)({ message: 'Writes first', context: 'An agent in a channel' });
  if (answers) return t(i18n)`Answers`;
  // A message can start work that writes nothing back.
  return incoming ? t(i18n)`Only receives` : null;
}

const actionNames: Record<string, MessageDescriptor> = {
  email_send: msg`Email`,
  email_reply: msg`Email reply`,
  whatsapp_send: msg`WhatsApp message`,
  whatsapp_template_send: msg`WhatsApp template`,
  phone_call: msg`Phone call`,
  upsert_record: msg`Record change`,
  remember: msg`Fact`,
  log_event: msg`Logged activity`,
  link_event: msg`Linked activity`,
  post_update: msg`Posted update`,
  assignment_message: msg`Message to other work`,
  assignment_start: msg`New work`,
};

/** Its bookkeeping: notes, wake-ups and how a run ended, which its own line says. */
export const isBookkeeping = (tool: string) =>
  Object.hasOwn(assignmentToolInputs, tool) && !actionNames[tool];

/** The first sentence of what a tool's maker wrote about it. */
export const firstSentence = (text: string) => /^[\s\S]*?[.!?](?=\s|$)/.exec(text)?.[0] ?? text;

/** What an action was, without its tool's name. `described` has the agent's own tools. */
export function actionLabel(
  { tool, step }: Pick<AssignmentAction, 'tool'> & Partial<Pick<AssignmentAction, 'step'>>,
  described: ReadonlyMap<string, string>,
  i18n: I18n = englishI18n(),
) {
  const own = described.get(tool);
  const known = actionNames[tool] ?? toolLabels[tool as AgentCatalogTool];
  if (known) return i18n._(known);
  if (own) return firstSentence(own);
  return step ? t(i18n)`A step of its code` : t(i18n)`Another action`;
}

const leaves = (value: unknown): string[] =>
  value === null || value === undefined || value === ''
    ? []
    : typeof value === 'object'
      ? Object.values(value).flatMap(leaves)
      : [String(value)];

/**
 * The words of what was written, said or saved, a saved field by its label
 * and a linked record or member by its name.
 * Null for a tool that has none of these.
 */
export function actionWords(
  input: unknown,
  schema: Pick<SchemaDescription, 'objects'>,
  names: Record<string, string> = {},
): string | null {
  if (!input || typeof input !== 'object') return null;
  const given = input as Record<string, unknown>;
  const written = [
    'subject',
    'title',
    'text',
    'body',
    'opening',
    'brief',
    'summary',
    'goal',
  ].flatMap((name) => (typeof given[name] === 'string' && given[name] ? [given[name]] : []));
  if (written.length) return written.join('\n');
  const { values } = given;
  if (!values || typeof values !== 'object') return null;
  const object = schema.objects.find(({ nameSingular }) => nameSingular === given.object);
  const saved = Object.entries(values).map(([name, value]) => {
    const field = object?.fields.find((entry) => entry.name === name);
    const parts = leaves(value).map(
      (part) =>
        field?.settings.options?.find((option) => option.value === part)?.label ??
        (Object.hasOwn(names, part) ? names[part] : part),
    );
    return `${field?.label ?? name}: ${parts.join(' ') || '–'}`;
  });
  return saved.join('\n') || null;
}

const sends = ({ tool, effect }: Pick<AssignmentAction, 'tool' | 'effect'>) =>
  effect === 'send' && tool !== 'phone_call';

export function actionState(
  action: Pick<AssignmentAction, 'tool' | 'effect' | 'status' | 'held' | 'delivery' | 'call'>,
  i18n: I18n = englishI18n(),
): { label: string; tone: BadgeTone } {
  if (action.held) return { label: t(i18n)`Held back`, tone: 'neutral' };
  if (action.status === 'unknown') return { label: t(i18n)`Result unknown`, tone: 'pending' };
  if (action.status === 'failed') return { label: t(i18n)`Failed`, tone: 'error' };
  if (action.delivery) return deliveryState(action.delivery.status, i18n);
  if (action.call?.outcome) return deliveryState(action.call.outcome, i18n);
  if (action.status === 'pending') return { label: t(i18n)`In progress`, tone: 'quiet' };
  return { label: sends(action) ? t(i18n)`Sent` : t(i18n)`Done`, tone: 'quiet' };
}

const callWords: Record<CustomerOutcome, MessageDescriptor> = {
  answered: msg`Answered`,
  abandoned: msg`Hung up early`,
  no_answer: msg`No answer`,
  busy: msg`Busy`,
  voicemail: msg`Reached voicemail`,
  canceled: msg`Cancelled`,
  missed: msg`Missed`,
  failed: msg`Failed`,
  no_answer_needed: msg`No answer needed`,
};

/** How far a message got, or how a call ended or stands. */
export function deliveryState(
  state: AgentConversationState,
  i18n: I18n = englishI18n(),
): { label: string; tone: BadgeTone } {
  switch (state) {
    case 'accepted':
    case 'sent':
      return { label: t(i18n)`Sent`, tone: 'quiet' };
    case 'delivered':
      return { label: t(i18n)`Delivered`, tone: 'quiet' };
    case 'read':
      return { label: t(i18n)({ message: 'Read', context: 'A message was read' }), tone: 'quiet' };
    case 'unknown':
      return { label: t(i18n)`May not have been sent`, tone: 'pending' };
    case 'ringing':
      return { label: t(i18n)`Ringing`, tone: 'success' };
    case 'open':
      return { label: t(i18n)`On a call`, tone: 'success' };
    default:
      return {
        label: i18n._(callWords[state]),
        tone: state === 'failed' ? 'error' : 'quiet',
      };
  }
}

/** What a run was, when it is not simply the model's turn. */
export function runTitle({ kind, call, routine }: AssignmentRun, i18n: I18n = englishI18n()) {
  if (kind === 'call') {
    const who = call?.person ? isolate(call.person) : null;
    if (call?.direction === 'outbound')
      return who ? t(i18n)`Called ${who}` : t(i18n)`Placed a call`;
    return who ? t(i18n)`Call from ${who}` : t(i18n)`Someone called`;
  }
  return routine ? t(i18n)`Ran its own code` : t(i18n)`Worked on it`;
}

export function runFailureText(code: string, i18n: I18n = englishI18n()) {
  const known = reasonWords[code];
  if (known) return i18n._(known);
  if (code === 'run_no_ending') return t(i18n)`It stopped without saying what comes next.`;
  if (code === 'timed_out') return t(i18n)`It took too long.`;
  return t(i18n)`Something went wrong in this run.`;
}

const number = (value: number, i18n: I18n) => formatFor(i18n).number(value);
export const daysText = (days: number, i18n: I18n = englishI18n()) =>
  t(i18n)`${plural(days, { one: '# day', other: '# days' })}`;
/** "3 of 40". */
export const usedText = (used: number, limit: number, i18n: I18n = englishI18n()) =>
  t(i18n)`${number(used, i18n)} of ${number(limit, i18n)}`;
export const workingText = (count: number, i18n: I18n = englishI18n()) =>
  t(i18n)`${plural(count, { one: '# working', other: '# working' })}`;
export const needText = (count: number, i18n: I18n = englishI18n()) =>
  t(i18n)`${plural(count, { one: '# needs someone', other: '# need someone' })}`;
