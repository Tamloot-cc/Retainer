import type { Tx } from '../db/tx.js';

/**
 * Erasing a recording's stored objects (§11) goes through the deletion
 * obligations files use: a `file_deletions` row per object key, which the
 * file maintenance worker erases from storage, retrying until it succeeds.
 * Deleting a part row queues its object through the trigger on
 * `recording_parts`, so every path that removes parts erases them.
 */

/** Queues every part the recording was issued an address for, sent or not. */
export async function erasePartsOf(tx: Tx, recordingId: string): Promise<void> {
  await tx`delete from recording_parts where recording_id=${recordingId}`;
}

/** Queues the joined audio for erasure and forgets its key; the event and transcript stay. */
export async function eraseAudioOf(tx: Tx, recordingId: string): Promise<boolean> {
  const [erased] = await tx<{ workspace_id: string; storage_id: string; key: string }[]>`
    with old as (select id,audio_key from recordings where id=${recordingId} and audio_key is not null for update)
    update recordings r set audio_key=null,audio_erased_at=clock_timestamp(),updated_at=clock_timestamp()
    from old where r.id=old.id returning r.workspace_id,r.storage_id,old.audio_key as key`;
  if (!erased) return false;
  await queueObjectErasure(tx, erased.workspace_id, erased.storage_id, erased.key);
  return true;
}

/** Queues one object that no row names any more, such as a join that lost its race. */
export async function queueObjectErasure(
  tx: Tx,
  workspaceId: string,
  storageId: string,
  key: string,
): Promise<void> {
  await tx`insert into file_deletions(workspace_id,storage_id,object_key)
    values(${workspaceId},${storageId},${key}) on conflict(object_key) do nothing`;
}

/**
 * The speech provider's copies of a recording's transcripts are deleted by
 * the worker (§6.2): every attempt that reached the provider becomes due.
 * An attempt still waiting for its answer is abandoned, so a late result is
 * dropped and deleted instead of stored.
 */
export async function forgetTranscriptsOf(tx: Tx, recordingId: string): Promise<void> {
  await tx`update transcription_attempts set
      state=case when state in ('sending','sent','unknown') then 'abandoned' else state end,
      finished_at=coalesce(finished_at,clock_timestamp()),
      delete_due_at=case when state in ('sent','unknown','done','failed','abandoned') or provider_id is not null
        then clock_timestamp() else delete_due_at end
    where recording_id=${recordingId} and (state in ('sending','sent','unknown') or provider_id is not null)`;
}
