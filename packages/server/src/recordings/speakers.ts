import type { RecordingSpeaker } from '@retainer/shared';
import type { Tx } from '../db/tx.js';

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
