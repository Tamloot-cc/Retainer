import type { RecordingNotesError, RecordingTurn } from '@retainer/shared';
import { z } from 'zod';

export const NOTES_MAX_TOKENS = 16000;
const TRANSCRIPT_LIMIT = 1_000_000;
const CUT = '\n[Middle of transcript omitted.]\n';
const transcriptLine = (turn: RecordingTurn) => `${turn.startMs} ${turn.speaker}: ${turn.text}\n`;

export function notesTranscript(turns: readonly RecordingTurn[]) {
  const lines = turns.map(transcriptLine);
  if (lines.reduce((size, line) => size + line.length, 0) <= TRANSCRIPT_LIMIT)
    return { text: lines.join(''), turns, truncated: false, splitAt: null };
  const limit = Math.floor((TRANSCRIPT_LIMIT - CUT.length) / 2);
  const ends: [number, number] = [0, lines.length];
  const clipped: [RecordingTurn[], RecordingTurn[]] = [[], []];
  for (const end of [0, 1] as const) {
    let size = 0;
    while (ends[0] < ends[1]) {
      const index = end === 0 ? ends[0] : ends[1] - 1;
      const line = lines[index] ?? '';
      if (size + line.length > limit) {
        const turn = turns[index];
        if (turn && line.length > limit) {
          const opening = end === 1 && index === ends[0] ? (clipped[0][0]?.text.length ?? 0) : 0;
          const room = limit - size - (line.length - turn.text.length);
          const length = Math.min(room, turn.text.length - opening);
          if (length > 0) {
            const text = end === 0 ? turn.text.slice(0, length) : turn.text.slice(-length);
            clipped[end].push({ ...turn, text });
          }
        }
        break;
      }
      size += line.length;
      ends[end] += end === 0 ? 1 : -1;
    }
  }
  const opening = [...turns.slice(0, ends[0]), ...clipped[0]];
  const closing = [...clipped[1], ...turns.slice(ends[1])];
  return {
    text: opening.map(transcriptLine).join('') + CUT + closing.map(transcriptLine).join(''),
    turns: [...opening, ...closing],
    truncated: true,
    splitAt: opening.length,
  };
}

const sentence = z.string().trim();
const speaker = z.strictObject({ label: z.string(), person: z.string(), sure: z.boolean() });
const guest = z.strictObject({
  guest: z.string(),
  tookPart: z.boolean(),
  name: sentence.max(200),
  company: sentence.max(200).nullable(),
});
const fact = z.strictObject({
  about: z.string(),
  text: sentence.min(1).max(5000),
  quote: sentence.max(5000).nullable(),
  replaces: z.string().nullable(),
});
const answer = z.strictObject({
  notes: z.string(),
  summary: z.string(),
  title: z.string().nullable(),
  speakers: z.array(speaker),
  people: z.array(guest),
  facts: z.array(fact),
});
export const notesAnswerFormat = z.toJSONSchema(answer, {
  target: 'draft-7',
  override: ({ jsonSchema }) => {
    delete jsonSchema.minLength;
    delete jsonSchema.maxLength;
  },
});
delete notesAnswerFormat.$schema;
export type NotesAnswer = z.infer<typeof answer>;
export type NotesKeys = {
  records: Record<string, string>;
  guests: Record<string, string>;
  guestNames?: Record<string, string>;
  facts: Record<string, { id: string; about: string }>;
  named: Record<string, string>;
  recorder: string | null;
};

const items = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const line = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim().length <= max && !value.trim().includes('\n')
    ? value.trim()
    : '';
const normalize = (text: string) => text.normalize('NFKC').replace(/\s+/g, ' ').trim();

export class NotesFailure extends Error {
  constructor(readonly reason: RecordingNotesError) {
    super(reason);
  }
}

export function checkNotesAnswer(
  raw: unknown,
  keys: NotesKeys,
  transcript: ReturnType<typeof notesTranscript>,
): NotesAnswer {
  if (!raw || typeof raw !== 'object') throw new NotesFailure('model');
  const value = raw as Record<string, unknown>;
  if (typeof value.notes !== 'string' || !value.notes.trim()) throw new NotesFailure('empty');
  const notes =
    value.notes.trim() +
    (transcript.truncated ? '\n\n*Part of the transcript was omitted because of its length.*' : '');
  if (notes.length > 100_000) throw new NotesFailure('too_long');
  const labels = new Set(transcript.turns.map((turn) => turn.speaker));
  const speakers = { ...keys.named };
  for (const item of items(value.speakers)) {
    const parsed = speaker.safeParse(item);
    if (!parsed.success) continue;
    const candidate = parsed.data;
    if (
      candidate.sure &&
      labels.has(candidate.label) &&
      !Object.hasOwn(speakers, candidate.label) &&
      (Object.hasOwn(keys.records, candidate.person) ||
        Object.hasOwn(keys.guests, candidate.person) ||
        (keys.recorder && candidate.person === 'recorder'))
    )
      speakers[candidate.label] = candidate.person;
  }
  const people: NotesAnswer['people'] = [];
  for (const item of items(value.people)) {
    const parsed = guest.safeParse(item);
    if (people.length === 10) break;
    if (!parsed.success) continue;
    const candidate = parsed.data;
    const name = keys.guestNames?.[candidate.guest]?.trim() || candidate.name;
    if (
      candidate.tookPart &&
      name &&
      Object.hasOwn(keys.guests, candidate.guest) &&
      !people.some((person) => person.guest === candidate.guest)
    )
      people.push({ ...candidate, name });
  }
  const counts = new Map<string, number>();
  const facts: NotesAnswer['facts'] = [];
  const sentTurns = transcript.turns.map((turn) => turn.text);
  const excerpts =
    transcript.splitAt === null
      ? [sentTurns]
      : [sentTurns.slice(0, transcript.splitAt), sentTurns.slice(transcript.splitAt)];
  const sentText = excerpts.map((excerpt) => normalize(excerpt.join('\n')));
  for (const item of items(value.facts)) {
    const parsed = fact.safeParse(item);
    if (!parsed.success) continue;
    const candidate = parsed.data;
    const { about } = candidate;
    if (
      !(
        about === 'workspace' ||
        (about === 'me' && keys.recorder) ||
        Object.hasOwn(keys.records, about) ||
        people.some((person) => person.guest === about)
      )
    )
      continue;
    const count = counts.get(about) ?? 0;
    if (count >= (about === 'workspace' ? 2 : 3)) continue;
    if (
      candidate.replaces &&
      (!Object.hasOwn(keys.facts, candidate.replaces) ||
        keys.facts[candidate.replaces]?.about !== about)
    )
      continue;
    const quote = candidate.quote ? normalize(candidate.quote) : '';
    facts.push({
      ...candidate,
      quote: quote && sentText.some((excerpt) => excerpt.includes(quote)) ? candidate.quote : null,
    });
    counts.set(about, count + 1);
  }
  return {
    notes,
    summary: line(value.summary, 300),
    title: line(value.title, 120) || null,
    speakers: Object.entries(speakers).map(([label, person]) => ({ label, person, sure: true })),
    people,
    facts,
  };
}
