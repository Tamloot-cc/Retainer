import { expect, it } from 'vitest';
import { checkNotesAnswer, NotesFailure, type NotesKeys, notesTranscript } from './notes-answer.js';
import { eliminateSpeaker, nameFromTimeline } from './notes-context.js';
import { notesMessage } from './notes-model.js';

const keys: NotesKeys = {
  records: { p1: 'record' },
  guests: {},
  facts: {},
  named: {},
  recorder: null,
};

it('keeps the opening and end of a long recording without splitting a turn', () => {
  const turns = Array.from({ length: 5 }, (_, index) => ({
    speaker: 'speaker_0',
    startMs: index * 1000,
    text: `turn ${index}\n${'a'.repeat(200_000)}`,
  }));
  const transcript = notesTranscript(turns);
  expect(transcript.truncated).toBe(true);
  expect(transcript.turns).toEqual([turns[0], turns[1], turns[3], turns[4]]);
  expect(transcript.text.length).toBeLessThanOrEqual(1_000_000);
  expect(transcript.text).not.toContain('turn 2');
});

it('keeps both ends of an oversized speaker turn and validates quotes only in those excerpts', () => {
  const opening = 'We opened with a proposal.';
  const omitted = 'This was in the omitted middle.';
  const closing = 'The decision was to launch in June.';
  const transcript = notesTranscript([
    {
      speaker: 'speaker_0',
      startMs: 0,
      text: `${opening} ${'a'.repeat(550_000)} ${omitted} ${'b'.repeat(550_000)} ${closing}`,
    },
  ]);
  expect(transcript.truncated).toBe(true);
  expect(transcript.text.length).toBeLessThanOrEqual(1_000_000);
  expect(transcript.text).toContain(opening);
  expect(transcript.text).toContain(closing);
  expect(transcript.text).not.toContain(omitted);
  const checked = checkNotesAnswer(
    {
      notes: 'Launch in June.',
      facts: [
        { about: 'workspace', text: 'Launch is in June.', quote: closing, replaces: null },
        { about: 'workspace', text: 'The proposal was discussed.', quote: omitted, replaces: null },
      ],
    },
    keys,
    transcript,
  );
  expect(checked.facts.map(({ quote }) => quote)).toEqual([closing, null]);
});

it('keeps independent answer items, clears unsupported quotes, and enforces fact counts', () => {
  const transcript = notesTranscript([
    { speaker: 'speaker_0', startMs: 0, text: 'Launch in June.' },
    { speaker: 'speaker_1', startMs: 1000, text: 'אני אמיר שקד.' },
  ]);
  expect(() => checkNotesAnswer({ notes: '' }, keys, transcript)).toThrow(NotesFailure);
  const result = checkNotesAnswer(
    {
      notes: 'Launch in June.',
      speakers: [
        { person: 'p1', label: 'speaker_0', sure: true },
        { person: 'p2', label: 'speaker_4', sure: true },
        { person: 'אמיר שקד', label: 'speaker_1', sure: true },
        { person: 'p1', label: 'speaker_1', sure: false },
      ],
      facts: [
        {
          about: 'workspace',
          text: 'Launch is in June.',
          quote: 'Launch in June.',
          replaces: null,
        },
        {
          about: 'workspace',
          text: 'There is a launch plan.',
          quote: 'Made up quote.',
          replaces: null,
        },
        { about: 'workspace', text: 'Over the cap.', quote: null, replaces: null },
        { about: 'me', text: 'A private fact.', quote: null, replaces: null },
        { about: 'p1', text: 'An invalid replacement.', quote: null, replaces: 'f24' },
      ],
    },
    keys,
    transcript,
  );
  expect(result.facts.map(({ quote }) => quote)).toEqual(['Launch in June.', null]);
  expect(result.speakers).toEqual([{ person: 'p1', label: 'speaker_0', sure: true }]);
});

it('names the second speaker only with attendance evidence and one already named speaker', () => {
  const turns = [{ speaker: 'speaker_0' }, { speaker: 'speaker_1' }];
  const people = new Map([
    ['p1', 'Dana'],
    ['p2', 'Noa'],
  ]);
  const named = { speaker_0: 'p1' };
  expect(eliminateSpeaker(turns, ['Dana', 'Noa'], people, named)).toEqual({ speaker_1: 'p2' });
  expect(eliminateSpeaker(turns, ['Dana', 'Unknown colleague'], people, named)).toEqual({});
  expect(eliminateSpeaker(turns, [], people, named)).toEqual({});
});

it('uses the spoken name when a calendar guest has a blank name', () => {
  const guest = { guest: 'g1', name: 'Riley Smith', tookPart: true, company: null };
  const result = checkNotesAnswer(
    { notes: 'Launch in June.', people: [guest] },
    { ...keys, guests: { g1: 'riley@example.test' }, guestNames: { g1: '  ' } },
    notesTranscript([{ speaker: 'speaker_0', startMs: 0, text: 'I am Riley Smith.' }]),
  );
  expect(result.people).toEqual([guest]);
});

it('uses Recall time overlap and leaves diarization with conflicting names unassigned', () => {
  const row = {
    turns: [
      { speaker: 'speaker_0', startMs: 0, text: 'Hello' },
      { speaker: 'speaker_1', startMs: 1000, text: 'Hey' },
    ],
    duration_ms: 2000,
    provider_speaker_timeline: [
      { participantId: 1, startMs: 10, endMs: 990, host: true, name: 'Dana' },
      { participantId: 2, startMs: 1100, endMs: 1700, host: false, name: 'Noa' },
    ],
  };
  expect(
    nameFromTimeline(
      row,
      new Map([
        ['recorder', 'Dana'],
        ['p1', 'Noa'],
      ]),
    ),
  ).toEqual({
    speaker_0: 'recorder',
    speaker_1: 'p1',
  });
  expect(
    nameFromTimeline(
      row,
      new Map([
        ['recorder', 'Dana'],
        ['p1', 'Noa'],
        ['p2', 'Noa'],
      ]),
    ),
  ).toEqual({
    speaker_0: 'recorder',
  });
});

it.each([
  ['refusal', 'refused'],
  ['max_tokens', 'too_long'],
])('rejects a streaming answer stopped for %s', async (stop_reason, reason) => {
  const response = new Response(
    `data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason } })}\n\n` +
      'data: {"type":"message_stop"}\n\n',
  );
  await expect(notesMessage(response)).rejects.toMatchObject({ reason });
});
