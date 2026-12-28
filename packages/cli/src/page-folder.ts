import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { RetainerClient } from '@retainer/sdk';
import {
  type PageDetail,
  pageFileType,
  type SavedPage,
  type PageFile as StoredFile,
} from '@retainer/shared';

/** What `page.json` holds beside `index.html`. A new page has only a title, and what fills it. */
type PageFile = {
  id?: string;
  revision?: number;
  title?: string;
  object?: string | null;
  fields?: string[];
};

export class PageFolderError extends Error {}

const pageFile = (dir: string) => join(dir, 'page.json');
const htmlFile = (dir: string) => join(dir, 'index.html');

async function optional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function readPageFile(dir: string): Promise<PageFile | undefined> {
  const source = await optional(pageFile(dir));
  if (source === undefined) return undefined;
  let page: unknown;
  try {
    page = JSON.parse(source);
  } catch {
    // Reported below, with the same fix.
  }
  if (typeof page !== 'object' || page === null || Array.isArray(page))
    throw new PageFolderError(`${pageFile(dir)} is not a JSON object.`);
  return page as PageFile;
}

/** Replaced whole, so an interrupted write never leaves half a file. */
async function write(path: string, content: string | Uint8Array) {
  await writeFile(`${path}.tmp`, content);
  await rename(`${path}.tmp`, path);
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** What sits beside `index.html`: the files a page can have, and the names it cannot. */
async function besides(dir: string) {
  const files = new Map<string, Buffer>();
  const skipped: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const { name } = entry;
    if (name.startsWith('.') || ['index.html', 'page.json'].includes(name)) continue;
    if (entry.isFile() && pageFileType(name)) files.set(name, await readFile(join(dir, name)));
    else skipped.push(name);
  }
  return { files, skipped };
}

/** The bytes at a signed address, which gets none of the client's credentials. */
async function transfer(url: string, init: RequestInit, name: string) {
  const response = await fetch(url, { ...init, redirect: 'error' });
  if (!response.ok)
    throw new Error(`File storage refused ${name} (${response.status}). Try again.`);
  return new Uint8Array(await response.arrayBuffer());
}

/** Uploads what the page does not have yet, and names every file with its ID. */
async function uploadFiles(
  api: RetainerClient,
  local: ReadonlyMap<string, Buffer>,
  stored: readonly StoredFile[],
) {
  const entries = [...local];
  const files: { name: string; file: string }[] = [];
  const upload = async ([name, bytes]: [string, Buffer]) => {
    const hash = sha256(bytes);
    const known = stored.find((entry) => entry.sha256 === hash);
    if (known) return { name, file: known.file };
    const mediaType = pageFileType(name) ?? 'application/octet-stream';
    const { id, upload } = await api.createFileIntent(
      { name, mediaType, bytes: bytes.length, sha256: hash },
      randomUUID(),
    );
    const { url, headers } = upload;
    await transfer(url, { method: 'PUT', headers, body: new Uint8Array(bytes) }, name);
    await api.finalizeFile(id);
    return { name, file: id };
  };
  // A few at a time: each upload waits for the workspace's file budget.
  while (entries.length) files.push(...(await Promise.all(entries.splice(0, 5).map(upload))));
  return files;
}

type Synced = Pick<PageDetail, 'id' | 'revision' | 'title' | 'object' | 'fields'>;

/** Keeps keys this version of the CLI does not know. */
const writePageFile = (dir: string, before: PageFile | undefined, page: Synced) =>
  write(
    pageFile(dir),
    `${JSON.stringify(
      {
        ...before,
        id: page.id,
        revision: page.revision,
        title: page.title,
        object: page.object,
        fields: page.fields,
      },
      null,
      2,
    )}\n`,
  );

/** Writes a page's draft, or an earlier version to push again, into a folder. */
export async function pullPage(
  api: RetainerClient,
  id: string,
  target: string | undefined,
  options: { version?: number | undefined; force?: boolean | undefined },
) {
  const page = await api.page(id, {
    source: true,
    ...(options.version === undefined ? {} : { version: options.version }),
  });
  const { source } = page;
  if (!source) throw new Error('The server sent no source.');
  // A server from before pages had files sends none.
  const remote = source.files ?? [];
  const dir = resolve(target ?? page.id);
  const before = await readPageFile(dir);
  const html = await optional(htmlFile(dir));
  const local = await besides(dir);
  const same = (file: StoredFile) => {
    const bytes = local.files.get(file.name);
    return bytes !== undefined && sha256(bytes) === file.sha256;
  };
  const extra = [...local.files.keys()].filter(
    (name) => !remote.some((file) => file.name === name),
  );
  if (!options.force) {
    const other = remote.find((file) => local.files.has(file.name) && !same(file));
    if (other)
      throw new PageFolderError(
        `${join(dir, other.name)} is different from the page's file in Retainer. Pull into another folder to compare, or add --force to replace it.`,
      );
    if (extra.length)
      throw new PageFolderError(
        `The page does not have ${extra.join(', ')}, which your next push would add. Remove what does not belong, pull into another folder, or add --force to keep it.`,
      );
    if (before?.id !== undefined && before.id !== page.id)
      throw new PageFolderError(
        `${dir} holds another page (${before.id}). Choose another folder, or add --force.`,
      );
    if (html !== undefined && html !== source.html)
      throw new PageFolderError(
        `${htmlFile(dir)} is different from the page in Retainer. Pull into another folder to compare, or add --force to replace it.`,
      );
    const changed = (['title', 'object', 'fields'] as const).filter(
      (key) =>
        before?.[key] !== undefined && JSON.stringify(before[key]) !== JSON.stringify(source[key]),
    );
    if (changed.length)
      throw new PageFolderError(
        `${pageFile(dir)} has other values for ${changed.join(' and ')} than the page in Retainer. Pull into another folder to compare, or add --force to replace it.`,
      );
  }
  // Fetched before anything is written, so a failed pull changes nothing.
  const fetched = await Promise.all(
    remote
      .filter((file) => !same(file))
      .map(async (file) => {
        const { name } = file;
        const { url, headers } = await api.pageFile(page.id, name, options.version);
        const bytes = await transfer(url, { headers }, name);
        if (sha256(bytes) !== file.sha256)
          throw new PageFolderError(`${name} changed while it was pulled. Pull again.`);
        return [name, bytes] as const;
      }),
  );
  await mkdir(dir, { recursive: true });
  for (const [name, bytes] of fetched) await write(join(dir, name), bytes);
  await write(htmlFile(dir), source.html);
  // The draft's revision, so pushing an earlier version replaces the draft with it.
  await writePageFile(dir, before, { ...source, id: page.id, revision: page.revision });
  const { source: _source, ...rest } = page;
  return { ...rest, dir, ...(extra.length ? { extra } : {}) };
}

/** Saves a folder as the page's draft. The first push makes the page and writes its ID back. */
export async function pushPage(
  api: RetainerClient,
  target: string | undefined,
  options: { record?: string | undefined; publish?: boolean | undefined },
) {
  const dir = resolve(target ?? '.');
  const html = await optional(htmlFile(dir));
  if (html === undefined) throw new PageFolderError(`There is no index.html in ${dir}.`);
  const file = await readPageFile(dir);
  if (!file?.title)
    throw new PageFolderError(
      `${pageFile(dir)} needs a title, such as {"title": "Treatment plan", "object": "person", "fields": ["name"]}. Leave object and fields out when the page is the same for everyone.`,
    );
  const { id, revision, title, object, fields } = file;
  const { files: local, skipped } = await besides(dir);
  const before = id === undefined ? [] : ((await api.page(id)).files ?? []);
  const files = await uploadFiles(api, local, before);
  const input = {
    title,
    html,
    // Left out when there is nothing to say, so a server without file storage takes the page.
    ...(files.length || before.length ? { files } : {}),
    ...(options.record === undefined ? {} : { record: options.record }),
    ...(options.publish ? { publish: true } : {}),
  };
  let saved: SavedPage;
  if (id === undefined) {
    const filled = {
      ...(object === undefined ? {} : { object }),
      ...(fields ? { fields } : {}),
    };
    // The same folder and content give the same key, so a push whose answer was lost makes one page.
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          dir,
          { ...input, files: [...local].map(([name, bytes]) => [name, sha256(bytes)]) },
          filled,
        ]),
      )
      .digest('hex');
    saved = await api.createPage({ ...input, ...filled }, key);
  } else {
    if (typeof revision !== 'number')
      throw new PageFolderError(`${pageFile(dir)} has an id but no revision. Pull the page again.`);
    saved = await api.updatePage(id, {
      ...input,
      revision,
      ...(object === undefined ? {} : { object }),
      ...(fields ? { fields } : {}),
    });
  }
  await writePageFile(dir, file, saved);
  return { ...saved, dir, ...(skipped.length ? { skipped } : {}) };
}
