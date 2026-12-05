import type { RecordingSpeaker } from '@retainer/shared';
import { RECORDER_ACTOR_PREFIX } from '../db/recorder.js';
import type { Tx } from '../db/tx.js';
import type { RecordingRow } from './types.js';

/** `speaker_0` → `Speaker 1`, as the stored text writes it (§7, §8.2). */
export function speakerLabel(label: string): string {
  const match = /^speaker_(\d+)$/.exec(label);
  return match ? `Speaker ${Number(match[1]) + 1}` : label;
}

/** Who each speaker is, for one label in the stored text (§8.2). */
export type SpeakerEntry = {
  speaker: string;
  /** How the stored text writes this speaker: `Speaker 1`. */
  label: string;
  /** The name a person or agent gave, or the named record's label; null when unnamed. */
  name: string | null;
  recordId: string | null;
};

/**
 * Every speaker of the recording that became this event, in order of first
 * appearance, with the names people and agents set. The provider's guessed
 * names are never read (§8.2). Null when the event is not a recording.
 */
export async function eventSpeakers(
  tx: Tx,
  workspaceId: string,
  eventId: string,
): Promise<SpeakerEntry[] | null> {
  const [row] = await tx<
    { turns: { speaker: string }[] | null; speakers: Record<string, RecordingSpeaker> }[]
  >`
    select turns,speakers from recordings where workspace_id=${workspaceId} and event_id=${eventId}`;
  if (!row) return null;
  const order: string[] = [];
  for (const turn of row.turns ?? []) if (!order.includes(turn.speaker)) order.push(turn.speaker);
  for (const speaker of Object.keys(row.speakers ?? {}))
    if (!order.includes(speaker)) order.push(speaker);
  const ids = Object.values(row.speakers ?? {}).flatMap((s) =>
    'recordId' in s ? [s.recordId] : [],
  );
  const labels = new Map(
    ids.length === 0
      ? []
      : (
          await tx<{ id: string; label: string | null }[]>`
            select id,label from records where workspace_id=${workspaceId} and id=any(${ids}::uuid[])
              and deleted_at is null`
        ).map((r) => [r.id, r.label]),
  );
  return order.map((speaker) => {
    const named = row.speakers?.[speaker];
    const recordId = named && 'recordId' in named ? named.recordId : null;
    return {
      speaker,
      label: speakerLabel(speaker),
      name:
        named && 'name' in named ? named.name : recordId ? (labels.get(recordId) ?? null) : null,
      recordId,
    };
  });
}

/** The only strongest diarized label for a person's measured speech. */
export function speakerWithMostOverlap(
  turns: NonNullable<RecordingRow['turns']>,
  slices: readonly { startMs: number; endMs: number }[],
  durationMs: number | null,
) {
  const scores = new Map<string, number>();
  const merged: { startMs: number; endMs: number }[] = [];
  for (const slice of [...slices].sort((a, b) => a.startMs - b.startMs)) {
    const previous = merged.at(-1);
    if (previous && previous.endMs >= slice.startMs)
      previous.endMs = Math.max(previous.endMs, slice.endMs);
    else merged.push({ ...slice });
  }
  let index = 0;
  for (const [position, turn] of turns.entries()) {
    const end = turns[position + 1]?.startMs ?? durationMs ?? turn.startMs + 30_000;
    while ((merged[index]?.endMs ?? Infinity) <= turn.startMs) index++;
    for (let segment = index; segment < merged.length; segment++) {
      const slice = merged[segment];
      if (!slice || slice.startMs >= end) break;
      const overlap = Math.min(end, slice.endMs) - Math.max(turn.startMs, slice.startMs);
      scores.set(turn.speaker, (scores.get(turn.speaker) ?? 0) + Math.max(0, overlap));
    }
  }
  const [best, second] = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  return best && best[1] > (second?.[1] ?? 0) ? best[0] : undefined;
}

/** Map the host from Recall's speaker timeline without replacing existing names. */
export function recallHostSpeaker(row: RecordingRow, turns: NonNullable<RecordingRow['turns']>) {
  const slices = (row.provider_speaker_timeline ?? []).filter((slice) => slice.host);
  if (!slices.length || !row.actor.name) return row.speakers;
  const speaker = speakerWithMostOverlap(turns, slices, row.duration_ms);
  if (!speaker || row.speakers[speaker]) return row.speakers;
  const actor = row.actor.name;
  const name = (
    actor.startsWith(RECORDER_ACTOR_PREFIX) ? actor.slice(RECORDER_ACTOR_PREFIX.length) : actor
  )
    .trim()
    .slice(0, 200);
  return name ? { ...row.speakers, [speaker]: { name } } : row.speakers;
}
