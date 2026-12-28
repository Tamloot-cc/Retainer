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

/** Whether this caller made the upload. Until it is used, nobody else may. */
export const ownsUpload = (
  file: { installation_id: string | null; created_by: { type: string; id: string } },
  { actor, run, installation }: Pick<Caller, 'actor' | 'run' | 'installation'>,
) =>
  run || installation
    ? file.installation_id === (run?.installationId ?? installation?.installationId)
    : file.installation_id === null &&
      file.created_by.type === actor.type &&
      file.created_by.id === actor.id;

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
    if (file?.state !== 'ready' || !(ownsUpload(file, caller) || shared.has(id)))
      throw new AppError(
        422,
        'invalid_files',
        `file ${id} is not a finished upload of yours. Upload it with create_file_upload and finalize_file, then send its id`,
        { fileId: id },
      );
  }
  return found;
}
