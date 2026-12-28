import type { Caller } from '../caller.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { FileMetadata } from '../file-storage/contract.js';

export type UsableFile = {
  id: string;
  storage_id: string;
  object_key: string;
  metadata: FileMetadata;
};

/**
 * Finished uploads this caller may put to use, locked so the collector of
 * unused files waits. An upload belongs to whoever made it, unless `shared`
 * says it is already in use where this caller can see it.
 */
export async function lockUsableFiles(
  tx: Tx,
  caller: Caller,
  ids: readonly string[],
  shared: ReadonlySet<string> = new Set(),
): Promise<Map<string, UsableFile>> {
  const wanted = [...new Set(ids)].sort();
  if (!wanted.length) return new Map();
  const rows = await tx<
    (UsableFile & { state: string; installation_id: string | null; created_by: Caller['actor'] })[]
  >`select id, storage_id, object_key, metadata, state, installation_id, created_by from files
    where id = any(${wanted}::uuid[]) order by id for share`;
  const found = new Map(rows.map((row) => [row.id, row]));
  for (const id of wanted) {
    const file = found.get(id);
    const own =
      file?.installation_id === null &&
      file.created_by.type === caller.actor.type &&
      file.created_by.id === caller.actor.id;
    if (file?.state !== 'ready' || !(own || shared.has(id)))
      throw new AppError(
        422,
        'invalid_files',
        `file ${id} is not a finished upload of yours. Upload it with create_file_upload and finalize_file, then send its id`,
        { fileId: id },
      );
  }
  return found;
}
