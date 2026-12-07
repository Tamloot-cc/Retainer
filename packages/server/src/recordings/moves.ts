import type { RecordingError, RecordingStatus } from '@retainer/shared';
import { afterCommit, type Tx } from '../db/tx.js';
import { log } from '../log.js';
import type { RecordingRow } from './types.js';

/**
 * A recording's status (docs/specs/recording.md §4.1). Every move is one
 * guarded update (`where status = …`) in the caller's transaction, so two
 * competing moves cannot both apply: the second finds the row moved on and
 * gets nothing back.
 */

/** The moves §4.1 allows, from each status. `done` and `discarded` are final. */
export const MOVES: Readonly<Record<RecordingStatus, readonly RecordingStatus[]>> = {
  open: ['sealed', 'discarded', 'failed'],
  sealed: ['joined', 'failed', 'discarded'],
  joined: ['done', 'failed', 'discarded'],
  failed: ['sealed', 'joined', 'done', 'discarded'],
  done: [],
  discarded: [],
};

export function canMove(from: RecordingStatus, to: RecordingStatus): boolean {
  return MOVES[from].includes(to);
}

// A Recall discard keeps the replay identity and provider cleanup reference.
export function recallDiscardedContent() {
  return {
    title: null,
    meeting: null,
    calendar_entry: null,
    participants: [],
    attendee_names: [],
    about: [],
    notes: '',
    duration_ms: null,
    audio_bytes: null,
    audio_sha256: null,
    transcript: 'off',
    turns: null,
    speakers: {},
    provider_speaker_names: null,
    provider_speaker_timeline: null,
    language: null,
  } satisfies Partial<RecordingRow>;
}

/** Where Try again returns a recording, by the step that failed (§4.1). */
export function retryTarget(error: RecordingError): 'sealed' | 'joined' {
  return error === 'missing_parts' || error === 'join_failed' || error === 'provider_failed'
    ? 'sealed'
    : 'joined';
}

/** Add without text is offered when the audio is stored and only transcription failed (§4.1). */
export function canAddWithoutText(row: Pick<RecordingRow, 'status' | 'error' | 'audio_key'>) {
  return row.status === 'failed' && row.error === 'transcription_failed' && !!row.audio_key;
}

/** The database's clock, for times that are compared with `now()` (never the app server's). */
export const NOW = 'now' as const;

type Patch = Partial<{
  error: RecordingError | null;
  due_at: Date | typeof NOW | null;
  lease_until: Date | null;
  partial: boolean;
  part_count: number | null;
  seal_hash: string | null;
  sealed_at: Date | typeof NOW | null;
  duration_ms: number | null;
  transcript: RecordingRow['transcript'];
  event_id: string | null;
  notes_field_id: string | null;
  title_fallback: boolean;
  fallback_title_assertion_id: string | null;
  attempt_id: string | null;
  audio_key: string | null;
  audio_bytes: number | null;
  audio_sha256: string | null;
  turns: RecordingRow['turns'];
  language: string | null;
  provider_speaker_names: Record<string, string> | null;
  provider_speaker_timeline: RecordingRow['provider_speaker_timeline'];
  attendee_names: string[];
  participants: RecordingRow['participants'];
  about: RecordingRow['about'];
  meeting: RecordingRow['meeting'];
  calendar_entry: string | null;
  speakers: RecordingRow['speakers'];
  notes: string;
  title: string | null;
}>;

/**
 * Moves one recording from `from` to `to`, applying `patch`, only if it is
 * still in `from`. Returns the moved row, or null when another move got
 * there first. A move §4.1 does not allow throws: it is a bug, not a race.
 * Moving to `failed` needs an error; every other move clears it.
 */
export async function move(
  tx: Tx,
  id: string,
  from: RecordingStatus | readonly RecordingStatus[],
  to: RecordingStatus,
  patch: Patch = {},
): Promise<RecordingRow | null> {
  const sources = typeof from === 'string' ? [from] : [...from];
  for (const source of sources)
    if (!canMove(source, to)) throw new Error(`recording cannot move from ${source} to ${to}`);
  if (to === 'failed' && !patch.error) throw new Error('a failed recording needs an error');
  const values: Record<string, unknown> = {
    ...patch,
    status: to,
    error: to === 'failed' ? patch.error : null,
    // A final status is never due again.
    ...(to === 'done' || to === 'discarded' || to === 'failed' ? { lease_until: null } : {}),
  };
  for (const key of [
    'turns',
    'provider_speaker_names',
    'provider_speaker_timeline',
    'attendee_names',
    'participants',
    'about',
    'meeting',
    'speakers',
  ])
    if (values[key] !== undefined && values[key] !== null)
      values[key] = tx.json(values[key] as Parameters<Tx['json']>[0]);
  const dueNow = values.due_at === NOW;
  const sealedNow = values.sealed_at === NOW;
  if (dueNow) delete values.due_at;
  if (sealedNow) delete values.sealed_at;
  const columns = Object.keys(values);
  const [row] = await tx<RecordingRow[]>`
    update recordings set ${tx(values as Record<string, never>, columns as never[])},
      ${dueNow ? tx`due_at=clock_timestamp(),` : tx``}
      ${sealedNow ? tx`sealed_at=clock_timestamp(),` : tx``}
      updated_at=clock_timestamp()
    where id=${id} and status=any(${sources}::text[]) returning *`;
  // Hosted alarms count these lines (§13), so only a failure that commits
  // logs one; people see it in Recordings.
  if (row && to === 'failed')
    afterCommit(tx, () => log.error(`Recording failed: ${id} (${patch.error})`));
  return row ?? null;
}

/** Ask the Recall intake worker to look at this capture now. */
export async function wakeRecall(tx: Tx, id: string): Promise<void> {
  await tx`update recordings set due_at=clock_timestamp(),recall_wake=recall_wake+1 where id=${id}`;
}

/** The row, locked, whatever its lease: to tell a retired step from a lost lease. */
export async function lockRow(tx: Tx, id: string): Promise<RecordingRow | null> {
  const [row] = await tx<RecordingRow[]>`select * from recordings where id=${id} for update`;
  return row ?? null;
}

/** The row again, locked, if the worker that claimed `row` still holds it (its fence). */
export async function held(tx: Tx, row: RecordingRow): Promise<RecordingRow | null> {
  const fresh = await lockRow(tx, row.id);
  return fresh && String(fresh.fence) === String(row.fence) ? fresh : null;
}

/**
 * Whether the recording has stored audio. A sealed recording's `audio_key`
 * names the join under way (§5.2), not audio that can be played.
 */
export function hasAudio(row: Pick<RecordingRow, 'status' | 'audio_key'>): boolean {
  return !!row.audio_key && row.status !== 'open' && row.status !== 'sealed';
}
