import { assignmentToolInputs } from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import {
  type ContextParts,
  conversationWindow,
  eventFacts,
  renderContext,
  renderEvent,
  tokens,
} from './context.js';
import { modelUsd } from './prices.js';

const at = (day: number) => new Date(Date.UTC(2026, 11, day, 9, 0));
const parts = (changes: Partial<ContextParts> = {}): ContextParts => ({
  assignment: {
    id: 'a-1',
    goal: 'Ask Dana how the visit went.',
    instructions: 'Write in the morning.',
    notes: 'Dana prefers email.',
    lastEnding: { kind: 'wait', text: 'Waiting for Dana.', at: at(2) },
    limits: 'Used so far: 2 of 20 runs.',
  },
  openItems: ['Pending wake-up w-1 at 5 Dec'],
  records: [
    { id: 'r-about', title: 'Dana Levi', text: '{"jobTitle":"Patient"}' },
    { id: 'r-linked', title: 'Acme', text: '{"domain":"acme.com"}' },
  ],
  conversation: conversationWindow(
    [
      { at: at(1), from: 'agent', title: 'Your visit', text: 'How did it go?' },
      { at: at(2), from: 'thread', title: 'Re: your visit', text: 'It went well.' },
    ],
    null,
    'UTC',
  ),
  steps: [],
  events: ['Dana replied on the thread.'],
  now: at(3),
  timeZone: 'UTC',
  ...changes,
});
const order = (text: string, ...needles: string[]) => needles.map((needle) => text.indexOf(needle));

describe('the context of a run', () => {
  it('renders parts 2 to 7 in order', () => {
    const text = renderContext(parts({ steps: ['You called get_record.'] }));
    const positions = order(
      text,
      '## Your assignment',
      'Goal: Ask Dana how the visit went.',
      'Added instructions: Write in the morning.',
      'Your last run ended',
      'Dana prefers email.',
      '## Open items',
      '## Records',
      '### Dana Levi (r-about)',
      '### Acme (r-linked)',
      '## Conversation on the threads you own, oldest first',
      'How did it go?',
      'It went well.',
      '## What you already did in this run',
      '## New events',
      'Dana replied on the thread.',
      'Now: ',
    );
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('names the record it is about without a tool that reads it', () => {
    const { assignment } = parts();
    const about = (label: string | null) =>
      renderContext(
        parts({ assignment: { ...assignment, about: { id: 'r-about', label } }, records: [] }),
      );
    expect(about('Dana Levi')).toContain('It is about the record Dana Levi (r-about).');
    expect(about(null)).toContain('It is about the record r-about.');
    expect(renderContext(parts())).not.toContain('It is about the record');
  });

  it('says a first run is the first, and leaves out what it does not have', () => {
    const base = parts();
    const text = renderContext(
      parts({
        assignment: { ...base.assignment, lastEnding: null, instructions: null, notes: '' },
        openItems: [],
        records: [],
        conversation: conversationWindow([], null, 'UTC'),
      }),
    );
    expect(text).toContain('This is the first run.');
    expect(text).toContain('Your notes:\n(empty)');
    expect(text).not.toContain('Added instructions');
    expect(text).not.toContain('What you already did in this run');
    expect(text).toContain('## Open items\n(none)');
  });

  it('cuts the oldest messages first, and says how many', () => {
    const conversation = Array.from({ length: 10 }, (_, index) => ({
      at: at(index + 1),
      from: 'thread' as const,
      title: null,
      text: `message ${index + 1} ${'x'.repeat(400)}`,
    }));
    // Each message is about 110 tokens: the conversation's share holds three.
    const text = renderContext(
      parts({ conversation: conversationWindow(conversation, null, 'UTC') }),
      { total: 100_000, conversation: 350 },
    );
    expect(text).toContain('7 older message(s) left out for size. Read them with history_read.');
    expect(text).not.toContain('message 7 ');
    for (const kept of [8, 9, 10]) expect(text).toContain(`message ${kept} `);
    // Nothing else was cut for it.
    expect(text).toContain('### Acme (r-linked)');
  });

  it('can advance beyond an oversized first email without silently claiming the whole body', () => {
    const compact = conversationWindow(
      [
        { at: at(1), from: 'thread', title: null, text: 'A'.repeat(256000) },
        { at: at(2), from: 'thread', title: null, text: 'Newest message.' },
      ],
      null,
      'UTC',
    ).compact;
    expect(compact?.cursor.count).toBe(1);
    expect(compact?.input).toContain('cut for size');
    expect(compact?.input.length).toBeLessThan(240000);
  });

  it('keeps a long newest reply word for word even past the target for recent messages', () => {
    const reply = {
      at: at(8),
      from: 'thread' as const,
      title: null,
      text: `${'q'.repeat(64_000)} Correction at the end.`,
    };
    const messages = [
      ...Array.from({ length: 6 }, (_, i) => ({
        ...reply,
        at: at(i + 1),
        text: 'x'.repeat(16_000),
      })),
      reply,
    ];
    const first = conversationWindow(messages, null, 'UTC').compact;
    if (!first) throw new Error('Expected compaction');
    expect(first.cursor.count).toBe(6);
    const saved = { ...first.cursor, text: 'Prior discussion.' };
    const window = conversationWindow(messages, saved, 'UTC');
    expect(window.compact).toBeUndefined();
    expect(renderContext(parts({ conversation: window }))).toContain(reply.text);
    // A summary saved before a chat's sides were told apart still counts.
    const sided = messages.map((message) => ({ ...message, from: 'them' as const }));
    expect(conversationWindow(sided, saved, 'UTC').compact).toBeUndefined();
    expect(
      conversationWindow([{ ...reply, text: 'A'.repeat(256000) }], null, 'UTC').compact,
    ).toBeUndefined();
  });

  it('keeps the entire unread batch, including a long email followed by a short reply', () => {
    const eventId = '11111111-1111-4111-8111-111111111111';
    const incoming = {
      at: at(7),
      from: 'thread' as const,
      title: null,
      eventId,
      text: `${'x'.repeat(64000)} Corrected requirement.`,
    };
    const thread = [
      ...Array.from({ length: 6 }, (_, i) => ({
        ...incoming,
        at: at(i + 1),
        eventId: 'old',
        text: 'a'.repeat(16000),
      })),
      incoming,
      { ...incoming, at: at(8), eventId: 'follow', text: 'Seen this?' },
    ];
    const events = [
      {
        kind: 'message' as const,
        payload: { eventId },
        seq: '1',
        id: 'local',
        received_at: at(7),
        cause: [],
        cause_depth: 0,
      },
    ];
    const first = conversationWindow(thread, null, 'UTC', events);
    if (!first.compact) throw new Error('Expected a long conversation');
    expect(first.compact.cursor.count).toBe(6);
    const saved = { ...first.compact.cursor, text: 'Older reports.' };
    const recent = conversationWindow(thread, saved, 'UTC', events);
    expect(recent.compact).toBeUndefined();
    const prompt = renderContext(parts({ conversation: recent }));
    expect(prompt).toContain(incoming.text);
    expect(prompt).toContain('Seen this?');
    const premature = conversationWindow(thread, null, 'UTC').compact;
    if (!premature) throw new Error('Expected compaction before event delivery');
    expect(
      conversationWindow(thread, { ...premature.cursor, text: 'Outdated history.' }, 'UTC', events)
        .previous,
    ).toBe('');
  });

  it('extends a saved summary only on overflow, and notices a late import at a tied timestamp', () => {
    const thread = Array.from({ length: 310 }, (_, i) => ({
      at: at(1),
      from: 'thread' as const,
      title: null,
      text: `Report ${i}: ${'x'.repeat(430)}`,
    }));
    const first = conversationWindow(thread, null, 'UTC').compact;
    if (!first) throw new Error('Expected a long conversation');
    const summary = { ...first.cursor, text: 'Keep the first instruction.' };
    const reused = conversationWindow(thread, summary, 'UTC');
    expect(reused.compact).toBeUndefined();
    expect(reused.recent[0]).toContain(`Report ${summary.count}:`);
    expect(reused.previous).toContain(summary.text);
    expect(
      conversationWindow([...thread, ...thread.slice(0, 1)], summary, 'UTC').previous,
    ).toContain(summary.text);
    const next = conversationWindow([...thread, ...thread], summary, 'UTC').compact;
    expect(next?.input).toContain(summary.text);
    expect(next?.input).toContain(`Report ${summary.count}:`);
    expect(next?.cursor.count).toBeGreaterThan(summary.count);
    const late = conversationWindow(
      [{ at: at(1), from: 'thread', title: null, text: 'Late arrival.' }, ...thread],
      summary,
      'UTC',
    );
    const corrected = conversationWindow(
      thread.map((item, index) =>
        index === 0 ? { ...item, by: 'You wrote on WhatsApp, not delivered' } : item,
      ),
      summary,
      'UTC',
    );
    expect(corrected.previous).toBe('');
    expect(corrected.compact?.input).toContain('not delivered');
    expect(late.previous).toBe('');
    expect(late.compact?.input).toContain('Late arrival.');
  });

  it('cuts linked records after the messages, the about record last, and never the rest', () => {
    const big = 'y'.repeat(4000);
    const full = parts({
      records: [
        { id: 'r-about', title: 'Dana Levi', text: big },
        { id: 'r-linked', title: 'Acme', text: big },
        { id: 'r-other', title: 'Globex', text: big },
      ],
    });
    const fixed = tokens(
      renderContext(parts({ records: [], conversation: conversationWindow([], null, 'UTC') })),
    );
    // Room for the fixed parts and one record.
    const text = renderContext(full, { total: fixed + 1100, conversation: 30_000 });
    expect(text).toContain('### Dana Levi (r-about)');
    expect(text).not.toContain('### Acme (r-linked)');
    expect(text).toContain('Left out for size: Acme (r-linked), Globex (r-other).');
    // The messages went before any record did.
    expect(text).toContain('2 older message(s) left out for size.');

    // With no room at all, the assignment, open items and new events still stand.
    const least = renderContext(full, { total: 1, conversation: 1 });
    expect(least).toContain('Goal: Ask Dana how the visit went.');
    expect(least).toContain('Dana prefers email.');
    expect(least).toContain('Pending wake-up w-1');
    expect(least).toContain('Dana replied on the thread.');
    expect(least).toContain(
      'Left out for size: Dana Levi (r-about), Acme (r-linked), Globex (r-other).',
    );
  });
});

describe('a watch event', () => {
  const watch = (payload: Record<string, unknown>) =>
    renderEvent(
      {
        seq: '1',
        kind: 'watch',
        payload: { watchId: 'w', recordId: 'r', reason: 'Dana booked.', change: null, ...payload },
        received_at: new Date('2026-01-01T10:00:00Z'),
      },
      'UTC',
    );

  it('says when its condition could not be checked', () => {
    expect(watch({ conditionInvalid: true })).toContain('could not be checked');
    expect(watch({})).not.toContain('could not be checked');
  });
});

describe('an ending', () => {
  const { wait, ask, finish } = assignmentToolInputs;

  it('must say what it waits for, from the four reasons', () => {
    expect(wait.safeParse({ for: 'reply', note: 'Waiting for Dana.' }).success).toBe(true);
    expect(wait.safeParse({ for: 'a while', note: 'Later.' }).success).toBe(false);
    expect(wait.safeParse({ for: 'reply' }).success).toBe(false);
    expect(wait.safeParse({ for: 'reply', note: '  ' }).success).toBe(false);
  });

  it('asks one question, with options and a member if it names them', () => {
    expect(ask.safeParse({ question: 'Offer a visit?' }).success).toBe(true);
    expect(ask.safeParse({ question: 'Offer a visit?', options: ['Yes', 'No'] }).success).toBe(
      true,
    );
    expect(ask.safeParse({ question: 'Offer a visit?', options: [] }).success).toBe(false);
    expect(ask.safeParse({ question: 'Offer a visit?', to: 'Ada' }).success).toBe(false);
    expect(ask.safeParse({ question: '' }).success).toBe(false);
  });

  it('finishes with an outcome and nothing else', () => {
    expect(finish.safeParse({ outcome: 'Dana is happy.' }).success).toBe(true);
    expect(finish.safeParse({}).success).toBe(false);
    expect(finish.safeParse({ outcome: 'Done.', state: 'done' }).success).toBe(false);
  });
});

describe('what a model answer costs', () => {
  it('adds the provider search charge to tokens', () => {
    expect(modelUsd({ webSearches: 3 }, 'unknown')).toBe(0.03);
  });

  it('prices plain input, output, cache reads and cache writes apart', () => {
    expect(
      modelUsd(
        {
          model: 'anthropic/claude-sonnet-5-6',
          inputTokens: 1_000_000,
          outputTokens: 100_000,
          cacheReadTokens: 1_000_000,
          cacheWriteTokens: 1_000_000,
        },
        'anthropic/claude-sonnet-5-6',
      ),
    ).toBe(2 + 1 + 0.1 + 2.5);
    expect(modelUsd(undefined, 'anthropic/claude-sonnet-5-6')).toBe(0);
  });

  it('counts cache reads and writes toward the Haiku long prompt threshold', () => {
    const model = 'anthropic/claude-haiku-5-5';
    const usage = {
      inputTokens: 80_000,
      cacheReadTokens: 10_000,
      cacheWriteTokens: 10_000,
      outputTokens: 10_000,
    };
    expect(modelUsd(usage, model)).toBe(0.01435);
    expect(modelUsd({ ...usage, inputTokens: 82_000 }, model)).toBe(0.07275);
    expect(modelUsd({ inputTokens: 150_000, outputTokens: 10_000 }, model)).toBe(0.1);
  });

  it('charges only the one-hour share of cache writes at double the input price', () => {
    expect(
      modelUsd(
        { cacheWriteTokens: 30_000, cacheWrite1hTokens: 20_000 },
        'anthropic/claude-sonnet-5-6',
      ),
    ).toBe(0.105);
  });

  it('prices a model it does not know as the dearest', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 0 };
    expect(modelUsd({ ...usage, model: 'anthropic/some-new-model' }, 'x')).toBe(8);
  });
});

describe('eventFacts', () => {
  const facts = (kind: string, payload: Record<string, unknown>) =>
    eventFacts({ kind, payload } as Parameters<typeof eventFacts>[0]);

  it('says on which side and channel a call was', () => {
    const call = { callId: 'c', from: '+1', to: '+2', summary: 'Asked for a visit.', reason: 'x' };
    expect(facts('call', { ...call, direction: 'inbound' })).toMatchObject({
      channel: 'phone',
      direction: 'in',
      number: '+1',
      callId: 'c',
      text: 'Asked for a visit.',
    });
    expect(facts('call', { ...call, direction: 'outbound' })).toMatchObject({
      channel: 'phone',
      direction: 'out',
      number: '+2',
    });
  });

  it('tells a teammate’s message and an email from a message of the person', () => {
    const message = { channel: 'whatsapp', from: '+1', text: 'Hi' };
    expect(facts('message', message)).toMatchObject({ channel: 'whatsapp', teammate: false });
    expect(facts('message', { ...message, teammate: { id: 'u', name: 'Ann' } })).toMatchObject({
      channel: 'whatsapp',
      teammate: true,
    });
    expect(facts('start', { trigger: { name: 'mail' }, email: { eventId: 'e' } })).toMatchObject({
      channel: 'email',
      emailId: 'e',
    });
    expect(facts('message', { eventId: 'e' })).toMatchObject({
      channel: 'email',
      emailId: 'e',
      direction: 'in',
      number: null,
      text: null,
    });
  });

  it('knows an answer over WhatsApp, one in the app, and a message that did not arrive', () => {
    const answer = { questionId: 'q', answer: 'Yes', by: { type: 'user', id: 'u', name: 'Ann' } };
    expect(facts('answer', { ...answer, channel: 'whatsapp', from: '+1' })).toMatchObject({
      channel: 'whatsapp',
      direction: 'in',
      number: '+1',
      teammate: true,
      text: 'Yes',
    });
    expect(facts('answer', answer)).toMatchObject({ channel: null, number: null, teammate: true });
    expect(facts('whatsapp_failure', { to: '+2', reason: 'undelivered' })).toMatchObject({
      channel: 'whatsapp',
      direction: 'out',
      number: '+2',
      teammate: false,
      text: 'undelivered',
    });
  });

  it('leaves out nothing an event came with', () => {
    expect(facts('call', { callId: 'c', from: '+1', to: '+2', outcome: 'missed' })).toMatchObject({
      number: '+1',
      text: null,
      data: { callId: 'c', from: '+1', to: '+2', outcome: 'missed' },
    });
  });

  it('keeps the outcome of a call whatever its length', () => {
    const transcript = Array.from({ length: 300 }, () => ({ text: 'x'.repeat(100) }));
    const call = { callId: 'c', from: '+1', to: '+2', outcome: 'answered' };
    expect(facts('call', { ...call, transcript })).toMatchObject({ callId: 'c', data: call });
  });

  it('says when the end of a text is missing', () => {
    const note = (text: string) => facts('note', { text });
    expect(note('Short.')).toMatchObject({ text: 'Short.', truncated: false });
    expect(note('x'.repeat(20_001))).toMatchObject({ text: 'x'.repeat(20_000), truncated: true });
    expect(note(`See https://example.com/p/${'k'.repeat(43)}`)).toMatchObject({
      text: 'See https://example.com/p/…',
      truncated: false,
    });
  });

  it('gives a note no channel, whatever its words say', () => {
    expect(facts('note', { text: 'A phone call from +1 started it.' })).toMatchObject({
      event: 'note',
      channel: null,
      direction: null,
      number: null,
    });
  });
});
