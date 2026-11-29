import type { Tx } from '../db/tx.js';

/** Queues files for durable deletion and clears their identifying metadata at once. */
export async function queueFileErasure(tx: Tx, workspace: string, fileIds: string[]) {
  if (!fileIds.length) return;
  await tx`insert into file_deletions(workspace_id,storage_id,object_key)
    select workspace_id,storage_id,object_key from files where workspace_id=${workspace} and id=any(${fileIds}::uuid[]) on conflict(object_key) do nothing`;
  // Remove identifying metadata immediately. Storage quota remains reserved until deletion succeeds.
  await tx`update files set state='erasing',metadata='{}'::jsonb,request_hash='' where workspace_id=${workspace} and id=any(${fileIds}::uuid[]) and state<>'erased'`;
}
