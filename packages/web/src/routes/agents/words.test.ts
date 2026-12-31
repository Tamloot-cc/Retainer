import type { AssignmentSummary } from '@retainer/shared';
import { expect, it } from 'vitest';
import {
  actionLabel,
  actionState,
  actionWords,
  assignmentState,
  assignmentTitle,
  deliveryState,
  firstSentence,
  isBookkeeping,
  needsSomeone,
  nextText,
  reasonText,
  toolLabels,
} from './words.js';

const base: AssignmentSummary = {
  id: 'a',
  agentId: 'agent',
  agentName: 'Visit follow-up',
  kind: 'work',
  state: 'waiting',
  goal: 'Remind Dana.',
  about: null,
  startedAt: '2027-01-04T08:00:00.000Z',
  endedAt: null,
} as unknown as AssignmentSummary;
const nothing = {
  questionsForYou: [],
  flags: { question: false, unknownResult: false, failing: false },
  nextWake: null,
  lastEnding: null,
  onCall: null,
};
const work = (changes: object = {}) =>
  ({ ...base, ...nothing, ...changes }) as unknown as AssignmentSummary;

it('names work by its record, else by its goal', () => {
  expect(assignmentTitle(work({ about: { id: 'r', label: 'Dana Levi' } }))).toBe('Dana Levi');
  expect(assignmentTitle(work())).toBe('Remind Dana.');
});

it('never shows the name of a tool or a code', () => {
  const described = new Map([['book', 'Books the first free slot. Then it writes it down.']]);
  expect(actionLabel({ tool: 'email_send' }, described)).toBe('Email');
  expect(actionLabel({ tool: 'book' }, described)).toBe('Books the first free slot.');
  for (const tool of ['gone_tool', ...Object.keys(toolLabels)])
    expect(actionLabel({ tool }, described)).not.toMatch(/_/);
  for (const tool of ['wait', 'wakeup_set', 'notes_update']) expect(isBookkeeping(tool)).toBe(true);
  for (const tool of ['phone_call', 'email_send', 'book', 'assignment_message'])
    expect(isBookkeeping(tool)).toBe(false);
  expect(firstSentence('No full stop')).toBe('No full stop');
});

it('tells a held, an uncertain and a delivered message apart', () => {
  const send = {
    tool: 'email_send',
    effect: 'send',
    status: 'done',
    held: false,
    delivery: null,
    call: null,
  } as const;
  expect(actionState(send).label).toBe('Sent');
  expect(actionState({ ...send, held: true }).label).toBe('Held back');
  expect(actionState({ ...send, status: 'unknown' }).label).toBe('Result unknown');
  expect(actionState({ ...send, effect: 'write', tool: 'remember' }).label).toBe('Done');
  expect(deliveryState('voicemail').label).toBe('Reached voicemail');
});

it('says a saved field by its label and its option', () => {
  const schema = {
    objects: [
      {
        nameSingular: 'task',
        fields: [
          {
            name: 'status',
            label: 'Status',
            settings: { options: [{ value: 'todo', label: 'To do' }] },
          },
        ],
      },
    ],
  } as never;
  expect(actionWords({ object: 'task', values: { status: 'todo' } }, schema)).toBe('Status: To do');
  // A linked record or a member goes by name.
  const linked = { object: 'task', values: { person: ['p'], owner: 'gone' } };
  expect(actionWords(linked, schema, { p: 'Dana Levi' })).toBe('person: Dana Levi\nowner: gone');
  expect(actionWords({ values: { note: 'constructor' } }, schema)).toBe('note: constructor');
  expect(actionWords({ subject: 'Hi', text: 'See you.' }, schema)).toBe('Hi\nSee you.');
  // A sent email is kept as the mailbox takes it.
  expect(actionWords({ subject: 'Hi', body: 'See you.' }, schema)).toBe('Hi\nSee you.');
  expect(actionWords({ at: 'nine' }, schema)).toBeNull();
});

it('puts work with an open question for the reader among what needs someone', () => {
  const asks = work({
    state: 'needs_you',
    questionsForYou: [{ id: 'q', question: 'When?' }],
    flags: { question: true, unknownResult: false, failing: false },
  });
  expect(needsSomeone(asks)).toBe(true);
  expect(needsSomeone(work())).toBe(false);
  expect(assignmentState(asks).tone).toBe('pending');
  expect(nextText(work({ state: 'done', endedAt: base.startedAt }), new Date(), 'UTC')).toBeNull();
});

it('describes a repair only while the assignment can resume', () => {
  expect(reasonText({ state: 'waiting', reason: 'invalid_stop_rule' })).toContain('resume');
  expect(reasonText({ state: 'expired', reason: 'invalid_stop_rule' })).toContain('take over');
});
