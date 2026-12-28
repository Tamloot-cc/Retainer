import { type CreatePageInput, PAGE_LIMITS, type PageFile, pageFileType } from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { Tx } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';
import type { FileMetadata, FileStorage } from '../file-storage/contract.js';
import { openObject } from '../file-storage/read.js';
import { lockUsableFiles } from '../files/usable.js';
import { inPages, type PagesHost, type PagesScope } from './access.js';

type Files = NonNullable<CreatePageInput['files']>;

function requireStorage(host: Pick<PagesHost, 'storage'>, storageId?: string): FileStorage {
  if (host.storage && (storageId === undefined || storageId === host.storage.id))
    return host.storage;
  throw new AppError(
    503,
    'storage_unavailable',
    'this server has no file storage, so a page cannot have files. Put images in the HTML as data URLs instead',
  );
}

const unavailable = () =>
  new AppError(503, 'storage_unavailable', 'file storage did not answer. Try again shortly', {
    retryAfterSeconds: 10,
  });

const megabytes = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;

/** The files a save asks for, checked and described. `page` is null for a new one. */
export async function storeFiles(
  { tx, caller }: PagesScope,
  host: PagesHost,
  page: string | null,
  files: Files,
): Promise<PageFile[]> {
  if (!files.length) return [];
  const storage = requireStorage(host);
  const ids = files.map(({ file }) => file);
  // Whoever may edit a page may keep the files it has, whoever uploaded them.
  const used = page
    ? await tx<{ file_id: string }[]>`
        select file_id from page_files where page_id = ${page} and file_id = any(${ids}::uuid[])`
    : [];
  const usable = await lockUsableFiles(tx, caller, ids, new Set(used.map((row) => row.file_id)));
  const stored = files.map(({ name, file }) => {
    const row = usable.get(file);
    if (!row) throw new Error('a locked file is missing');
    requireStorage({ storage }, row.storage_id);
    const { bytes, sha256 } = row.metadata;
    if (bytes > PAGE_LIMITS.fileBytes)
      throw new AppError(
        413,
        'page_too_large',
        `${name} is ${bytes} bytes; one file takes at most ${megabytes(PAGE_LIMITS.fileBytes)}. Make it smaller`,
        { name, bytes, limit: PAGE_LIMITS.fileBytes },
      );
    return { name, file, bytes, sha256 };
  });
  const bytes = stored.reduce((sum, file) => sum + file.bytes, 0);
  if (bytes > PAGE_LIMITS.filesBytes)
    throw new AppError(
      413,
      'page_too_large',
      `the files are ${bytes} bytes together; a page takes at most ${megabytes(PAGE_LIMITS.filesBytes)}. Make the images smaller`,
      { bytes, limit: PAGE_LIMITS.filesBytes },
    );
  return stored.sort((a, b) => (a.name < b.name ? -1 : 1));
}

/**
 * Keeps every file the draft or a version uses, and lets go of the rest once
 * the previews that may still show them have expired.
 */
export async function keepFiles(tx: Tx, workspace: string, page: string) {
  await tx`
    insert into page_files (workspace_id, page_id, file_id)
    select distinct ${workspace}::uuid, p.id, (f ->> 'file')::uuid
    from pages p, jsonb_array_elements(p.files) f where p.id = ${page}
    on conflict do nothing`;
  await tx`
    with dropped as (delete from page_files used where used.page_id = ${page} and not exists (
      select 1 from (select files from pages where id = ${page}
        union all select files from page_versions where page_id = ${page}) kept,
        jsonb_array_elements(kept.files) f
      where (f ->> 'file')::uuid = used.file_id) returning file_id)
    update files set expires_at = greatest(expires_at,
      clock_timestamp() + make_interval(mins => ${PAGE_LIMITS.previewMinutes}))
    where id in (select file_id from dropped)`;
}

type StoredObject = { storage_id: string; object_key: string; metadata: FileMetadata };

/** Where one of these files is kept, if it is among them. */
async function objectNamed(tx: Tx, files: readonly PageFile[] | undefined, name: string) {
  const file = files?.find((entry) => entry.name === name)?.file;
  if (!file) return undefined;
  const [row] = await tx<StoredObject[]>`
    select storage_id, object_key, metadata from files where id = ${file} and state = 'ready'`;
  return row;
}

export async function openFile(host: Pick<PagesHost, 'storage'>, row: StoredObject) {
  const storage = requireStorage(host, row.storage_id);
  try {
    return await openObject(storage, row.object_key, row.metadata);
  } catch {
    throw unavailable();
  }
}

/** An uploaded document as HTML. Read before the page's transaction, which never waits on storage. */
export async function uploadedHtml(host: PagesHost, caller: Caller, id: string): Promise<string> {
  const row = await inPages(host, caller, 'write', async ({ tx }) => {
    requireStorage(host);
    const file = (await lockUsableFiles(tx, caller, [id])).get(id);
    if (!file) throw new Error('a locked file is missing');
    return file;
  });
  if (row.metadata.bytes > PAGE_LIMITS.htmlBytes)
    throw new AppError(
      413,
      'page_too_large',
      `the HTML is ${row.metadata.bytes} bytes; a page takes at most ${PAGE_LIMITS.htmlBytes}. Move its images to files`,
      { bytes: row.metadata.bytes, limit: PAGE_LIMITS.htmlBytes },
    );
  const stream = await openFile(host, row);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(
      await new Response(stream).arrayBuffer(),
    );
  } catch (error) {
    if (error instanceof TypeError)
      throw new AppError(422, 'invalid_page', 'the uploaded HTML is not valid UTF-8');
    throw unavailable();
  }
}

/** One file of the draft or a version, as a download address that lasts a minute. */
export async function downloadPageFile(
  host: PagesHost,
  caller: Caller,
  page: string,
  name: string,
  version?: number,
) {
  return inPages(host, caller, 'read', async ({ tx }) => {
    const [live] = await tx<{ files: PageFile[] }[]>`
      select ${version === undefined ? tx`p.files` : tx`v.files`} from pages p
      ${version === undefined ? tx`` : tx`join page_versions v on v.page_id = p.id and v.version = ${version}`}
      where p.id = ${page} and p.deleted_at is null`;
    const row = await objectNamed(tx, live?.files, name);
    if (!row) throw notFound('file of this page', { page, name });
    try {
      return await requireStorage(host, row.storage_id).download(row.object_key, row.metadata);
    } catch (error) {
      throw error instanceof AppError ? error : unavailable();
    }
  });
}

/** A file a visitor's page asks for: its place in storage, found inside their transaction. */
export async function findShownFile(tx: Tx, files: readonly PageFile[] | undefined, name: string) {
  const type = pageFileType(name);
  const row = await objectNamed(tx, files, name);
  return row && type ? { ...row, type } : undefined;
}
export type ShownFile = NonNullable<Awaited<ReturnType<typeof findShownFile>>>;
