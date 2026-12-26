import type {
  CustomerConversationDetail,
  CustomerTrace,
  CustomerTranscript,
} from '@retainer/shared';
import { isPlainObject } from '../views/list-state.js';

type Handoff = Extract<CustomerTrace[number], { type: 'handoff' }>;
type TraceAction = Extract<CustomerTrace[number], { type: 'action' }>;

/** One thing that happened in a conversation, at its moment. */
export type ConversationStep = { key: string; at: string } & (
  | { type: 'said'; role: CustomerTranscript[number]['role']; text: string }
  /** The agent chose not to answer the message before it. */
  | { type: 'no_answer'; reason: string }
  | { type: 'wait'; ms: number }
  | {
      type: 'handoff';
      state: Handoff['state'];
      /** What the backend model answered. */
      text: string;
      ms: number | undefined;
      /** Whether it asked for an action. If not, the agent "checked" nothing. */
      ran: boolean;
    }
  | {
      type: 'action';
      name: string;
      /** Null when the result never came back. */
      outcome: TraceAction['outcome'] | null;
      reason: string | undefined;
      input: Record<string, unknown>;
      output: Record<string, unknown>;
      ms: number | undefined;
      afterCall: boolean;
    }
);

/**
 * A reply slower than this is shown as a wait. People answer each other within
 * a second and the voice model usually within two, so three seconds of quiet
 * is when a caller starts to wonder if the line is still open. Shorter gaps
 * would fill the list, and the transcript's times aren't exact enough for them.
 */
const LONG_WAIT_MS = 3000;

/** An action's input with the names of the people its member handles stand for. */
function withNames(input: Record<string, unknown>, members: Record<string, string> | undefined) {
  if (!members) return input;
  const name = (value: unknown) =>
    typeof value === 'string' && Object.hasOwn(members, value) ? members[value] : value;
  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => [
      key,
      Array.isArray(value) ? value.map(name).join(', ') : name(value),
    ]),
  );
}

const time = (at: string) => Date.parse(at);
const lasted = ({ at, endedAt }: { at: string; endedAt?: string | undefined }) =>
  endedAt ? Math.max(0, time(endedAt) - time(at)) : undefined;

/**
 * The quiet between the customer's last word and the agent's next one. People
 * talk over each other, so it counts from whoever stopped last: an "mm-hm" in
 * the middle of the customer's sentence is not the reply to it.
 */
function longWaits(lines: CustomerTranscript): ConversationStep[] {
  const waits: ConversationStep[] = [];
  let quiet: { from: number; after: 'customer' | 'agent' } | undefined;
  for (const line of lines) {
    const start = time(line.at);
    if (line.role === 'agent' && quiet?.after === 'customer' && start - quiet.from >= LONG_WAIT_MS)
      waits.push({
        type: 'wait',
        key: `wait:${line.at}`,
        at: new Date(quiet.from).toISOString(),
        ms: start - quiet.from,
      });
    // Without an end, nobody knows when the customer stopped, so nothing is measured from there.
    if (line.role === 'customer' && !line.endedAt) {
      quiet = undefined;
      continue;
    }
    const end = line.endedAt ? time(line.endedAt) : start;
    if (!quiet || end >= quiet.from) quiet = { from: end, after: line.role };
  }
  return waits;
}

/** Everything a conversation kept, as one list in time order. */
export function conversationSteps({
  transcript,
  trace,
  actions,
}: Pick<CustomerConversationDetail, 'transcript' | 'trace' | 'actions'>): ConversationStep[] {
  const lines = transcript.toSorted((a, b) => time(a.at) - time(b.at));
  const traced = (trace ?? []).filter((entry) => entry.type === 'action');
  const saved = new Map(actions.map((action) => [action.key, action]));
  const tracedKeys = new Set(traced.map(({ key }) => key));
  const steps: ConversationStep[] = [
    ...lines.flatMap(({ role, text, at, noAnswer }, index): ConversationStep[] => [
      { type: 'said', key: `said:${index}`, at, role, text },
      ...(noAnswer === undefined
        ? []
        : [{ type: 'no_answer' as const, key: `no-answer:${index}`, at, reason: noAnswer }]),
    ]),
    ...longWaits(lines),
    ...(trace ?? [])
      .filter((entry) => entry.type === 'handoff')
      .map(
        (entry): ConversationStep => ({
          type: 'handoff',
          key: `handoff:${entry.id}`,
          at: entry.at,
          state: entry.state,
          text: entry.text,
          ms: lasted(entry),
          ran: traced.some(({ handoff }) => handoff === entry.id),
        }),
      ),
    // Messages and older calls have no trace, so an action without one shows at its own time.
    ...[...traced, ...actions.filter(({ key }) => !tracedKeys.has(key))].map(
      (entry): ConversationStep => {
        const call = saved.get(entry.key);
        const ran = 'type' in entry ? entry : undefined;
        return {
          type: 'action',
          key: `action:${entry.key}`,
          at: entry.at,
          name: entry.name,
          // The server's result can arrive after the call stopped waiting for it.
          outcome: call?.result?.outcome ?? ran?.outcome ?? null,
          reason: call?.result?.reason,
          input: withNames(call?.input ?? {}, call?.members),
          output: call?.result?.output ?? {},
          ms: ran && lasted(ran),
          afterCall: ran?.afterCall ?? false,
        };
      },
    ),
  ];
  return steps.sort((a, b) => time(a.at) - time(b.at));
}

type BriefRecord = {
  handle: string;
  type: string | undefined;
  created: boolean;
  /** Handles of the records it was reached from, such as the child whose visit it is. */
  linkedTo: string[];
  fields: Record<string, unknown>;
};

/**
 * The brief as a person reads it. The server writes a record's handle and its
 * fields as separate entries, and past conversations as a date and a summary.
 * Anything else is kept in `other`, so nothing the agent knew goes unseen.
 */
export function readBrief(brief: unknown[]) {
  const records = new Map<string, BriefRecord>();
  const past: { date: string; summary: string }[] = [];
  const other: unknown[] = [];
  for (const entry of brief) {
    if (!isPlainObject(entry)) other.push(entry);
    else if (typeof entry.record === 'string') {
      const known = records.get(entry.record);
      records.set(entry.record, {
        handle: entry.record,
        type: typeof entry.type === 'string' ? entry.type : known?.type,
        created: entry.created === true || (known?.created ?? false),
        linkedTo: Array.isArray(entry.linkedTo)
          ? entry.linkedTo.map(String)
          : (known?.linkedTo ?? []),
        fields: { ...known?.fields, ...(isPlainObject(entry.fields) ? entry.fields : {}) },
      });
    } else if (typeof entry.date === 'string' && typeof entry.summary === 'string')
      past.push({ date: entry.date, summary: entry.summary });
    else other.push(entry);
  }
  return { records: [...records.values()], past, other };
}

/** `book_visit` or `startsAt` in plain words: "Book visit", "Starts at". */
export function plainName(name: string) {
  const words = name
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replaceAll('_', ' ')
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** "3.4 s" */
export const secondsText = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
